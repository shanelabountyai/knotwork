import type { NextConfig } from 'next';

// INV-15: on every response. HSTS is inert over http (localhost) and enforced in production.
const securityHeaders = [
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  // connect-src (plan step 5): the page talks to this app and, to sign, to Neon's shared regional HTTP host
  // (`api.<region>.aws.neon.tech`, D-258; every AWS region, D-271). What it stops: fetch, XHR, WebSocket, EventSource
  // and sendBeacon from a script on the page to any other host. What it does NOT stop (the review of PR #26, D-281):
  // a script reaching another Neon database on those hosts, in any AWS region (they serve every Neon project); a
  // script running at all (there is no script-src); data leaving by an image URL, a navigation or a form post (no
  // img-src, default-src or form-action); or a script using an unlocked password where it is, to sign as that partner.
  // The value is pinned by tests/knotwork/structure.test.ts, and sign.ts offers the Neon route only on a host it allows.
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; connect-src 'self' https://*.aws.neon.tech" },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
];

const config: NextConfig = {
  // The generated Prisma client and the pg driver stay on the server.
  serverExternalPackages: ['@prisma/client', 'pg'],
  poweredByHeader: false,
  headers: async () => [
    { source: '/:path*', headers: securityHeaders },
    // Share pages (spec §7c). Listed last, so its Referrer-Policy overrides the global one:
    // the token in the URL must never leave in a Referer header.
    {
      source: '/s/:path*',
      headers: [
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
      ],
    },
    // Knotwork RSVP links (rule 3, INV-07): the same three headers, for the same reason: the token is in the URL.
    {
      source: '/r/:path*',
      headers: [
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
      ],
    },
    // Knotwork photo upload links (rule 3, INV-07): the same three headers again; this token is in the URL too.
    {
      source: '/p/:path*',
      headers: [
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
      ],
    },
    // Knotwork vendor read-only links (D-42, rule 3, INV-07): the same three headers; this token is in the URL too.
    {
      source: '/v/:path*',
      headers: [
        { key: 'Referrer-Policy', value: 'no-referrer' },
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        { key: 'Cache-Control', value: 'private, no-store, max-age=0' },
      ],
    },
  ],
};

export default config;
