// Host test for firmware/src/link.h. Build & run: see firmware/test/host/run.sh
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

static uint32_t g_now = 0;
static uint32_t fakeNow() { return g_now += 1; }  // every clock read advances 1 ms
#define RAWHTTP_NOW() fakeNow()
#include "../../src/link.h"

// Delivers the script in pieces of random size (1..maxPiece). Empty script -> closed (-1).
// hang=true: after the script, return 0 (timeout slices) forever instead of closing.
struct FakeStream {
  std::string data;
  size_t pos = 0;
  size_t maxPiece = 1;
  bool hang = false;
  unsigned seed = 1;
  int readSome(uint8_t* b, size_t n, uint32_t) {
    if (pos >= data.size()) { g_now += 5; return hang ? 0 : -1; }
    seed = seed * 1103515245u + 12345u;
    size_t piece = 1 + (seed >> 8) % maxPiece;
    size_t k = data.size() - pos;
    if (k > piece) k = piece;
    if (k > n) k = n;
    memcpy(b, data.data() + pos, k);
    pos += k;
    return (int)k;
  }
};

static int fails = 0, passes = 0;
#define CHECK(cond, msg) do { if (cond) { passes++; } else { fails++; printf("FAIL: %s (line %d)\n", msg, __LINE__); } } while (0)

struct Out { char body[512]; size_t len; int status; bool keep; bool ok; };
static Out run(const std::string& resp, size_t maxPiece = 1, bool hang = false, size_t cap = 512) {
  FakeStream s; s.data = resp; s.maxPiece = maxPiece; s.hang = hang;
  Out o{}; char buf[512];
  o.ok = rawhttp::readResponse(s, 2000, buf, cap, &o.len, &o.status, &o.keep);
  memcpy(o.body, buf, sizeof buf);
  return o;
}

int main() {
  // 1. content-length, keep-alive
  for (size_t piece : {1, 3, 17, 300}) {
    Out o = run("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 30\r\nConnection: keep-alive\r\n\r\n{\"ok\":true,\"watch\":true,\"x\":1}", piece);
    CHECK(o.ok && o.status == 200 && o.keep && o.len == 30 && strcmp(o.body, "{\"ok\":true,\"watch\":true,\"x\":1}") == 0, "content-length keep-alive");
  }
  // 2. chunked with extension, multiple chunks, trailer
  {
    Out o = run("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\nhello\r\n7\r\n, world\r\n0\r\nX-T: y\r\n\r\n", 2);
    CHECK(o.ok && o.status == 200 && o.len == 12 && strcmp(o.body, "hello, world") == 0, "chunked");
  }
  // 3. chunked hex sizes (a = 10 bytes)
  {
    Out o = run("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\na\r\n0123456789\r\n0\r\n\r\n", 4);
    CHECK(o.ok && o.len == 10 && strcmp(o.body, "0123456789") == 0, "chunked hex");
  }
  // 4. 204 has no body even without a length, connection stays usable
  {
    Out o = run("HTTP/1.1 204 No Content\r\nConnection: keep-alive\r\n\r\n");
    CHECK(o.ok && o.status == 204 && o.len == 0 && o.keep, "204 no body");
  }
  // 5. read-until-close: HTTP/1.0 and no length
  {
    Out o = run("HTTP/1.0 200 OK\r\n\r\nabc");
    CHECK(o.ok && o.status == 200 && o.len == 3 && !o.keep && strcmp(o.body, "abc") == 0, "http/1.0 until close");
    Out p = run("HTTP/1.1 200 OK\r\n\r\nxyz", 2);
    CHECK(p.ok && p.len == 3 && !p.keep, "no length until close");
  }
  // 6. Connection: close is honoured
  {
    Out o = run("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    CHECK(o.ok && !o.keep && o.len == 2, "connection close");
  }
  // 7. body longer than the buffer: stored truncated, stream stays in sync (next response parses)
  {
    std::string big(1000, 'a');
    std::string two = "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n" + big;
    FakeStream s; s.data = two; s.maxPiece = 7;
    char buf[64]; size_t len; int st; bool keep;
    bool ok1 = rawhttp::readResponse(s, 2000, buf, sizeof buf, &len, &st, &keep);
    CHECK(ok1 && len == 63 && buf[63] == 0 && st == 200, "oversized body truncated");
    CHECK(s.pos == two.size() && keep, "oversized body fully consumed from the stream");
  }
  // 9. server closes before the response is complete -> failure (caller retries on a fresh socket)
  {
    Out o = run("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc");
    CHECK(!o.ok, "truncated body fails");
    Out p = run("HTTP/1.1 200 OK\r\nContent-Le");
    CHECK(!p.ok, "truncated headers fail");
    Out q = run("");
    CHECK(!q.ok, "empty stream fails");
  }
  // 10. silence -> timeout failure, not a hang
  {
    Out o = run("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab", 1, true);
    CHECK(!o.ok, "timeout fails");
  }
  // 11. garbage status line fails
  {
    Out o = run("FTP/1.1 200 OK\r\n\r\n");
    CHECK(!o.ok, "non-http fails");
  }
  // 12. header names are case-insensitive, extra spaces tolerated
  {
    Out o = run("HTTP/1.1 200 OK\r\nCONTENT-LENGTH:    4\r\nconnection:Close\r\n\r\nabcd");
    CHECK(o.ok && o.len == 4 && !o.keep && strcmp(o.body, "abcd") == 0, "case-insensitive headers");
  }
  // 13. a realistic Vercel-style reply with many headers and a JSON body with cmds
  {
    std::string body = "{\"ok\":true,\"cmds\":[{\"seq\":42,\"type\":\"photo\",\"res\":\"QSXGA\",\"q\":10,\"at\":1}],\"watch\":true,\"interval\":2500,\"t\":1}";
    char hdr[256];
    snprintf(hdr, sizeof hdr, "HTTP/1.1 200 OK\r\nDate: x\r\nContent-Type: application/json\r\nContent-Length: %zu\r\nCache-Control: no-store\r\nServer: Vercel\r\nConnection: keep-alive\r\n\r\n", body.size());
    Out o = run(std::string(hdr) + body, 9);
    CHECK(o.ok && o.keep && o.len == body.size() && strcmp(o.body, body.c_str()) == 0, "realistic reply");
  }
  printf("%d passed, %d failed\n", passes, fails);
  return fails ? 1 : 0;
}
