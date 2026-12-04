// THE LOCAL-ONLY RELAY (Shane's answer 3). In local development and CI there is no Neon endpoint for a browser to
// reach, so there, and only there, the browser hands the partner's password to this server, which opens the partner's
// own connection and makes the one call a partner login can make. On a real deployment the browser connects to the
// database host itself and this file answers nothing (relay-guard.ts): the server never holds a partner's password.
//
// The login it opens is ALWAYS the signed-in person's own (`kwp_<their user id>`), and the workspace is ALWAYS the one
// in the URL they are a partner of: neither comes from the request body. The password is used for one connection and
// is not logged, stored or returned.
import pg from 'pg';
import { z } from 'zod';
import { relayAllowed, servedLocally } from './relay-guard';
import { partnerRoleName, SIGN_ACTIONS } from './roles';

const Body = z.discriminatedUnion('op', [
  z.object({ op: z.literal('check'), password: z.string().regex(/^[0-9a-f]{64}$/) }),
  z.object({ op: z.literal('sign'), password: z.string().regex(/^[0-9a-f]{64}$/), action: z.enum(SIGN_ACTIONS), requestId: z.uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }),
]);

export type RelayAnswer = { status: 404 | 400 } | { status: 200; body: { ok: true } | { ok: false; reason: 'login' | 'refused'; message: string } };

/**
 * `databaseUrl` and `e` decide whether the relay exists at all; that is checked BEFORE the body is looked at, so on
 * any other host the password in a request is never read. `readBody` is called only once the relay is allowed.
 */
export async function relay(databaseUrl: string | undefined, e: Record<string, string | undefined>, who: { userId: string; orgId: string; isPartner: boolean; host: string | null }, readBody: () => Promise<unknown>): Promise<RelayAnswer> {
  if (!relayAllowed(databaseUrl, e) || !servedLocally(who.host) || !who.isPartner) return { status: 404 };
  const parsed = Body.safeParse(await readBody().catch(() => null));
  if (!parsed.success) return { status: 400 };
  const input = parsed.data;
  const url = new URL(databaseUrl!);
  const client = new pg.Client({ host: url.hostname, port: Number(url.port || 5432), database: url.pathname.slice(1), user: partnerRoleName(who.userId), password: input.password, connectionTimeoutMillis: 5000 });
  client.on('error', () => {});
  try {
    await client.connect();
  } catch {
    return { status: 200, body: { ok: false, reason: 'login', message: 'The database did not accept this login. If you have just enrolled, the operator may not have approved it yet.' } };
  }
  try {
    if (input.op === 'check') await client.query('SELECT session_user');
    else await client.query('SELECT knotwork_sign($1, $2, $3, $4)', [input.action, who.orgId, input.requestId, input.digest]);
    return { status: 200, body: { ok: true } };
  } catch (err) {
    const message = err instanceof Error && /^knotwork sign: /.test(err.message) ? err.message.replace(/^knotwork sign: /, '') : 'the database refused it';
    return { status: 200, body: { ok: false, reason: 'refused', message: `Not signed: ${message}.` } };
  } finally {
    await client.end().catch(() => {});
  }
}
