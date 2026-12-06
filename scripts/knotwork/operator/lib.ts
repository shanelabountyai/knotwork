// The operator's side of a partner's database login (plan PR #10, section 3; Shane's answers 1 and 4; D-226 onward).
// These functions are the ONLY code that creates, alters or drops a partner login. They are run by hand, from the
// operator's machine, over a connection the operator supplies: `knotwork_provisioner` (LOGIN CREATEROLE), or the
// owner where a host will not give a SQL-made role CREATEROLE (spike N1's fallback). Neither credential is ever in the
// running app or in CI's app environment, and nothing under src/ imports this file (tests/knotwork/structure.test.ts).
//
// Each takes an open `pg` client, so the tests drive the same code as a real non-superuser provisioner. Nothing here
// prints or returns a password. No Neon console or API call is ever made: roles made there join neon_superuser.
import pg from 'pg';
import { assertLocalOrAllowed } from '@/core/db/local-guard';
import { fingerprintOf, isPassword, openSealed, passwordOf } from '@/lib/knotwork/signing/crypto';
import { DEMO_PARTNER_PASSWORDS, partnerRoleName } from '@/lib/knotwork/signing/roles';

export const PARTNER_GROUP = 'knotwork_partner';
export const PROVISIONER = 'knotwork_provisioner';
/** Neon allows 500 roles a branch. Shane's answer 4: warn from 400, refuse at 490, and decide then. */
export const WARN_AT = 400;
export const REFUSE_AT = 490;
export type Limits = { warnAt: number; refuseAt: number };
const LIMITS: Limits = { warnAt: WARN_AT, refuseAt: REFUSE_AT };

/** What the operator did wrong or what the database will not allow, in a sentence safe to print. */
export class OperatorRefusal extends Error {}

