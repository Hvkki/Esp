#pragma once
// Minimal HTTP/1.1 response reader for keep-alive POSTs. Only depends on millis().
// The transport is any object with:  int readSome(uint8_t* b, size_t n, uint32_t timeoutMs)
//   > 0 bytes read, 0 = nothing within timeoutMs, < 0 = connection closed / error.
// Handles Content-Length, chunked transfer, 204/304 (no body), HTTP/1.0 and read-until-close.
// Tested on the host: firmware/test/host/test_link.cpp

#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifndef RAWHTTP_NOW
#include <Arduino.h>
#define RAWHTTP_NOW() millis()
#endif

namespace rawhttp {

// name `a` (n chars) equals lowercase NUL-terminated `b`
inline bool ieq(const char* a, const char* b, size_t n) {
  for (size_t i = 0; i < n; i++) {
    char x = a[i];
    if (x >= 'A' && x <= 'Z') x = (char)(x + 32);
    if (!b[i] || x != b[i]) return false;
  }
  return b[n] == 0;
}

// value `a` starts with lowercase `b` (case-insensitive)
inline bool istarts(const char* a, const char* b) {
  for (; *b; a++, b++) {
    char x = *a;
    if (x >= 'A' && x <= 'Z') x = (char)(x + 32);
    if (x != *b) return false;
  }
  return true;
}

template <class S>
class Reader {
 public:
  Reader(S& s, uint32_t deadline) : s_(s), dl_(deadline) {}
  bool timedOut() const { return timedOut_; }

  // One line without CR/LF. Longer lines are truncated but fully consumed.
  bool line(char* out, size_t cap) {
    size_t n = 0;
    for (;;) {
      int c = get();
      if (c < 0) return false;
      if (c == '\n') break;
      if (c == '\r') continue;
      if (n + 1 < cap) out[n++] = (char)c;
    }
    out[n] = 0;
    return true;
  }

  // Copies exactly n bytes to dst, or discards them when dst is null. False if the stream ended first.
  bool copy(uint8_t* dst, size_t n) {
    while (n) {
      if (pos_ == len_ && !fill()) return false;
      size_t k = len_ - pos_;
      if (k > n) k = n;
      if (dst) { memcpy(dst, buf_ + pos_, k); dst += k; }
      pos_ += k;
      n -= k;
    }
    return true;
  }

  int get() {
    if (pos_ == len_ && !fill()) return -1;
    return buf_[pos_++];
  }

 private:
  bool fill() {
    for (;;) {
      uint32_t now = RAWHTTP_NOW();
      if (now >= dl_) { timedOut_ = true; return false; }
      int n = s_.readSome(buf_, sizeof buf_, dl_ - now);
      if (n > 0) { pos_ = 0; len_ = (size_t)n; return true; }
      if (n < 0) return false;
    }
  }

  S& s_;
  uint32_t dl_;
  uint8_t buf_[256];
  size_t pos_ = 0, len_ = 0;
  bool timedOut_ = false;
};

// Reads one full response. One Reader per response: the server must not send bytes past the end of
// a response before the next request (true for request/response use), because the Reader buffers ahead. body receives at most cap-1 bytes and is NUL-terminated.
// Bytes beyond that are consumed (keeps the connection in sync) but not stored.
template <class S>
bool readResponse(S& s, uint32_t timeoutMs, char* body, size_t cap, size_t* bodyLen, int* status, bool* keepAlive) {
  Reader<S> r(s, RAWHTTP_NOW() + timeoutMs);
  char line[160];
  *bodyLen = 0;
  *status = 0;
  *keepAlive = true;
  if (cap) body[0] = 0;
  const size_t limit = cap ? cap - 1 : 0;

  if (!r.line(line, sizeof line) || strncmp(line, "HTTP/1.", 7) != 0) return false;
  if (line[7] == '0') *keepAlive = false;  // HTTP/1.0 closes unless told otherwise
  const char* sp = strchr(line, ' ');
  if (!sp) return false;
  *status = atoi(sp + 1);

  long clen = -1;
  bool chunked = false;
  for (;;) {
    if (!r.line(line, sizeof line)) return false;
    if (!line[0]) break;
    const char* colon = strchr(line, ':');
    if (!colon) continue;
    size_t nl = (size_t)(colon - line);
    const char* v = colon + 1;
    while (*v == ' ' || *v == '\t') v++;
    if (ieq(line, "content-length", nl)) clen = atol(v);
    else if (ieq(line, "transfer-encoding", nl)) chunked = istarts(v, "chunked");
    else if (ieq(line, "connection", nl)) {
      if (istarts(v, "close")) *keepAlive = false;
      else if (istarts(v, "keep-alive")) *keepAlive = true;
    }
  }

  size_t stored = 0;
  // Copies `take` bytes of body data: keeps what fits, discards the rest.
  auto takeBytes = [&](size_t take) -> bool {
    size_t room = stored < limit ? limit - stored : 0;
    size_t keep = take < room ? take : room;
    if (!r.copy(keep ? (uint8_t*)body + stored : nullptr, keep)) return false;
    stored += keep;
    return r.copy(nullptr, take - keep);
  };

  if (*status == 204 || *status == 304 || (*status >= 100 && *status < 200)) {
    clen = 0;
    chunked = false;
  }

  if (chunked) {
    for (;;) {
      if (!r.line(line, sizeof line)) return false;
      char* end = nullptr;
      long sz = strtol(line, &end, 16);  // ";extensions" after the size are ignored
      if (end == line || sz < 0) return false;
      if (sz == 0) {  // trailers, then the blank line
        for (;;) {
          if (!r.line(line, sizeof line)) return false;
          if (!line[0]) break;
        }
        break;
      }
      if (!takeBytes((size_t)sz)) return false;
      if (!r.line(line, sizeof line)) return false;  // CRLF after each chunk
    }
  } else if (clen >= 0) {
    if (!takeBytes((size_t)clen)) return false;
  } else {  // no length: the body ends when the server closes the connection
    *keepAlive = false;
    for (;;) {
      int c = r.get();
      if (c < 0) break;
      if (stored < limit) body[stored++] = (char)c;
    }
    if (r.timedOut()) return false;
  }

  if (cap) body[stored] = 0;
  *bodyLen = stored;
  return true;
}

}  // namespace rawhttp
