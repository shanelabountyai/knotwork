// Shane's answer 3 (PR #10, section 8, question 3): local development and CI have no Neon endpoint for a browser to
// reach, so there a partner's password passes through a relay on the local server. That relay must exist NOWHERE
// else: it is the one path on which the server sees a partner's password. It answers only when the database host is
// LITERALLY `localhost` or `127.0.0.1` AND `VERCEL` is unset. Not the template's local-guard.ts, which only
// recognises three cloud host names and would let any other host through.
//
// Pure, so the refusals are tested one host at a time (tests/knotwork/signing-pure.test.ts).
const LOCAL_HOSTS: readonly string[] = ['localhost', '127.0.0.1'];

export function relayAllowed(databaseUrl: string | undefined, e: Record<string, string | undefined>): boolean {
  if (e.VERCEL || e.VERCEL_ENV) return false; // any value at all: Vercel sets VERCEL=1 on every deployment, preview included
  if (!databaseUrl) return false;
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return false;
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return false;
  // A `host=` query parameter overrides the URL's host for the pg driver; a URL that carries one is not literally local.
  if (['host', 'hostaddr', 'port', 'service'].some((k) => url.searchParams.has(k))) return false;
  return LOCAL_HOSTS.includes(url.hostname);
}

/**
 * A second condition, on the request itself (found by this change's review): the page or request must have been
 * addressed to localhost too. A deployment that is not on Vercel and reaches its database through a proxy on
 * 127.0.0.1 passes the test above; it is not served AT localhost, so the relay still does not exist there.
 */
export const servedLocally = (hostHeader: string | null | undefined): boolean => LOCAL_HOSTS.includes((hostHeader ?? '').replace(/:\d+$/, '').toLowerCase());
