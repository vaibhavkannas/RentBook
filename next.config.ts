import type { NextConfig } from "next";

// On every response. The Content-Security-Policy is not here: it needs a nonce for each request (src/proxy.ts).
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
  },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Robots-Tag", value: "noindex, nofollow" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // A page load or a navigation that finds no connection waits and tries again when it is back. Without this the router falls back
  // to a full browser navigation, and the app is replaced by the browser's own error page (see src/lib/safe-refresh.ts).
  experimental: { useOffline: true },
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      // The API answers belong to one signed-in person: no cache, shared or private, may keep them.
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "private, no-store, max-age=0" }] },
    ];
  },
};

export default nextConfig;
