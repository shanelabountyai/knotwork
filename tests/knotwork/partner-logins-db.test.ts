import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { now } from '@/core/clock';
import { addDays, todayIn } from '@/lib/knotwork/days';
import { fingerprintOf, passwordOf } from '@/lib/knotwork/signing/crypto';
import { DEMO_PARTNER_PASSWORDS, partnerRoleName } from '@/lib/knotwork/signing/roles';
import { devOperatorKey } from '../../scripts/knotwork/operator/dev-key';
import { checkCap, countRoles, enrol, ensureDemoLogins, ensureProvisioner, OperatorRefusal, PARTNER_GROUP, PROVISIONER, reset, sweep } from '../../scripts/knotwork/operator/lib';
import { COUPLE, LIFE_COUPLE, seedCouple, seedLifeCouple } from '../../scripts/knotwork/seed-couple';
import { resetAuthTables } from '../helpers/auth';
import { addMember, makeOrg } from '../helpers/org';
import { TEST_OWNER_URL } from '../helpers/owner';
import { db, makeWedding, type Couple } from './db';
import { appShaped, DIGEST, dropPartnerLogins, enrolPartner, fileEnrolment, loginRefusal, open, owner, provisioner, PROVISIONER_PASSWORD, urlAs } from './signing';

// Plan PR #10, step 4: schema and enrolment, NOT YET REQUIRED (D-217: the trigger that requires a signature is step 5).
// What is tested here is everything that exists now: the private schema, knotwork_sign and knotwork_request_digest,
// and the operator's enrol, reset, sweep and demo-login code run as a real non-superuser knotwork_provisioner.
// The plan's attacks 5, 6, 11, 12 and 13 are here; the others need the trigger and come with step 5.
// Migration: prisma/migrations/20261203000010_knotwork_partner_logins.
const MIGRATION = 'prisma/migrations/20261203000010_knotwork_partner_logins/migration.sql';
const DENIED = /permission denied/;
const NOT_ENROLLED = /this login is not enrolled for that workspace/;
const date = () => addDays(todayIn('America/Chicago', now()), 330);
const refusal = async (c: pg.Client, q: string, params: unknown[] = []) => {
  try {
    await c.query(q, params);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
};
const SIGN = 'SELECT knotwork_sign($1, $2, $3, $4)';
const uuid = () => crypto.randomUUID();

let c: Couple;
let own: pg.Client;
let prov: pg.Client;
let app: Awaited<ReturnType<typeof appShaped>>;
const opened: pg.Client[] = [];
const as = async (user: string, password: string) => {
  const cl = await open(urlAs(user, password));
  opened.push(cl);
  return cl;
};
const signatures = async (where = 'true') => (await own.query(`SELECT request_id, action, user_id, org_id, role_name::text AS role_name, digest, used_at FROM knotwork_private.consent_signature WHERE ${where} ORDER BY signed_at`)).rows;

beforeAll(async () => {
  own = await owner();
  prov = await provisioner();
  app = await appShaped();
});
afterAll(async () => {
  await dropPartnerLogins();
  await app.drop();
  await prov.end();
  await own.end();
});
beforeEach(async () => {
  await dropPartnerLogins();
  c = await makeWedding(date());
});
afterEach(async () => {
  for (const cl of opened.splice(0)) await cl.end().catch(() => {});
});

describe('the migration', () => {
  const file = readFileSync(MIGRATION, 'utf8');
  const code = file.replace(/--[^\n]*/g, '');
  it('adds and replaces nothing: no CREATE OR REPLACE, no DROP, no ALTER of an old function, and no trigger at all (nothing is refused yet)', () => {
    expect(code).not.toMatch(/CREATE OR REPLACE|DROP (TRIGGER|FUNCTION|TABLE|SCHEMA)|ALTER FUNCTION|CREATE TRIGGER/);
  });
  it('the group is created only if absent: its block runs again without error (CI\'s shadow database replays it on the same server)', async () => {
    const block = /DO \$\$[\s\S]*?END \$\$;/.exec(file)![0];
    expect(block).toContain(`IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PARTNER_GROUP}')`);
    await own.query(block);
    await own.query(block);
    expect((await own.query(`SELECT rolcanlogin, rolsuper, rolcreaterole, rolbypassrls FROM pg_roles WHERE rolname = $1`, [PARTNER_GROUP])).rows).toEqual([{ rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolbypassrls: false }]);
  });
  it('both functions pin search_path with pg_temp last; knotwork_sign is definer and the digest is not', async () => {
    const fns = (await own.query(`SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname IN ('knotwork_sign', 'knotwork_request_digest') ORDER BY 1`)).rows;
    expect(fns).toEqual([
      { proname: 'knotwork_request_digest', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
      { proname: 'knotwork_sign', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: true },
    ]);
  });
  it('knotwork_sign is executable by its owner and the partner group and nobody else; PUBLIC holds nothing in the private schema', async () => {
    const acl = (await own.query(`SELECT (aclexplode(proacl)).grantee::regrole::text AS grantee FROM pg_proc WHERE proname = 'knotwork_sign'`)).rows.map((r) => r.grantee).sort();
    const me = (await own.query(`SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE proname = 'knotwork_sign'`)).rows[0].o;
    expect(acl).toEqual([PARTNER_GROUP, me].sort());
    // Asked as the app-shaped logins: what PUBLIC holds is what a login with no grant of its own holds.
    for (const role of [app.rw, app.sys]) {
      const r = (await own.query(`SELECT has_schema_privilege($1, 'knotwork_private', 'USAGE') AS usage, has_schema_privilege($1, 'knotwork_private', 'CREATE') AS "create", has_table_privilege($1, 'knotwork_private.partner_role', 'SELECT') AS map, has_table_privilege($1, 'knotwork_private.consent_signature', 'INSERT') AS sig, has_function_privilege($1, 'knotwork_sign(text, uuid, uuid, text)', 'EXECUTE') AS sign`, [role])).rows[0];
      expect(r, role).toEqual({ usage: false, create: false, map: false, sig: false, sign: false });
    }
  });
  it('the two Prisma tables belong to a person and go with the account', async () => {
    await fileEnrolment(c.a, c.orgId);
    await db.user.delete({ where: { id: c.helper } });
    expect(await db.partnerCredential.count({ where: { userId: c.a } })).toBe(1);
    await db.membership.deleteMany({ where: { userId: c.a } });
    await db.user.delete({ where: { id: c.a } });
    expect(await db.partnerCredential.count()).toBe(0);
    expect(await db.partnerEnrolment.count()).toBe(0);
  });
});

describe('knotwork_request_digest', () => {
  const digest = async (id: string, org: string, kind: string, proposer: string, payload: string, summary: string) =>
    (await own.query('SELECT knotwork_request_digest($1, $2, $3, $4, $5::jsonb, $6) AS d', [id, org, kind, proposer, payload, summary])).rows[0].d as string;
  it('is 64 hex characters, the same for the same content, whatever order the payload\'s keys were written in', async () => {
    const [id, org, who] = [uuid(), uuid(), uuid()];
    const d = await digest(id, org, 'spend', who, '{"amountCents": 90000, "categoryId": "x"}', 'Spend $900.00 on flowers');
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(await digest(id, org, 'spend', who, '{"categoryId":"x","amountCents":90000}', 'Spend $900.00 on flowers')).toBe(d);
  });
  it('changes when any one of the six values changes, the summary included', async () => {
    type Six = [string, string, string, string, string, string];
    const base: Six = [uuid(), uuid(), 'spend', uuid(), '{"amountCents": 90000}', 'Spend $900.00'];
    const d = await digest(...base);
    const variants: Six[] = [
      [uuid(), base[1], base[2], base[3], base[4], base[5]],
      [base[0], uuid(), base[2], base[3], base[4], base[5]],
      [base[0], base[1], 'book_vendor', base[3], base[4], base[5]],
      [base[0], base[1], base[2], uuid(), base[4], base[5]],
      [base[0], base[1], base[2], base[3], '{"amountCents": 90001}', base[5]],
      [base[0], base[1], base[2], base[3], base[4], 'Spend $9.00'],
    ];
    const all = await Promise.all(variants.map((v) => digest(...v)));
    expect(new Set([d, ...all]).size).toBe(7);
  });
  it('a value cannot slide from one field into the next (the six are an array, not a joined string)', async () => {
    const [id, org, who] = [uuid(), uuid(), uuid()];
    expect(await digest(id, org, 'spend', who, '{"a": "b"}', 'x y')).not.toBe(await digest(id, org, 'spend', who, '{"a": "b x"}', 'y'));
  });
  it('the app\'s login may call it (it reads no table)', async () => {
    const rw = await as(app.rw, app.password);
    expect(await refusal(rw, `SELECT knotwork_request_digest($1, $2, 'spend', $3, '{}'::jsonb, 'x')`, [uuid(), uuid(), uuid()])).toBeNull();
  });
});

describe('the operator enrols a partner (Shane\'s answer 1), as a real non-superuser provisioner', () => {
  it('the provisioner is CREATEROLE and nothing more, and holds the group with the admin option only', async () => {
    expect((await own.query(`SELECT rolsuper, rolcreaterole, rolbypassrls, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1`, [PROVISIONER])).rows).toEqual([{ rolsuper: false, rolcreaterole: true, rolbypassrls: false, rolcreatedb: false, rolreplication: false }]);
    expect((await own.query(`SELECT admin_option, inherit_option, set_option FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE g.rolname = $1 AND u.rolname = $2`, [PARTNER_GROUP, PROVISIONER])).rows).toEqual([{ admin_option: true, inherit_option: false, set_option: false }]);
    // It reaches the two enrolment tables and the private mapping, and none of the wedding's own tables.
    expect(await refusal(prov, 'SELECT * FROM "ConsentRequest"')).toMatch(DENIED);
    expect(await refusal(prov, 'SELECT * FROM "Wedding"')).toMatch(DENIED);
    expect(await refusal(prov, 'SELECT "totpSecretSealed" FROM "User"')).toMatch(DENIED);
    expect(await refusal(prov, `UPDATE "Membership" SET "role" = 'owner'`)).toMatch(DENIED);
    expect(await refusal(prov, SIGN, ['propose', c.orgId, uuid(), DIGEST('a')])).toMatch(DENIED); // it administers the group; it is not a signer
    expect(await refusal(prov, `ALTER ROLE "${app.rw}" PASSWORD 'x'`)).toMatch(DENIED);
    expect(await refusal(prov, `CREATE ROLE kwp_made_with_bypass LOGIN BYPASSRLS`)).toMatch(DENIED);
  });

  it('enrol: the sealed password opens, the fingerprint matches, the login is created for that workspace only, and the audit line is written', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    expect(a.role).toBe(partnerRoleName(c.a));
    expect((await own.query(`SELECT rolcanlogin, rolsuper, rolcreaterole, rolbypassrls, rolcreatedb, rolreplication, rolconnlimit, rolconfig FROM pg_roles WHERE rolname = $1`, [a.role])).rows).toEqual([
      { rolcanlogin: true, rolsuper: false, rolcreaterole: false, rolbypassrls: false, rolcreatedb: false, rolreplication: false, rolconnlimit: 2, rolconfig: ['statement_timeout=5s'] },
    ]);
    expect((await own.query(`SELECT g.rolname::text AS g FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1`, [a.role])).rows).toEqual([{ g: PARTNER_GROUP }]);
    expect((await own.query('SELECT user_id, org_id, state FROM knotwork_private.partner_role WHERE role_name = $1', [a.role])).rows).toEqual([{ user_id: c.a, org_id: c.orgId, state: 'active' }]);
    expect(await loginRefusal(a.role, a.password)).toBeNull();
    expect(await loginRefusal(a.role, passwordOf(crypto.getRandomValues(new Uint8Array(32))))).toMatch(/password authentication failed/);
    // The enrolment is approved and keeps no sealed password; the wrapped copy is untouched.
    expect(await db.partnerEnrolment.findUniqueOrThrow({ where: { userId: c.a } })).toMatchObject({ state: 'approved', sealedKey: '' });
    expect(await db.partnerCredential.count({ where: { userId: c.a } })).toBe(1);
    const log = await db.auditEvent.findMany({ where: { orgId: c.orgId, action: 'knotwork.signing.enrolled' } });
    expect(log).toMatchObject([{ actorUserId: null, targetType: 'user', targetId: c.a, data: { by: 'operator', role: a.role } }]);
  });

  it('refusals: a wrong fingerprint, a helper, a stranger, a second time, a demo account; none creates a role', async () => {
    const key = await devOperatorKey();
    const before = await countRoles(own);
    const filed = await fileEnrolment(c.a, c.orgId);
    const wrong = filed.fingerprint.replace(/^./, (ch) => (ch === '0' ? '1' : '0'));
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: wrong, operatorKey: key })).rejects.toThrow(/the fingerprint does not match/);
    await expect(enrol(prov, { email: 'nobody@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/no account/);
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: 'no-such-workspace', fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/no workspace/);
    await fileEnrolment(c.helper, c.orgId);
    await expect(enrol(prov, { email: 'maple@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/not a partner \(owner\) of that workspace/);
    await expect(enrol(prov, { email: 'rowan@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/has not asked to be enrolled/);
    await db.user.update({ where: { id: c.b }, data: { isDemo: true } });
    await expect(enrol(prov, { email: 'rowan@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/demo account/);
    expect(await countRoles(own)).toBe(before);
    expect((await own.query('SELECT count(*)::int AS n FROM knotwork_private.partner_role')).rows[0].n).toBe(0);
    // The real fingerprint, spoken with spaces and capitals, is accepted; a second enrolment for the same workspace is not.
    await enrol(prov, { email: ' Juniper@Example.test ', orgSlug: c.slug, fingerprint: filed.fingerprint.toUpperCase().replace(/(.{4})/g, '$1 '), operatorKey: key });
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/already enrolled for that workspace/);
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toBeInstanceOf(OperatorRefusal);
  });

  it('attack 13: the app\'s login files or replaces an enrolment in a partner\'s name; the fingerprint check stops it', async () => {
    const real = await fileEnrolment(c.a, c.orgId); // Juniper read this fingerprint to the operator
    const rw = await as(app.sys, app.password); // BYPASSRLS, like app_sys: it can write both enrolment tables
    const forger = await fileEnrolment(c.b, c.orgId); // the forger's own password, sealed properly ...
    const forged = await db.partnerEnrolment.findUniqueOrThrow({ where: { userId: c.b } });
    expect(await refusal(rw, 'UPDATE "PartnerEnrolment" SET "sealedKey" = $1 WHERE "userId" = $2', [forged.sealedKey, c.a])).toBeNull(); // ... and put under Juniper's name
    const key = await devOperatorKey();
    // Sealed for Rowan's id, filed under Juniper's: it does not even open for her.
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: real.fingerprint, operatorKey: key })).rejects.toThrow(/does not open with this operator key for this person/);
    // The forger seals their password for Juniper's id instead: it opens, and its fingerprint is not the one Juniper read out.
    const second = await fileEnrolment(c.a, c.orgId);
    expect(second.fingerprint).not.toBe(real.fingerprint);
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: real.fingerprint, operatorKey: key })).rejects.toThrow(/the fingerprint does not match/);
    // Deleting her wrapped password locks her out; it enrols nobody.
    expect(await refusal(rw, 'DELETE FROM "PartnerCredential" WHERE "userId" = $1', [c.a])).toBeNull();
    expect((await own.query(`SELECT count(*)::int AS n FROM pg_roles WHERE rolname LIKE 'kwp\\_%' AND rolname = $1`, [partnerRoleName(c.a)])).rows[0].n).toBe(0);
    void forger;
  });

  it('sealed to another key, it does not open', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const filed = await fileEnrolment(c.a, c.orgId);
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: pair.privateKey })).rejects.toThrow(/does not open with this operator key/);
  });

  it('answer 4, the cap: a warning from the warning line, a plain refusal at the cap, and nobody already enrolled is affected', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    const n = await countRoles(prov);
    expect(await checkCap(prov)).toEqual({ roles: n, warning: null }); // the real lines are 400 and 490
    const filed = await fileEnrolment(c.b, c.orgId);
    const key = await devOperatorKey();
    await expect(enrol(prov, { email: 'rowan@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key, limits: { warnAt: 1, refuseAt: n } })).rejects.toThrow(new RegExp(`this database has ${n} roles and enrolment stops at ${n}`));
    expect(await countRoles(prov)).toBe(n);
    expect(await db.partnerEnrolment.findUniqueOrThrow({ where: { userId: c.b } })).toMatchObject({ state: 'pending' }); // rolled back whole
    const r = await enrol(prov, { email: 'rowan@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key, limits: { warnAt: n, refuseAt: n + 1 } });
    expect(r.warning).toBe(`Warning: ${n} roles; enrolment will be refused at ${n + 1}.`);
    expect(await loginRefusal(a.role, a.password)).toBeNull();
    const lib = readFileSync('scripts/knotwork/operator/lib.ts', 'utf8');
    expect(lib).toMatch(/export const WARN_AT = 400;/);
    expect(lib).toMatch(/export const REFUSE_AT = 490;/);
  });

  it('the fingerprint binds the person AND the workspace: a re-pointed address or email enrols nobody (the review\'s finding)', async () => {
    const key = await devOperatorKey();
    const filed = await fileEnrolment(c.a, c.orgId); // Juniper, on the page of HER wedding, read this out
    // The app's login makes Juniper an owner of another workspace and swaps the two addresses, so the operator's
    // routine command (--workspace <her wedding's address>) now resolves to the other one.
    const target = await makeOrg('someone-elses-wedding');
    await db.membership.create({ data: { orgId: target.id, userId: c.a, role: 'owner' } });
    await db.org.update({ where: { id: c.orgId }, data: { slug: 'parked' } });
    await db.org.update({ where: { id: target.id }, data: { slug: c.slug } });
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/does not match this person, this workspace/);
    await db.org.update({ where: { id: target.id }, data: { slug: 'someone-elses-wedding' } });
    await db.org.update({ where: { id: c.orgId }, data: { slug: c.slug } });
    // The emails of two accounts are swapped: the command names Juniper and resolves to Rowan, whose sealed password is his own.
    await fileEnrolment(c.b, c.orgId);
    await db.user.update({ where: { id: c.a }, data: { email: 'parked@example.test' } });
    await db.user.update({ where: { id: c.b }, data: { email: 'juniper@example.test' } });
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).rejects.toThrow(/does not match this person, this workspace/);
    await db.user.update({ where: { id: c.b }, data: { email: 'rowan@example.test' } });
    await db.user.update({ where: { id: c.a }, data: { email: 'juniper@example.test' } });
    expect((await own.query('SELECT count(*)::int AS n FROM knotwork_private.partner_role')).rows[0].n).toBe(0);
    // Unswapped, the same fingerprint enrols her, for her wedding only, and the script says which.
    expect(await enrol(prov, { email: 'juniper@example.test', orgSlug: c.slug, fingerprint: filed.fingerprint, operatorKey: key })).toMatchObject({ role: partnerRoleName(c.a), userId: c.a, orgId: c.orgId });
    const me = await as(partnerRoleName(c.a), filed.password);
    expect(await refusal(me, SIGN, ['propose', target.id, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
  });

  it('one login, one workspace: a further workspace for the same person is refused (not built), with or without a new request', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    const other = await makeOrg('second-wedding');
    await db.membership.create({ data: { orgId: other.id, userId: c.a, role: 'owner' } });
    await expect(enrol(prov, { email: 'juniper@example.test', orgSlug: other.slug, fingerprint: a.fingerprint, operatorKey: await devOperatorKey() })).rejects.toThrow(/already has a login/);
    expect((await own.query('SELECT org_id FROM knotwork_private.partner_role WHERE role_name = $1', [a.role])).rows).toEqual([{ org_id: c.orgId }]);
  });

  it('ensureProvisioner refuses a weak password, never re-creates the role, and rotates only when asked', async () => {
    await expect(ensureProvisioner(own, 'short')).rejects.toThrow(/32 to 128 characters/);
    await expect(ensureProvisioner(own, `it's-thirty-two-characters-long-with-a-quote`)).rejects.toThrow(/32 to 128 characters/);
    const oid = (await own.query('SELECT oid FROM pg_roles WHERE rolname = $1', [PROVISIONER])).rows[0].oid;
    expect(await ensureProvisioner(own, 'another-password-0123456789-abcdefghij')).toEqual({ created: false, rotated: false });
    expect(await loginRefusal(PROVISIONER, PROVISIONER_PASSWORD)).toBeNull(); // unchanged
    expect(await ensureProvisioner(own, PROVISIONER_PASSWORD, { rotate: true })).toEqual({ created: false, rotated: true });
    expect((await own.query('SELECT oid FROM pg_roles WHERE rolname = $1', [PROVISIONER])).rows[0].oid).toBe(oid);
  });
});

describe('what a partner\'s login can do: sign, for the workspaces it is enrolled for (plan attacks 5, 6 and 11)', () => {
  let a: Awaited<ReturnType<typeof enrolPartner>>;
  let b: Awaited<ReturnType<typeof enrolPartner>>;
  beforeEach(async () => {
    a = await enrolPartner(prov, c.a, c.slug);
    b = await enrolPartner(prov, c.b, c.slug);
  });

  it('a signature is recorded for the login that made it, whatever else the caller says, and changes nothing else', async () => {
    const me = await as(a.role, a.password);
    const requestId = uuid();
    const requestsBefore = await db.consentRequest.count();
    expect(await refusal(me, SIGN, ['propose', c.orgId, requestId, DIGEST('a')])).toBeNull();
    expect(await signatures()).toEqual([{ request_id: requestId, action: 'propose', user_id: c.a, org_id: c.orgId, role_name: a.role, digest: DIGEST('a'), used_at: null }]);
    expect(await db.consentRequest.count()).toBe(requestsBefore); // a signature with no following write changes nothing
    // SET ROLE moves current_user, not session_user: as the group, it still signs as itself and as nobody else.
    await me.query(`SET ROLE ${PARTNER_GROUP}`);
    expect(await refusal(me, SIGN, ['approve', c.orgId, requestId, DIGEST('a')])).toBeNull();
    expect((await signatures(`action = 'approve'`)).map((s) => s.user_id)).toEqual([c.a]);
  });

  it('one partner cannot occupy the other\'s slot: both sign the same request and action, and each has their own row (attack 16\'s ground)', async () => {
    const [ja, ro] = [await as(a.role, a.password), await as(b.role, b.password)];
    const requestId = uuid();
    await ja.query(SIGN, ['approve', c.orgId, requestId, DIGEST('a')]);
    await ro.query(SIGN, ['approve', c.orgId, requestId, DIGEST('a')]);
    expect((await signatures()).map((s) => s.user_id).sort()).toEqual([c.a, c.b].sort());
  });

  it('it reads and writes no table, and cannot become anyone else', async () => {
    const me = await as(a.role, a.password);
    for (const q of ['SELECT * FROM "ConsentRequest"', 'SELECT * FROM "User"', 'SELECT * FROM "Membership"', 'SELECT * FROM "Wedding"', 'SELECT * FROM "PartnerCredential"', 'SELECT * FROM "PartnerEnrolment"', 'SELECT * FROM "Session"', 'SELECT * FROM "_prisma_migrations"']) {
      expect(await refusal(me, q), q).toMatch(DENIED);
    }
    expect(await refusal(me, `INSERT INTO "Session" ("hash", "userId", "authAt", "expiresAt", "createdAt") VALUES ('x', '${c.b}', now(), now(), now())`)).toMatch(DENIED);
    expect(await refusal(me, 'SELECT * FROM knotwork_private.partner_role')).toMatch(DENIED);
    expect(await refusal(me, `INSERT INTO knotwork_private.consent_signature (request_id, action, user_id, org_id, role_name, digest, signed_at) VALUES (gen_random_uuid(), 'approve', '${c.b}', '${c.orgId}', '${b.role}', '${DIGEST('a')}', now())`)).toMatch(DENIED);
    expect(await refusal(me, `UPDATE knotwork_private.partner_role SET state = 'active'`)).toMatch(DENIED);
    expect(await refusal(me, `SET ROLE "${b.role}"`)).toMatch(DENIED);
    expect(await refusal(me, `SET SESSION AUTHORIZATION "${b.role}"`)).toMatch(DENIED);
    expect(await refusal(me, `SET ROLE "${app.rw}"`)).toMatch(DENIED);
    expect(await refusal(me, `CREATE ROLE kwp_made_by_a_partner LOGIN`)).toMatch(DENIED);
    expect(await refusal(me, `ALTER ROLE "${b.role}" PASSWORD '${a.password}'`)).toMatch(DENIED);
    expect(await refusal(me, 'SELECT rolpassword FROM pg_authid')).toMatch(DENIED);
    expect(await refusal(me, 'CREATE TABLE public.kwp_table (x int)')).toMatch(DENIED);
    expect(await refusal(me, 'CREATE FUNCTION public.kwp_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$')).toMatch(DENIED);
  });

  it('a workspace it is not enrolled for is refused, whatever "Membership" says', async () => {
    const other = await makeOrg('not-enrolled-here');
    await db.membership.create({ data: { orgId: other.id, userId: c.a, role: 'owner' } }); // the app can write this; the mapping it cannot
    const me = await as(a.role, a.password);
    expect(await refusal(me, SIGN, ['propose', other.id, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    expect(await refusal(me, SIGN, ['propose', uuid(), uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    expect(await signatures()).toEqual([]);
  });

  it('a temporary table named like the mapping does not answer for it (D-209)', async () => {
    const other = await makeOrg('temp-table-org');
    const me = await as(a.role, a.password);
    await me.query(`CREATE TEMP TABLE partner_role (role_name name, user_id uuid, org_id uuid, state text)`);
    await me.query(`INSERT INTO partner_role VALUES (session_user, '${c.a}', '${other.id}', 'active')`);
    await me.query(`SET search_path = pg_temp, knotwork_private, public`);
    expect(await refusal(me, SIGN, ['propose', other.id, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
  });

  it('a retired login, and a login with no mapping, are refused', async () => {
    const me = await as(a.role, a.password);
    await own.query(`UPDATE knotwork_private.partner_role SET state = 'retired' WHERE role_name = $1`, [a.role]);
    expect(await refusal(me, SIGN, ['propose', c.orgId, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    await own.query(`DELETE FROM knotwork_private.partner_role WHERE role_name = $1`, [a.role]);
    expect(await refusal(me, SIGN, ['propose', c.orgId, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    await own.query(`INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id) VALUES ($1, $2, $3)`, [a.role, c.a, c.orgId]);
    expect(await refusal(me, SIGN, ['propose', c.orgId, uuid(), DIGEST('a')])).toBeNull();
    // The mapping cannot name a login for another person: the name is the person's id.
    expect(await refusal(own, `INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id) VALUES ($1, $2, $3)`, [a.role, c.b, uuid()])).toMatch(/partner_role_name_check/);
  });

  it('what it will not sign: an unknown action, a malformed digest, a missing value', async () => {
    const me = await as(a.role, a.password);
    expect(await refusal(me, SIGN, ['expire', c.orgId, uuid(), DIGEST('a')])).toMatch(/unknown action/);
    expect(await refusal(me, SIGN, ['approve', c.orgId, uuid(), 'A'.repeat(64)])).toMatch(/64 lowercase hex/);
    expect(await refusal(me, SIGN, ['approve', c.orgId, uuid(), 'abc'])).toMatch(/64 lowercase hex/);
    expect(await refusal(me, SIGN, ['approve', c.orgId, null, DIGEST('a')])).toMatch(/every argument is required/);
    expect(await signatures()).toEqual([]);
  });

  it('signing again replaces an unused signature; a used one is never replaced; lapsed ones are cleared; a login cannot fill the table', async () => {
    const me = await as(a.role, a.password);
    const requestId = uuid();
    await me.query(SIGN, ['propose', c.orgId, requestId, DIGEST('a')]);
    await me.query(SIGN, ['propose', c.orgId, requestId, DIGEST('b')]); // the content changed before it was sent
    expect((await signatures()).map((s) => s.digest)).toEqual([DIGEST('b')]);
    await own.query(`UPDATE knotwork_private.consent_signature SET used_at = now()`); // what step 5's trigger will do
    expect(await refusal(me, SIGN, ['propose', c.orgId, requestId, DIGEST('c')])).toMatch(/has already been used/);
    expect((await signatures()).map((s) => s.digest)).toEqual([DIGEST('b')]);

    for (let i = 0; i < 20; i++) await me.query(SIGN, ['approve', c.orgId, uuid(), DIGEST('d')]);
    expect(await refusal(me, SIGN, ['approve', c.orgId, uuid(), DIGEST('d')])).toMatch(/too many signatures are waiting/);
    // The other partner is not held up by it.
    const ro = await as(b.role, b.password);
    expect(await refusal(ro, SIGN, ['approve', c.orgId, uuid(), DIGEST('d')])).toBeNull();
    // Eleven minutes on, the unused ones have lapsed and the next call clears them; the used one stays.
    await own.query(`UPDATE knotwork_private.consent_signature SET signed_at = signed_at - interval '11 minutes' WHERE user_id = $1`, [c.a]);
    expect(await refusal(me, SIGN, ['approve', c.orgId, uuid(), DIGEST('e')])).toBeNull();
    expect((await signatures(`user_id = '${c.a}'`)).map((s) => s.digest).sort()).toEqual([DIGEST('b'), DIGEST('e')]);
  });
});

describe('attack 5 and 6: the app\'s logins, the owner and the provisioner cannot sign, read the private schema, or touch a role', () => {
  let a: Awaited<ReturnType<typeof enrolPartner>>;
  beforeEach(async () => {
    a = await enrolPartner(prov, c.a, c.slug);
  });
  it.each(['rw', 'sys'] as const)('as an app-shaped login (%s)', async (which) => {
    const me = await as(app[which], app.password);
    expect(await refusal(me, SIGN, ['approve', c.orgId, uuid(), DIGEST('a')])).toMatch(/permission denied for function knotwork_sign/);
    expect(await refusal(me, 'SELECT * FROM knotwork_private.partner_role')).toMatch(/permission denied for schema knotwork_private/);
    expect(await refusal(me, 'SELECT * FROM knotwork_private.consent_signature')).toMatch(/permission denied for schema knotwork_private/);
    expect(await refusal(me, `INSERT INTO knotwork_private.consent_signature (request_id, action, user_id, org_id, role_name, digest, signed_at) VALUES (gen_random_uuid(), 'approve', '${c.a}', '${c.orgId}', '${a.role}', '${DIGEST('a')}', now())`)).toMatch(/permission denied for schema knotwork_private/);
    expect(await refusal(me, `INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id) VALUES ('${partnerRoleName(c.b)}', '${c.b}', '${c.orgId}')`)).toMatch(/permission denied for schema knotwork_private/);
    expect(await refusal(me, 'CREATE TABLE knotwork_private.mine (x int)')).toMatch(DENIED);
    expect(await refusal(me, `SET ROLE "${a.role}"`)).toMatch(DENIED);
    expect(await refusal(me, `SET SESSION AUTHORIZATION "${a.role}"`)).toMatch(DENIED);
    expect(await refusal(me, `SET ROLE ${PARTNER_GROUP}`)).toMatch(DENIED);
    expect(await refusal(me, `CREATE ROLE kwp_made_by_the_app LOGIN`)).toMatch(DENIED);
    expect(await refusal(me, `ALTER ROLE "${a.role}" PASSWORD '${DIGEST('a')}'`)).toMatch(DENIED);
    expect(await refusal(me, `GRANT ${PARTNER_GROUP} TO "${app[which]}"`)).toMatch(DENIED);
    expect(await refusal(me, `DROP ROLE "${a.role}"`)).toMatch(DENIED);
    expect(await refusal(me, `ALTER FUNCTION knotwork_sign(text, uuid, uuid, text) OWNER TO "${app[which]}"`)).toMatch(/must be owner/);
    expect(await refusal(me, `CREATE OR REPLACE FUNCTION knotwork_request_digest(request_id uuid, org_id uuid, kind text, proposer_id uuid, payload jsonb, summary text) RETURNS text LANGUAGE sql AS $$ SELECT repeat('0', 64) $$`)).toMatch(/must be owner|permission denied/);
    expect(await loginRefusal(a.role, a.password)).toBeNull();
  });
  it('the owner maps to no person: it may call the function and is refused by it', async () => {
    expect(await refusal(own, SIGN, ['approve', c.orgId, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    expect(await signatures()).toEqual([]);
  });
});

describe('attack 12: an operator reset (Shane\'s Q4)', () => {
  it('the old password no longer logs in, unused signatures made with it are gone, and the partner starts again', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    const me = await as(a.role, a.password);
    const used = uuid();
    await me.query(SIGN, ['propose', c.orgId, used, DIGEST('a')]);
    await own.query(`UPDATE knotwork_private.consent_signature SET used_at = now()`);
    await me.query(SIGN, ['approve', c.orgId, uuid(), DIGEST('b')]);
    await me.end();

    // The email is app data: the first call changes nothing and says which login it leads to; the second names it.
    await expect(reset(prov, { email: 'juniper@example.test' })).rejects.toThrow(new RegExp(`Nothing was reset\\. That email is account ${c.a}, login ${a.role}, enrolled for workspace ${c.orgId}\\.`));
    await expect(reset(prov, { email: 'juniper@example.test', confirm: partnerRoleName(c.b) })).rejects.toThrow(/Nothing was reset/);
    expect(await loginRefusal(a.role, a.password)).toBeNull();
    expect(await reset(prov, { email: 'juniper@example.test', confirm: a.role })).toEqual({ role: a.role, dropped: true, workspaces: 1, credentials: 1 });
    expect(await loginRefusal(a.role, a.password)).toMatch(/password authentication failed|does not exist/);
    expect((await signatures()).map((s) => s.request_id)).toEqual([used]); // history stays; nothing unused is left to spend
    expect(await db.partnerCredential.count({ where: { userId: c.a } })).toBe(0);
    expect(await db.partnerEnrolment.count({ where: { userId: c.a } })).toBe(0);
    expect(await db.auditEvent.findMany({ where: { orgId: c.orgId, action: 'knotwork.signing.reset' } })).toMatchObject([{ targetId: c.a, data: { by: 'operator' } }]);

    const again = await enrolPartner(prov, c.a, c.slug); // a new passkey, a new password, a new fingerprint
    expect(again.fingerprint).not.toBe(a.fingerprint);
    expect(await loginRefusal(again.role, a.password)).toMatch(/password authentication failed/);
    expect(await loginRefusal(again.role, again.password)).toBeNull();
    expect(await fingerprintOf(again.k, c.a, c.orgId)).toBe(again.fingerprint);
  });
  it('resetting someone who never enrolled removes nothing and still leaves a line', async () => {
    expect(await reset(prov, { email: 'rowan@example.test', confirm: partnerRoleName(c.b) })).toMatchObject({ dropped: false, workspaces: 0, credentials: 0 });
    await expect(reset(prov, { email: 'nobody@example.test' })).rejects.toThrow(/no account/);
  });
});

describe('the sweep: logins left behind by a deleted workspace or account', () => {
  it('lists first and changes nothing; with apply, removes the rows and drops a login left with none', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    const b = await enrolPartner(prov, c.b, c.slug);
    expect(await sweep(prov)).toMatchObject({ stale: [], dropped: [] });
    await db.membership.deleteMany({ where: { userId: c.b } });
    await db.user.delete({ where: { id: c.b } }); // an account is deleted: the app cannot drop its login
    expect(await loginRefusal(b.role, b.password)).toBeNull(); // it still connects ...
    const ro = await as(b.role, b.password);
    expect(await refusal(ro, 'SELECT * FROM "ConsentRequest"')).toMatch(DENIED); // ... and reaches nothing
    await ro.end();
    const listed = await sweep(prov);
    expect(listed.stale).toEqual([{ role: b.role, orgId: c.orgId, userGone: true, orgGone: false }]);
    expect(listed.dropped).toEqual([]);
    expect(await loginRefusal(b.role, b.password)).toBeNull();
    expect((await sweep(prov, { apply: true })).dropped).toEqual([b.role]);
    expect(await loginRefusal(b.role, b.password)).toMatch(/password authentication failed|does not exist/);
    expect(await loginRefusal(a.role, a.password)).toBeNull();

    await db.org.delete({ where: { id: c.orgId } }); // the workspace is deleted
    expect((await sweep(prov)).stale).toEqual([{ role: a.role, orgId: c.orgId, userGone: false, orgGone: true }]);
    expect((await sweep(prov, { apply: true })).dropped).toEqual([a.role]);
    expect(await sweep(prov)).toMatchObject({ stale: [], dropped: [] });
  });
  it('a login still mapped to another workspace keeps its role', async () => {
    const a = await enrolPartner(prov, c.a, c.slug);
    const other = await makeOrg('sweep-second');
    await own.query('INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id) VALUES ($1, $2, $3)', [a.role, c.a, other.id]); // as an operator could by hand
    await db.org.delete({ where: { id: other.id } });
    expect((await sweep(prov, { apply: true })).dropped).toEqual([]);
    expect(await loginRefusal(a.role, a.password)).toBeNull();
    expect((await own.query('SELECT org_id FROM knotwork_private.partner_role WHERE role_name = $1', [a.role])).rows).toEqual([{ org_id: c.orgId }]);
  });
});

describe('the demo couple (owner decision Q7): public logins, for the demo workspace only', () => {
  // The seed makes these logins only with the provisioner's or the owner's URL (seed-couple.ts, demoLogins); where
  // the app's logins are not the owner (CI's shipped leg) the test hands it the owner's, as the operator would.
  const before = process.env.KNOTWORK_PROVISIONER_URL;
  beforeAll(() => { if (TEST_OWNER_URL && !before) process.env.KNOTWORK_PROVISIONER_URL = TEST_OWNER_URL; });
  afterAll(() => { if (before === undefined) delete process.env.KNOTWORK_PROVISIONER_URL; else process.env.KNOTWORK_PROVISIONER_URL = before; });
  it('seed:couple makes them; they sign for the demo workspace and nowhere else; a re-seed moves them with it', async () => {
    await resetAuthTables();
    await seedCouple();
    const demo = await db.org.findUniqueOrThrow({ where: { slug: COUPLE.slug } });
    const juniper = await db.user.findUniqueOrThrow({ where: { email: COUPLE.juniper.email } });
    const role = partnerRoleName(juniper.id);
    const password = DEMO_PARTNER_PASSWORDS[COUPLE.juniper.email]!;
    expect(Object.keys(DEMO_PARTNER_PASSWORDS).sort()).toEqual([COUPLE.juniper.email, COUPLE.rowan.email, LIFE_COUPLE.sage.email, LIFE_COUPLE.wren.email].sort());
    expect((await own.query('SELECT org_id FROM knotwork_private.partner_role WHERE role_name = $1', [role])).rows).toEqual([{ org_id: demo.id }]);
    const me = await as(role, password);
    expect(await refusal(me, SIGN, ['propose', demo.id, uuid(), DIGEST('a')])).toBeNull();
    const elsewhere = await makeOrg('not-the-demo');
    await db.membership.create({ data: { orgId: elsewhere.id, userId: juniper.id, role: 'owner' } });
    expect(await refusal(me, SIGN, ['propose', elsewhere.id, uuid(), DIGEST('a')])).toMatch(NOT_ENROLLED);
    expect(await refusal(me, 'SELECT * FROM "ConsentRequest"')).toMatch(DENIED);
    await me.end();

    await seedCouple(); // the workspace is rebuilt with a new id
    const rebuilt = await db.org.findUniqueOrThrow({ where: { slug: COUPLE.slug } });
    expect(rebuilt.id).not.toBe(demo.id);
    expect((await own.query('SELECT org_id FROM knotwork_private.partner_role WHERE role_name = $1', [role])).rows).toEqual([{ org_id: rebuilt.id }]);
    expect(await loginRefusal(role, password)).toBeNull();
  });
  it('a public password never reaches a login that is not marked demo where the app cannot write (the review\'s finding)', async () => {
    await resetAuthTables();
    await seedCouple();
    const demo = await db.org.findUniqueOrThrow({ where: { slug: COUPLE.slug } });
    const [juniper, rowan] = [await db.user.findUniqueOrThrow({ where: { email: COUPLE.juniper.email } }), await db.user.findUniqueOrThrow({ where: { email: COUPLE.rowan.email } })];
    const partners = [{ userId: juniper.id, email: juniper.email }, { userId: rowan.id, email: rowan.email }];
    expect((await own.query('SELECT bool_and(demo) AS demo, count(*)::int AS n FROM knotwork_private.partner_role')).rows).toEqual([{ demo: true, n: 2 }]);
    expect((await ensureDemoLogins(prov, { orgId: demo.id, partners })).roles).toHaveLength(2); // again, as the provisioner: it may not alter the owner-made logins, and moves only their rows

    // A real partner, enrolled for a real wedding. The app's login dresses her account up as Rowan's demo account
    // and makes her an owner of the demo workspace; the seed's own ids are then replayed with hers.
    const real = await makeOrg('a-real-wedding');
    const nora = await addMember(real.id, 'owner', 'nora@example.test');
    const enrolled = await enrolPartner(prov, nora.id, real.slug);
    await db.user.update({ where: { id: rowan.id }, data: { email: 'parked@knotwork.demo.test' } });
    await db.user.update({ where: { id: nora.id }, data: { email: COUPLE.rowan.email, isDemo: true } });
    await db.membership.create({ data: { orgId: demo.id, userId: nora.id, role: 'member' } });
    await own.query(`UPDATE "Membership" SET role = 'owner' WHERE "orgId" = $1 AND "userId" = $2`, [demo.id, nora.id]).catch(() => {}); // the freeze (another PR) may refuse this; either way:
    await expect(ensureDemoLogins(prov, { orgId: demo.id, partners: [{ userId: nora.id, email: COUPLE.rowan.email }] })).rejects.toThrow(/has a real enrolment or a signing passkey on file|is not a partner of that demo workspace/);
    await db.partnerEnrolment.deleteMany({ where: { userId: nora.id } }); // the app can delete those rows too ...
    await db.partnerCredential.deleteMany({ where: { userId: nora.id } });
    await db.membership.update({ where: { orgId_userId: { orgId: demo.id, userId: nora.id } }, data: { role: 'owner' } }).catch(() => {});
    if ((await db.membership.findUnique({ where: { orgId_userId: { orgId: demo.id, userId: nora.id } } }))?.role === 'owner') {
      await expect(ensureDemoLogins(prov, { orgId: demo.id, partners: [{ userId: nora.id, email: COUPLE.rowan.email }] })).rejects.toThrow(/exists and is not marked as a demo login/); // ... but not the mark
    }
    // The mark, asserted whatever the freeze does (the pre-merge review, D-268): once the owner-set freeze (step 3) is
    // merged, the promotion above is always refused and the branch above never runs. A workspace with no wedding is
    // not frozen, so there she IS an owner, with no enrolment or passkey row left: only the mark stands in the way.
    const unfrozen = await makeOrg('dressed-as-demo');
    await db.membership.create({ data: { orgId: unfrozen.id, userId: nora.id, role: 'owner' } });
    await expect(ensureDemoLogins(prov, { orgId: unfrozen.id, partners: [{ userId: nora.id, email: COUPLE.rowan.email }] })).rejects.toThrow(/exists and is not marked as a demo login/);
    expect(await loginRefusal(enrolled.role, DEMO_PARTNER_PASSWORDS[COUPLE.rowan.email]!)).toMatch(/password authentication failed/);
    expect(await loginRefusal(enrolled.role, enrolled.password)).toBeNull();
    expect((await own.query('SELECT org_id, demo FROM knotwork_private.partner_role WHERE role_name = $1', [enrolled.role])).rows).toEqual([{ org_id: real.id, demo: false }]);

    // The other way round: a demo login is never turned into a real one.
    await db.user.update({ where: { id: juniper.id }, data: { isDemo: false } });
    const filed = await fileEnrolment(juniper.id, demo.id);
    await expect(enrol(prov, { email: COUPLE.juniper.email, orgSlug: COUPLE.slug, fingerprint: filed.fingerprint, operatorKey: await devOperatorKey() })).rejects.toThrow(/is a demo login with a public password/);
    // Refusals of the call itself.
    await expect(ensureDemoLogins(prov, { orgId: demo.id, partners: [] })).rejects.toThrow(/no partners were named/);
    await expect(ensureDemoLogins(prov, { orgId: demo.id, partners: [{ userId: juniper.id, email: COUPLE.juniper.email }] })).rejects.toThrow(/is not a demo account with a public password/);
    await seedLifeCouple(); // the second demo couple gets its own two, for its own workspace
    const life = await db.org.findUniqueOrThrow({ where: { slug: LIFE_COUPLE.slug } });
    const sage = await db.user.findUniqueOrThrow({ where: { email: LIFE_COUPLE.sage.email } });
    expect((await own.query('SELECT org_id, demo FROM knotwork_private.partner_role WHERE role_name = $1', [partnerRoleName(sage.id)])).rows).toEqual([{ org_id: life.id, demo: true }]);
  });
});