/** INV-18 applies here too: a cloud database only with ALLOW_CLOUD_DB=1, set deliberately for that one command. */
export async function connect(url: string): Promise<pg.Client> {
  assertLocalOrAllowed(url);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

async function inTx<T>(c: pg.Client, fn: () => Promise<T>): Promise<T> {
  await c.query('BEGIN');
  try {
    const out = await fn();
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  }
}
const one = async <T extends pg.QueryResultRow>(c: pg.Client, sql: string, params: unknown[] = []) => (await c.query<T>(sql, params)).rows[0];
const roleExists = async (c: pg.Client, name: string) => !!(await one(c, 'SELECT 1 FROM pg_roles WHERE rolname = $1', [name]));
/** Role names are built here, never taken from input; this is the last check before one is put in a statement. */
const partnerRole = (userId: string) => {
  const name = partnerRoleName(userId);
  if (!/^kwp_[0-9a-f]{32}$/.test(name)) throw new Error('not a partner role name');
  return name;
};
const scopeTo = (c: pg.Client, orgId: string) => c.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
const audit = (c: pg.Client, orgId: string | null, action: string, userId: string, label: string, data: Record<string, unknown> = {}) =>
  c.query(`INSERT INTO "AuditEvent" ("orgId", "actorUserId", "action", "targetType", "targetId", "data") VALUES ($1, NULL, $2, 'user', $3, $4)`, [orgId, action, userId, JSON.stringify({ label, by: 'operator', ...data })]);

/** Every role on the server that is not one of Postgres's own (`pg_…`). How Neon counts toward its 500 is not verified. */
export const countRoles = async (c: pg.Client) => (await one<{ n: number }>(c, `SELECT count(*)::int AS n FROM pg_roles WHERE rolname !~ '^pg_'`))!.n;

/** Refuses at the cap with a plain message; returns a warning from the warning line up. */
export async function checkCap(c: pg.Client, limits: Limits = LIMITS): Promise<{ roles: number; warning: string | null }> {
  const roles = await countRoles(c);
  if (roles >= limits.refuseAt) {
    throw new OperatorRefusal(`Not enrolled: this database has ${roles} roles and enrolment stops at ${limits.refuseAt} (the host allows 500 a branch). Nobody already enrolled is affected. Getting past the cap is a decision for Shane (PR #10, section 8, question 4).`);
  }
  return { roles, warning: roles >= limits.warnAt ? `Warning: ${roles} roles; enrolment will be refused at ${limits.refuseAt}.` : null };
}

const PARTNER_ATTRS = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2';
async function createPartnerRole(c: pg.Client, role: string, password: string) {
  if (!isPassword(password)) throw new Error('a partner password is 64 lowercase hex characters');
  // The host takes passwords in plain text only (Neon: "Hashed passwords are not supported"), so it is in this one
  // statement. `IN ROLE` needs the admin option on the group since Postgres 16; roles.ts grants it to the provisioner.
  await c.query(`CREATE ROLE "${role}" ${PARTNER_ATTRS} PASSWORD '${password}' IN ROLE ${PARTNER_GROUP}`);
  // A default its holder can override: it limits accidents, not abuse. A setting on the group would not reach its members.
  await c.query(`ALTER ROLE "${role}" SET statement_timeout = '5s'`);
}

// ---------------------------------------------------------------------------------------------------------------------
// roles: run once per database, as the OWNER.

/**
 * Makes `knotwork_provisioner` (only if absent: re-creating it would lose its admin rights over every partner login)
 * and gives it exactly what the enrol, reset and sweep functions below use. `password` is the provisioner's; the
 * operator chooses it and keeps it in their password manager. With `rotate`, an existing provisioner's password is
 * changed by ALTER ROLE.
 */
export async function ensureProvisioner(owner: pg.Client, password: string, opts: { rotate?: boolean } = {}): Promise<{ created: boolean; rotated: boolean }> {
  if (!/^[A-Za-z0-9_.+=-]{32,128}$/.test(password)) throw new OperatorRefusal('The provisioner password must be 32 to 128 characters from A-Z a-z 0-9 _ . + = -');
  if (!(await roleExists(owner, PARTNER_GROUP))) throw new OperatorRefusal(`The role ${PARTNER_GROUP} does not exist: run the migrations first.`);
  const existed = await roleExists(owner, PROVISIONER);
  if (!existed) await owner.query(`CREATE ROLE ${PROVISIONER} LOGIN CREATEROLE NOSUPERUSER NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  else if (opts.rotate) await owner.query(`ALTER ROLE ${PROVISIONER} PASSWORD '${password}'`);
  await owner.query(`
    GRANT ${PARTNER_GROUP} TO ${PROVISIONER} WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
    GRANT USAGE ON SCHEMA knotwork_private TO ${PROVISIONER};
    GRANT SELECT, INSERT, UPDATE, DELETE ON knotwork_private.partner_role TO ${PROVISIONER};
    GRANT SELECT, DELETE ON knotwork_private.consent_signature TO ${PROVISIONER};
    GRANT USAGE ON SCHEMA public TO ${PROVISIONER};
    GRANT SELECT ("id", "email", "isDemo") ON "User" TO ${PROVISIONER};
    GRANT SELECT ("id", "slug", "name") ON "Org" TO ${PROVISIONER};
    GRANT SELECT ("orgId", "userId", "role") ON "Membership" TO ${PROVISIONER};
    GRANT SELECT, UPDATE, DELETE ON "PartnerEnrolment" TO ${PROVISIONER};
    GRANT SELECT, DELETE ON "PartnerCredential" TO ${PROVISIONER};
    GRANT INSERT ON "AuditEvent" TO ${PROVISIONER};
    GRANT USAGE ON SEQUENCE "AuditEvent_id_seq" TO ${PROVISIONER};
  `);
  return { created: !existed, rotated: existed && !!opts.rotate };
}

// ---------------------------------------------------------------------------------------------------------------------
// enrol: once per partner, after the out-of-band fingerprint check.

export type EnrolInput = {
  email: string;
  orgSlug: string;
  /** The operator's private key, opened from a file on the operator's machine. */
  operatorKey: CryptoKey;
  /** The 16 characters the PARTNER read out, out of band. Spaces and case do not matter. */
  fingerprint: string;
  limits?: Limits;
};
export type Enrolled = { role: string; userId: string; orgId: string; orgName: string; warning: string | null };

/**
 * WHO and WHICH WORKSPACE come from rows the app's login can write ("User".email, "Org".slug, "Membership"), so
 * neither is trusted on its own (found by this change's review). The fingerprint is what binds them: the partner's
 * page computes it over their own user id, the id of the workspace the page is on, and the password; this script
 * computes it over the ids IT resolved. If an email or a workspace address was re-pointed in the database, the two
 * differ and nothing is created. One login per person, enrolled for one workspace: a further workspace for the same
 * person is not built yet (it needs a fingerprint of its own).
 */
export async function enrol(c: pg.Client, input: EnrolInput): Promise<Enrolled> {
  return inTx(c, async () => {
    const user = await one<{ id: string; isDemo: boolean }>(c, 'SELECT "id", "isDemo" FROM "User" WHERE "email" = $1', [input.email.trim().toLowerCase()]);
    if (!user) throw new OperatorRefusal('Not enrolled: no account has that email address.');
    if (user.isDemo) throw new OperatorRefusal('Not enrolled: that is a demo account. Demo logins are public and are made by the demo seed.');
    const org = await one<{ id: string; name: string }>(c, 'SELECT "id", "name" FROM "Org" WHERE "slug" = $1', [input.orgSlug]);
    if (!org) throw new OperatorRefusal('Not enrolled: no workspace has that address.');
    await scopeTo(c, org.id);
    const member = await one<{ role: string }>(c, 'SELECT "role" FROM "Membership" WHERE "orgId" = $1 AND "userId" = $2', [org.id, user.id]);
    if (member?.role !== 'owner') throw new OperatorRefusal('Not enrolled: that person is not a partner (owner) of that workspace.');

    const role = partnerRole(user.id);
    if (await one(c, 'SELECT 1 FROM knotwork_private.partner_role WHERE role_name = $1 AND demo', [role])) throw new OperatorRefusal('Not enrolled: that login is a demo login with a public password. It is never turned into a real one.');
    if (await one(c, 'SELECT 1 FROM knotwork_private.partner_role WHERE role_name = $1 AND org_id = $2', [role, org.id])) throw new OperatorRefusal('Not enrolled: that person is already enrolled for that workspace.');
    if (await roleExists(c, role)) throw new OperatorRefusal('Not enrolled: that person already has a login. Enrolling one person for a further workspace is not built yet; to replace a lost passkey, run reset first.');
    const enrolment = await one<{ sealedKey: string; state: string }>(c, 'SELECT "sealedKey", "state" FROM "PartnerEnrolment" WHERE "userId" = $1 FOR UPDATE', [user.id]);
    if (enrolment?.state !== 'pending' || !enrolment.sealedKey) throw new OperatorRefusal('Not enrolled: that person has not asked to be enrolled (or was reset). They start on the "Signing" page.');
    const k = await openSealed(input.operatorKey, enrolment.sealedKey, user.id);
    if (!k) throw new OperatorRefusal('Not enrolled: the sealed password does not open with this operator key for this person. It was sealed to another key, filed under another name, or altered.');
    // The fingerprint is never stored anywhere, so someone who filed or replaced an enrolment in this person's name cannot match what the person reads out.
    if ((await fingerprintOf(k, user.id, org.id)) !== input.fingerprint.replace(/\s+/g, '').toLowerCase()) {
      throw new OperatorRefusal('Not enrolled: the fingerprint does not match this person, this workspace and what was sealed. Do not enrol. Ask the partner to start again on their own device, on the page of the wedding they mean, and read you the new one.');
    }
    const { warning } = await checkCap(c, input.limits);
    await createPartnerRole(c, role, passwordOf(k));
    await c.query(`UPDATE "PartnerEnrolment" SET "state" = 'approved', "sealedKey" = '', "decidedAt" = CURRENT_TIMESTAMP WHERE "userId" = $1`, [user.id]);
    await c.query(`INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id, state, demo) VALUES ($1, $2, $3, 'active', false)`, [role, user.id, org.id]);
    await audit(c, org.id, 'knotwork.signing.enrolled', user.id, 'A partner\'s signing login was enrolled', { role });
    return { role, userId: user.id, orgId: org.id, orgName: org.name, warning };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// reset: a lost passkey (Shane's Q4: operator only). The partner then enrols again from the start.

export type ResetResult = { role: string; dropped: boolean; workspaces: number; credentials: number };

/**
 * The email is resolved from a row the app's login can write, so the operator confirms the LOGIN it resolved to
 * (found by this change's review): the first call, with no `confirm`, changes nothing and says which login and
 * which workspaces the email leads to; the second names that login.
 */
export async function reset(c: pg.Client, input: { email: string; confirm?: string }): Promise<ResetResult> {
  return inTx(c, async () => {
    const user = await one<{ id: string }>(c, 'SELECT "id" FROM "User" WHERE "email" = $1', [input.email.trim().toLowerCase()]);
    if (!user) throw new OperatorRefusal('Not reset: no account has that email address.');
    const role = partnerRole(user.id);
    if (input.confirm !== role) {
      const mapped = (await c.query<{ org_id: string; demo: boolean }>('SELECT org_id::text, demo FROM knotwork_private.partner_role WHERE role_name = $1 ORDER BY 1', [role])).rows;
      throw new OperatorRefusal(`Nothing was reset. That email is account ${user.id}, login ${role}, enrolled for ${mapped.length ? mapped.map((m) => `workspace ${m.org_id}${m.demo ? ' (demo)' : ''}`).join(', ') : 'no workspace'}. If that is the person you mean, run it again with --confirm ${role}`);
    }
    const orgs = (await c.query<{ org_id: string }>('DELETE FROM knotwork_private.partner_role WHERE role_name = $1 RETURNING org_id', [role])).rows.map((r) => r.org_id);
    // Signatures made with the old password and not yet used no longer count: they are gone.
    await c.query('DELETE FROM knotwork_private.consent_signature WHERE user_id = $1 AND used_at IS NULL', [user.id]);
    const credentials = (await c.query('DELETE FROM "PartnerCredential" WHERE "userId" = $1', [user.id])).rowCount ?? 0;
    await c.query('DELETE FROM "PartnerEnrolment" WHERE "userId" = $1', [user.id]);
    const dropped = await roleExists(c, role);
    if (dropped) await c.query(`DROP ROLE "${role}"`); // takes effect at once: the old password no longer logs in
    for (const orgId of orgs) {
      await scopeTo(c, orgId);
      await audit(c, orgId, 'knotwork.signing.reset', user.id, 'A partner\'s signing login was reset', { role });
    }
    if (!orgs.length) await audit(c, null, 'knotwork.signing.reset', user.id, 'A partner\'s signing login was reset', { role });
    return { role, dropped, workspaces: orgs.length, credentials };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// sweep: logins left behind by a deleted workspace or account. The app cannot drop a role and must not be able to.

export type Sweep = {
  /** Mapping rows whose workspace or account is gone. */
  stale: { role: string; orgId: string; userGone: boolean; orgGone: boolean }[];
  /** Roles dropped (with `apply`): those left with no mapping row at all. */
  dropped: string[];
  /** Partner logins on this server with no mapping row in THIS database. Listed, never dropped: a role belongs to the whole server, and another database on it may be the one that uses it. */
  unmapped: string[];
};

export async function sweep(c: pg.Client, opts: { apply?: boolean } = {}): Promise<Sweep> {
  return inTx(c, async () => {
    const stale = (
      await c.query<{ role: string; orgId: string; userGone: boolean; orgGone: boolean }>(`
        SELECT r.role_name::text AS role, r.org_id::text AS "orgId", u."id" IS NULL AS "userGone", o."id" IS NULL AS "orgGone"
        FROM knotwork_private.partner_role r LEFT JOIN "User" u ON u."id" = r.user_id LEFT JOIN "Org" o ON o."id" = r.org_id
        WHERE u."id" IS NULL OR o."id" IS NULL ORDER BY 1, 2`)
    ).rows;
    const dropped: string[] = [];
    if (opts.apply) {
      for (const s of stale) await c.query('DELETE FROM knotwork_private.partner_role WHERE role_name = $1 AND org_id = $2', [s.role, s.orgId]);
      for (const role of [...new Set(stale.map((s) => s.role))]) {
        if (!/^kwp_[0-9a-f]{32}$/.test(role)) continue;
        if (await one(c, 'SELECT 1 FROM knotwork_private.partner_role WHERE role_name = $1', [role])) continue; // still a partner somewhere else
        await c.query('DELETE FROM knotwork_private.consent_signature WHERE role_name = $1 AND used_at IS NULL', [role]);
        if (await roleExists(c, role)) await c.query(`DROP ROLE "${role}"`);
        dropped.push(role);
      }
    }
    const unmapped = (
      await c.query<{ role: string }>(`
        SELECT m.rolname::text AS role FROM pg_roles m
        JOIN pg_auth_members am ON am.member = m.oid JOIN pg_roles g ON g.oid = am.roleid AND g.rolname = $1
        WHERE m.rolname LIKE 'kwp\\_%' AND NOT EXISTS (SELECT 1 FROM knotwork_private.partner_role r WHERE r.role_name = m.rolname) ORDER BY 1`, [PARTNER_GROUP])
    ).rows.map((r) => r.role);
    return { stale, dropped, unmapped };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// The demo couples (owner decision Q7): logins whose passwords are public, each good for its own demo workspace only.

/**
 * Makes the logins of a demo workspace's partners and points their mapping rows at it, and at no other. Called by
 * the demo seed with the ids of the workspace and accounts IT JUST CREATED: nothing here looks a workspace up by its
 * address or a person up by their email, both of which the app's login can re-point (found by this change's
 * review). And what makes a login a demo login is the `demo` mark in knotwork_private, which the app cannot write:
 *   - a login that exists and is not marked demo (a real partner's, or one of unknown origin) is never given the
 *     public password and never re-pointed: the whole call is refused;
 *   - an account with a real enrolment or a signing passkey on file is refused.
 * A public password must never reach a real person's login.
 */
export async function ensureDemoLogins(c: pg.Client, demo: { orgId: string; partners: { userId: string; email: string }[] }, limits: Limits = LIMITS): Promise<{ roles: string[]; warning: string | null }> {
  return inTx(c, async () => {
    await scopeTo(c, demo.orgId);
    if (!demo.partners.length) throw new OperatorRefusal('No demo logins: no partners were named.');
    const roles: string[] = [];
    let warning: string | null = null;
    for (const p of demo.partners) {
      const password = DEMO_PARTNER_PASSWORDS[p.email];
      const user = await one<{ isDemo: boolean; email: string }>(c, 'SELECT "isDemo", "email" FROM "User" WHERE "id" = $1', [p.userId]);
      if (!password || !user?.isDemo || user.email !== p.email) throw new OperatorRefusal(`No demo logins: ${p.email} is not a demo account with a public password.`);
      const member = await one<{ role: string }>(c, 'SELECT "role" FROM "Membership" WHERE "orgId" = $1 AND "userId" = $2', [demo.orgId, p.userId]);
      if (member?.role !== 'owner') throw new OperatorRefusal(`No demo logins: ${p.email} is not a partner of that demo workspace.`);
      if (await one(c, 'SELECT 1 FROM "PartnerEnrolment" WHERE "userId" = $1 UNION ALL SELECT 1 FROM "PartnerCredential" WHERE "userId" = $1', [p.userId])) throw new OperatorRefusal(`No demo logins: ${p.email} has a real enrolment or a signing passkey on file.`);
      const role = partnerRole(p.userId);
      const marks = (await c.query<{ demo: boolean }>('SELECT demo FROM knotwork_private.partner_role WHERE role_name = $1', [role])).rows;
      if (await roleExists(c, role)) {
        if (!marks.length || marks.some((m) => !m.demo)) throw new OperatorRefusal(`No demo logins: the login ${role} exists and is not marked as a demo login. A public password is never given to it.`);
        // Set the public password again where this connection may (it administers only the logins it created; a
        // laptop's seed runs as the owner). Where it may not, the login is left as it is and only its row moves.
        await c.query('SAVEPOINT demo_login');
        try {
          await c.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
        } catch (e) {
          if ((e as { code?: string }).code !== '42501') throw e;
          await c.query('ROLLBACK TO SAVEPOINT demo_login');
        }
      } else {
        if (marks.some((m) => !m.demo)) throw new OperatorRefusal(`No demo logins: ${role} is recorded as a real partner's login.`);
        ({ warning } = await checkCap(c, limits));
        await createPartnerRole(c, role, password);
      }
      // A demo workspace is rebuilt with a new id by every seed: the login follows it and keeps no older workspace.
      await c.query('DELETE FROM knotwork_private.partner_role WHERE role_name = $1 AND demo', [role]);
      await c.query(`INSERT INTO knotwork_private.partner_role (role_name, user_id, org_id, state, demo) VALUES ($1, $2, $3, 'active', true)`, [role, p.userId, demo.orgId]);
      roles.push(role);
    }
    return { roles, warning };
  });
}
