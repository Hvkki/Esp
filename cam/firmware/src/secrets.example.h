#pragma once
// Copy this file to secrets.h (it is gitignored) and fill it in.

// Your Vercel deployment host, no https:// and no trailing slash.
#define SERVER_HOST "your-project.vercel.app"

// Must equal the DEVICE_TOKEN environment variable of the Vercel project.
#define DEVICE_TOKEN "paste-the-device-token-here"

// Wi-Fi networks the board may join (2.4 GHz only!). ssidPrefix is matched against the start of the
// network name, so "MyPhone" also matches a hotspot called "MyPhone 5G 1A2B".
// The strongest matching network in range wins.
struct KnownNet { const char* ssidPrefix; const char* pass; };
static const KnownNet KNOWN_NETS[] = {
  {"MyPhone", "change-me"},
};
