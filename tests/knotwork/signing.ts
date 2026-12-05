// Shared by the partner-login tests: connections as each kind of login, and what a partner's browser does at
// enrolment, done here with the same key functions the page uses (src/lib/knotwork/signing/crypto.ts).
// The owner connection is the migration URL (DIRECT_URL): CI's superuser, the laptop's owner. Only tests read it so.
import pg from 'pg';
import { dbSystem as db } from '@/core/db/system';
import { fingerprintOf, newKey, passwordOf, sealToOperator, toB64, wrapKey } from '@/lib/knotwork/signing/crypto';
import { DEV_OPERATOR_PUBLIC_KEY } from '@/lib/knotwork/signing/operator-key';
import { devOperatorKey } from '../../scripts/knotwork/operator/dev-key';
import { enrol, ensureProvisioner, PROVISIONER } from '../../scripts/knotwork/operator/lib';

export const OWNER_URL = (process.env.TEST_OWNER_URL || process.env.DIRECT_URL || process.env.DATABASE_URL_SYSTEM || process.env.DATABASE_URL)!; // TEST_OWNER_URL: where the app's system login is not the owner (plan section 6)
/** Test-only, and public: the provisioner of a throwaway test server. */
export const PROVISIONER_PASSWORD = 'knotwork-test-provisioner-password-0123456789';

export function urlAs(user: string, password: string): string {
  const u = new URL(OWNER_URL);
  u.username = user;
  u.password = password;
  return u.toString();
}
export async function open(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {}); // a dropped role's connection may be closed under it
  await c.connect();
  return c;
}
/** null when the login connects; otherwise the server's refusal. */
export async function loginRefusal(user: string, password: string): Promise<string | null> {
  try {
    await (await open(urlAs(user, password))).end();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
export const owner = () => open(OWNER_URL);
/** A real non-superuser knotwork_provisioner (so Postgres 16+'s IN ROLE and admin-option rules are exercised). */
export async function provisioner(): Promise<pg.Client> {
  const o = await owner();
  try {
    await ensureProvisioner(o, PROVISIONER_PASSWORD, { rotate: true });
  } finally {
    await o.end();
  }
  return open(urlAs(PROVISIONER, PROVISIONER_PASSWORD));
}
export const dbName = async () => (await db.$queryRaw<{ d: string }[]>`SELECT current_database() AS d`)[0]!.d;

/** Two logins shaped like the app's in enforce mode (own nothing; the app's grants on schema public): one NOBYPASSRLS like app_rw, one BYPASSRLS like app_sys. Named per database: roles are shared by a whole server. */
export async function appShaped(): Promise<{ rw: string; sys: string; password: string; drop: () => Promise<void> }> {
  const base = `kwprobe_${(await dbName()).replace(/[^a-z0-9_]/gi, '_')}`.slice(0, 50);
  const [rw, sys, password] = [`${base}_rw`, `${base}_sys`, 'kwprobe-test-password-0123456789abcdef'];
  const o = await owner();
  const drop = async () => {
    const c = await owner();
    try {
      for (const r of [rw, sys]) {
        if ((await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r])).rowCount) await c.query(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
      }
    } finally {
      await c.end();
    }
  };
  try {
    await drop();
    await o.query(`CREATE ROLE "${rw}" LOGIN NOBYPASSRLS NOSUPERUSER PASSWORD '${password}'; CREATE ROLE "${sys}" LOGIN BYPASSRLS NOSUPERUSER PASSWORD '${password}'`);
    for (const r of [rw, sys]) await o.query(`GRANT USAGE ON SCHEMA public TO "${r}"; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${r}"; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${r}"`);
  } finally {
    await o.end();
  }
  return { rw, sys, password, drop };
}

/** Drops every partner login this database maps, and the rows. Tests drop the roles they create. */
export async function dropPartnerLogins() {
  const o = await owner();
  try {
    const { rows } = await o.query<{ r: string }>(`SELECT DISTINCT role_name::text AS r FROM knotwork_private.partner_role`);
    await o.query('DELETE FROM knotwork_private.consent_signature; DELETE FROM knotwork_private.partner_role');
    for (const { r } of rows) if ((await o.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r])).rowCount) await o.query(`DROP ROLE "${r}"`);
  } finally {
    await o.end();
  }
}

export type Filed = { k: Uint8Array<ArrayBuffer>; password: string; fingerprint: string; prf: Uint8Array<ArrayBuffer>; credentialId: string };
/** What the enrolment page does in a partner's browser, with a random value standing in for the passkey's PRF output. */
export async function fileEnrolment(userId: string, orgId: string, sealTo = DEV_OPERATOR_PUBLIC_KEY, sealFor = userId): Promise<Filed> {
  const k = newKey();
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const credentialId = toB64(crypto.getRandomValues(new Uint8Array(16)));
  await db.partnerCredential.deleteMany({ where: { userId } });
  await db.partnerEnrolment.deleteMany({ where: { userId } });
  await db.partnerEnrolment.create({ data: { userId, sealedKey: await sealToOperator(sealTo, k, sealFor) } });
  await db.partnerCredential.create({ data: { userId, credentialId, wrappedKey: await wrapKey(prf, k), label: 'test authenticator' } });
  return { k, password: passwordOf(k), fingerprint: await fingerprintOf(k, userId, orgId), prf, credentialId };
}
/** Files an enrolment and has the operator approve it, as the provisioner. Returns the partner's password. */
export async function enrolPartner(prov: pg.Client, userId: string, orgSlug: string): Promise<Filed & { role: string }> {
  const { id: orgId } = await db.org.findUniqueOrThrow({ where: { slug: orgSlug }, select: { id: true } });
  const filed = await fileEnrolment(userId, orgId);
  const { email } = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  const { role } = await enrol(prov, { email, orgSlug, fingerprint: filed.fingerprint, operatorKey: await devOperatorKey() });
  return { ...filed, role };
}
export const DIGEST = (c: string) => c.repeat(64);
