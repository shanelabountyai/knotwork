// Test partners' database logins (plan step 5, D-265). A test partner gets a real `kwp_` login the first time they
// sign, made by the owner (the operator's fingerprint flow has its own tests: partner-logins-db, signing-db), and
// mapped to the workspace they sign for. Every login made here is dropped when the file ends.
import pg from 'pg';
import { requireOrg } from '@/core/authz/guards';
import { partnerRoleName } from '@/lib/knotwork/signing/roles';
import { owner, urlAs } from './signing';

export const TEST_PARTNER_PASSWORD = 'knotwork-test-partner-password-0123456789abcdef';
const made = new Set<string>();
const clients = new Map<string, pg.Client>();
// One owner connection per test file, not one per call: the action harness seeds a signed request for every action
// (tests/fixtures/app.ts), and a connection per call put the template's fixed 180 s harness limit out of reach in CI.
let ownerClient: Promise<pg.Client> | null = null;
const sys = () => (ownerClient ??= owner().then((c) => (c.on('error', () => {}), c)));

/** Makes `userId`'s login (once) and enrols it for `orgId` (once). */
export async function ensureLogin(userId: string, orgId: string): Promise<string> {
  const role = partnerRoleName(userId);
  if (made.has(`${role}/${orgId}`)) return role;
  const o = await sys();
  if (!(await o.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount) {
    await o.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS PASSWORD '${TEST_PARTNER_PASSWORD}' IN ROLE knotwork_partner`);
  }
  await o.query(`INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [role, userId, orgId]);
  made.add(`${role}/${orgId}`);
  return role;
}

/** One knotwork_sign call as `userId`'s own login. Returns the refusal, or null when signed. */
export async function signAs(userId: string, orgId: string, s: { requestId: string; action: string; digest: string }): Promise<string | null> {
  const role = await ensureLogin(userId, orgId);
  let c = clients.get(role);
  if (!c) {
    c = new pg.Client({ connectionString: urlAs(role, TEST_PARTNER_PASSWORD) });
    c.on('error', () => {});
    await c.connect();
    clients.set(role, c);
  }
  try {
    await c.query('SELECT knotwork_sign($1, $2, $3, $4)', [s.action, orgId, s.requestId, s.digest]);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** What the browser does after a `{ sign }` answer: the signed-in person signs each request. */
export async function signAsCurrent(slug: string, signs: { requestId: string; action: string; digest: string }[]) {
  const { userId, orgId } = await requireOrg(slug);
  for (const s of signs) {
    const refusal = await signAs(userId, orgId, s);
    if (refusal) throw new Error(`test signature refused: ${refusal}`);
  }
}

export async function dropTestLogins() {
  for (const c of clients.values()) await c.end().catch(() => {});
  clients.clear();
  const roles = [...new Set([...made].map((k) => k.split('/')[0]!))];
  made.clear();
  if (!roles.length && !ownerClient) return;
  const o = await sys();
  ownerClient = null;
  try {
    await o.query('DELETE FROM knotwork_private.consent_signature WHERE role_name = ANY($1::name[])', [roles]);
    await o.query('DELETE FROM knotwork_private.partner_role WHERE role_name = ANY($1::name[])', [roles]);
    for (const r of roles) await o.query(`DROP ROLE IF EXISTS "${r}"`);
  } finally {
    await o.end();
  }
}

const digestSql = `knotwork_request_digest(id, "orgId", kind::text, "proposerId", payload, summary)`;

/** Signs an existing request as `userId` (a real knotwork_sign call as their login). For tests that build a request's state by SQL. */
export async function signRow(userId: string, action: 'propose' | 'approve' | 'decline' | 'withdraw', requestId: string) {
  const row = (await (await sys()).query<{ orgId: string; d: string }>(`SELECT "orgId", ${digestSql} AS d FROM "ConsentRequest" WHERE id = $1`, [requestId])).rows[0];
  if (!row) throw new Error('signRow: no such request');
  const refusal = await signAs(userId, row.orgId, { requestId, action, digest: row.d });
  if (refusal) throw new Error(`test signature refused: ${refusal}`);
}

/** The digest a request with these values will have (the same SQL function the trigger uses). */
export async function digestFor(r: { id: string; orgId: string; kind: string; proposerId: string; payload: unknown; summary: string }): Promise<string> {
  const o = await sys();
  return (await o.query<{ d: string }>('SELECT knotwork_request_digest($1::uuid, $2::uuid, $3, $4::uuid, $5::jsonb, $6) AS d', [r.id, r.orgId, r.kind, r.proposerId, JSON.stringify(r.payload), r.summary])).rows[0]!.d;
}

/** The proposer signs a request that does not exist yet; returns its id. For tests that insert a request by SQL. */
export async function signNew(r: { orgId: string; kind: string; proposerId: string; payload: unknown; summary: string; id?: string }): Promise<string> {
  const id = r.id ?? crypto.randomUUID();
  const o = await sys();
  await o.query('DELETE FROM knotwork_private.consent_signature WHERE request_id = $1', [id]); // a fixed id signed by an earlier seed
  const refusal = await signAs(r.proposerId, r.orgId, { requestId: id, action: 'propose', digest: await digestFor({ ...r, id }) });
  if (refusal) throw new Error(`test signature refused: ${refusal}`);
  return id;
}

/** A request's create data, signed by its proposer first: `db.consentRequest.create({ data: await proposed({...}) })`. */
export async function proposed<const T extends { orgId: string; kind: string; proposerId: string; payload: unknown; summary: string }>(d: T): Promise<T & { id: string }> {
  return { ...d, id: await signNew(d) };
}
