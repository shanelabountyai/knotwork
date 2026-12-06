import type { NextConfig } from 'next';

// INV-15: on every response. HSTS is inert over http (localhost) and enforced in production.
const securityHeaders = [
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  // connect-src (plan step 5): the page talks to this app and, to sign, to Neon's shared regional HTTP host
  // (`api.<region>.aws.neon.tech`, D-258). That host serves every Neon database, so this cannot stop a script on the
  // page from reaching another Neon database there; it stops every other destination.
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
