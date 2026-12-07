// The browser's half of prepare, sign, commit (plan step 5, D-265). Browser only. A designated action answered
// `{ sign: [...] }`; this calls knotwork_sign once per item AS THE PARTNER'S OWN LOGIN, then the form is submitted
// again with the ids. Two routes, and the server picks which one the page gets (signed-form.tsx):
//   relay  local development and CI only: the password goes to this app's localhost relay (relay.ts), which opens
//          the partner's connection. The relay route refuses on any other host.
//   neon   everywhere else: the browser connects to Neon itself over HTTPS (D-204; spike N3, D-256), so the password
//          never passes through this app's server. The driver sends it to Neon's shared regional host
//          `api.<region>.aws.neon.tech` (D-258), which `connect-src` allows in next.config.ts.
// The password is held for one call and dropped. No retry: a refusal is the answer (N4.4, D-258).
import type { SignRequest } from '../consent/signature';
import { relayAllowed } from './relay-guard';
import { partnerRoleName } from './roles';

export type SignRoute = { via: 'relay'; slug: string } | { via: 'neon'; host: string; database: string };
export class SignRefused extends Error {}

const LOGIN = 'The database did not accept your signing login. If you have just enrolled, the operator may not have approved it yet.';

/**
 * Neon's HTTP endpoint answers a wrong password with HTTP 400 and Postgres's own text, and NO SQLSTATE (D-257), so a
 * login failure is recognised by the message, never by `28P01`. knotwork_sign's own refusals start `knotwork sign: `.
 */
export function refusal(e: unknown): string {
  const m = e instanceof Error ? e.message : '';
  if (/password authentication failed|role "[^"]*" does not exist/i.test(m)) return LOGIN;
  const own = /knotwork sign: ([^\n]+)/.exec(m);
  return `Not signed: ${own ? own[1]!.trim() : 'the database refused it'}.`;
}

async function viaRelay(slug: string, password: string, r: SignRequest) {
  // The relay takes the login and the workspace from the session and the URL, never from the body.
  const res = await fetch(`/o/${slug}/wedding/signing/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'sign', password, ...r }) });
  const body = res.ok ? ((await res.json()) as { ok: true } | { ok: false; message: string }) : null;
  if (!body) throw new SignRefused('The local signing relay did not answer.');
  if (!body.ok) throw new SignRefused(body.message);
}

async function viaNeon(host: string, database: string, userId: string, password: string, orgId: string, r: SignRequest) {
  const { neon } = await import('@neondatabase/serverless');
  const url = `postgresql://${partnerRoleName(userId)}:${password}@${host}/${encodeURIComponent(database)}?sslmode=require`;
  try {
    await neon(url, { disableWarningInBrowsers: true }).query('SELECT knotwork_sign($1, $2, $3, $4)', [r.action, orgId, r.requestId, r.digest]);
  } catch (e) {
    throw new SignRefused(refusal(e));
  }
}

/** Signs each request in order, as `userId`'s login in `orgId`. Returns the ids, in order, for `signed[]`. */
export async function signAll(route: SignRoute, who: { userId: string; orgId: string }, password: string, sign: SignRequest[]): Promise<string[]> {
  for (const r of sign) {
    if (route.via === 'relay') await viaRelay(route.slug, password, r);
    else await viaNeon(route.host, route.database, who.userId, password, who.orgId, r);
  }
  return sign.map((r) => r.requestId);
}
/**
 * Where this page's browser signs (sign.ts). The local relay where relay-guard allows it; Neon's HTTP endpoint when
 * the database is on a Neon AWS host (the host and database name come from DATABASE_URL, plan section 3: no new key, and neither
 * is a secret: the app's own credentials in that URL are never passed on); nowhere otherwise.
 */
export function signRoute(databaseUrl: string | undefined, e: Record<string, string | undefined>, slug: string): SignRoute | null {
  if (relayAllowed(databaseUrl, e)) return { via: 'relay', slug };
  try {
    const url = new URL(databaseUrl ?? '');
    // Only a host that next.config.ts's `connect-src` lets the page reach (`https://*.aws.neon.tech`). Any other Neon
    // host would be offered here and then blocked by the browser, and the partner told the database refused (D-281).
    return /\.aws\.neon\.tech$/.test(url.hostname) ? { via: 'neon', host: url.hostname, database: decodeURIComponent(url.pathname.slice(1)) } : null;
  } catch {
    return null;
  }
}

