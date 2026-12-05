import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db as app } from '@/core/db';
import { dbSystem } from '@/core/db/system';
import { env } from '@/core/env';
import { appRoleProblems, DEFAULT_ROLES, ensureAppRoles, RoleRefusal, runtimeRoleProblems } from '../../scripts/knotwork/operator/app-roles-lib';
import { dbOwner, TEST_OWNER_URL } from '../helpers/owner';
import { ROOT } from './fixtures';

// Plan PR #10, section 6 (owner decision Q2, second half): the owner URL is not in the running app. The app's system
// login is `app_sys`: BYPASSRLS, and it owns nothing, so a guard binds it exactly as it binds `app_rw`.
//   - The operator's script that makes the two logins (scripts/knotwork/operator/app-roles-lib.ts), run here as the owner.
//   - The invariant: a login the app runs as is no superuser, cannot create roles, owns nothing, is a member of nothing.
//     It is judged for real on CI's `shipped` leg (RLS enforce, TEST_OWNER_URL set, KNOTWORK_REQUIRE_SHIPPED=1), where
//     it may not skip. On the other legs the system login IS the owner (the template's default), and the test says so.
//   - Scans: nothing the app ships reads the owner's URL.
const shipped = env.RLS_MODE === 'enforce' && !!TEST_OWNER_URL;
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (text: string) => text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
const ownerUrl = (TEST_OWNER_URL || process.env.DATABASE_URL_SYSTEM || process.env.DATABASE_URL)!;
const who = async (c: { $queryRaw: typeof app.$queryRaw }) => (await c.$queryRaw<{ u: string }[]>`SELECT current_user::text AS u`)[0]!.u;
const refusal = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));

describe('the shape that ships: neither of the app\'s logins is the owner', () => {
  it('this leg is the shipped shape when CI says it must be', () => {
    if (process.env.KNOTWORK_REQUIRE_SHIPPED === '1') expect(shipped, 'the shipped leg needs RLS_MODE=enforce and TEST_OWNER_URL').toBe(true);
    if (shipped) expect(process.env.DIRECT_URL || '', 'the migration URL is not in the app\'s environment').toBe('');
  });

  it.runIf(shipped)('the invariant: no superuser, no CREATEROLE, owns nothing, member of nothing; the app login cannot bypass RLS and the system login can', async () => {
    const [rw, sys, owner] = [await who(app), await who(dbSystem), await who(dbOwner)];
    expect(new Set([rw, sys, owner]).size, 'three different logins').toBe(3);
    expect(await runtimeRoleProblems({ query: ((q: string, p: unknown[]) => dbOwner.$queryRawUnsafe(q, ...p).then((rows) => ({ rows }))) as never }, [rw, sys])).toEqual([]);
    const attrs = await dbOwner.$queryRawUnsafe<{ rolname: string; rolbypassrls: boolean }[]>(`SELECT rolname::text, rolbypassrls FROM pg_roles WHERE rolname IN ('${rw}', '${sys}') ORDER BY 1`);
    expect(attrs).toEqual([{ rolname: rw, rolbypassrls: false }, { rolname: sys, rolbypassrls: true }].sort((a, b) => a.rolname.localeCompare(b.rolname)));
  });

  it.runIf(shipped)('so the system login is bound like the app login: it cannot switch off a trigger, change a guard, empty a table, touch a role or the migration history', async () => {
    for (const c of [app, dbSystem]) {
      const me = await who(c);
      expect(await refusal(c.$executeRawUnsafe('ALTER TABLE "ConsentRequest" DISABLE TRIGGER "ConsentRequest_guard"')), me).toMatch(/must be owner of table/);
      expect(await refusal(c.$executeRawUnsafe('ALTER TABLE "Wedding" DISABLE TRIGGER ALL')), me).toMatch(/must be owner of table/);
      expect(await refusal(c.$executeRawUnsafe('ALTER TABLE "ConsentRequest" DISABLE ROW LEVEL SECURITY')), me).toMatch(/must be owner of table/);
      expect(await refusal(c.$executeRawUnsafe('DROP TRIGGER "ConsentRequest_guard" ON "ConsentRequest"')), me).toMatch(/must be owner of/);
      expect(await refusal(c.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION knotwork_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`)), me).toMatch(/must be owner of function|permission denied/);
      expect(await refusal(c.$executeRawUnsafe('ALTER FUNCTION knotwork_request_guard() RESET search_path')), me).toMatch(/must be owner of function/);
      expect(await refusal(c.$executeRawUnsafe('TRUNCATE "AuditEvent"')), me).toMatch(/permission denied for table/);
      expect(await refusal(c.$executeRawUnsafe('TRUNCATE "ConsentRequest" CASCADE')), me).toMatch(/permission denied for table/);
      expect(await refusal(c.$executeRawUnsafe(`SET session_replication_role = 'replica'`)), me).toMatch(/permission denied to set parameter/);
      expect(await refusal(c.$executeRawUnsafe('CREATE ROLE kw_runtime_probe_role')), me).toMatch(/permission denied to create role/);
      expect(await refusal(c.$executeRawUnsafe(`ALTER ROLE "${me}" BYPASSRLS`)), me).toMatch(/permission denied/);
      expect(await refusal(c.$executeRawUnsafe('CREATE TABLE public.kw_runtime_probe (x int)')), me).toMatch(/permission denied for schema public/);
      expect(await refusal(c.$executeRawUnsafe(`DELETE FROM "_prisma_migrations"`)), me).toMatch(/permission denied for table/);
      expect(await refusal(c.$executeRawUnsafe(`UPDATE "_prisma_migrations" SET checksum = 'x'`)), me).toMatch(/permission denied for table/);
    }
    // What the system login is for still works: it crosses workspaces, and reads the migration history for the export's manifest.
    expect(await refusal(dbSystem.$queryRawUnsafe('SELECT count(*) FROM "Membership"'))).toBeNull();
    expect(await refusal(dbSystem.$queryRawUnsafe('SELECT count(*) FROM "_prisma_migrations"'))).toBeNull();
  });

  it.runIf(!shipped)('on this leg the system login is the owner (the template\'s default): the invariant is judged on CI\'s shipped leg', async () => {
    const problems = await runtimeRoleProblems({ query: ((q: string, p: unknown[]) => dbOwner.$queryRawUnsafe(q, ...p).then((rows) => ({ rows }))) as never }, [await who(dbSystem)]);
    expect(problems.length, 'an owner or superuser is exactly what the invariant refuses').toBeGreaterThan(0);
  });
});

describe('the operator\'s script that makes the two logins', () => {
  let owner: pg.Client;
  let roles: { rw: string; sys: string };
  const pw = { rw: 'kw-runtime-test-rw-password-0123456789ab', sys: 'kw-runtime-test-sys-password-0123456789a' };
  const login = async (user: string, password: string) => {
    const u = new URL(ownerUrl);
    u.username = user;
    u.password = password;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    return c;
  };
  const drop = async () => {
    for (const r of Object.values(roles)) {
      if ((await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [r])).rowCount) await owner.query(`DROP OWNED BY "${r}"; DROP ROLE "${r}"`);
    }
  };
  beforeAll(async () => {
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const d = (await owner.query('SELECT current_database() AS d')).rows[0].d.replace(/[^a-z0-9_]/gi, '_').toLowerCase().slice(0, 40);
    roles = { rw: `kwrt_${d}_rw`, sys: `kwrt_${d}_sys` }; // per database: roles are shared by a whole server
    await drop();
  });
  afterAll(async () => {
    await drop();
    await owner.end();
  });

  it('makes app_rw and app_sys by default; here under test names: created once, grants re-applied, passwords changed only when asked', async () => {
    expect(DEFAULT_ROLES).toEqual({ rw: 'app_rw', sys: 'app_sys' });
    expect(await ensureAppRoles(owner, pw, { roles })).toEqual({ created: [roles.rw, roles.sys], rotated: [] });
    expect(await ensureAppRoles(owner, { rw: `${pw.rw}x`, sys: `${pw.sys}x` }, { roles })).toEqual({ created: [], rotated: [] });
    await (await login(roles.rw, pw.rw)).end(); // the first password still works
    expect(await ensureAppRoles(owner, { rw: `${pw.rw}y`, sys: `${pw.sys}y` }, { roles, rotate: true })).toEqual({ created: [], rotated: [roles.rw, roles.sys] });
    await expect(login(roles.rw, pw.rw)).rejects.toThrow(/password authentication failed/);
    await ensureAppRoles(owner, pw, { roles, rotate: true });
    expect(await runtimeRoleProblems(owner, [roles.rw, roles.sys])).toEqual([]);
  });

  it('app_sys crosses row-level security and app_rw does not; both are bound by a guard; neither owns or may alter anything', async () => {
    await ensureAppRoles(owner, pw, { roles });
    const [rw, sys] = [await login(roles.rw, pw.rw), await login(roles.sys, pw.sys)];
    try {
      const orgId = crypto.randomUUID();
      await owner.query(`INSERT INTO "Org" (id, slug, name, "updatedAt") VALUES ($1, $2, 'runtime roles', now())`, [orgId, `runtime-${orgId.slice(0, 8)}`]);
      await owner.query(`INSERT INTO "AuditEvent" ("orgId", action) VALUES ($1, 'runtime.roles.probe')`, [orgId]);
      const count = async (c: pg.Client) => Number((await c.query(`SELECT count(*) AS n FROM "AuditEvent" WHERE "orgId" = $1`, [orgId])).rows[0].n);
      expect(await count(sys)).toBe(1);
      expect(await count(rw)).toBe(0); // no app.org_id set: row-level security shows it nothing
      for (const c of [rw, sys]) {
        await expect(c.query('ALTER TABLE "AuditEvent" DISABLE TRIGGER "AuditEvent_append_only"')).rejects.toThrow(/must be owner of table/);
        await expect(c.query('TRUNCATE "AuditEvent"')).rejects.toThrow(/permission denied/);
        await expect(c.query('CREATE ROLE kw_runtime_probe_role')).rejects.toThrow(/permission denied to create role/);
        await expect(c.query(`DELETE FROM "_prisma_migrations"`)).rejects.toThrow(/permission denied/);
      }
      await expect(sys.query(`UPDATE "AuditEvent" SET action = 'forged' WHERE "orgId" = $1`, [orgId])).rejects.toThrow(/append-only/); // BYPASSRLS does not bypass a trigger
      expect((await sys.query('SELECT count(*) AS n FROM "_prisma_migrations"')).rows[0].n).toBeDefined();
      await owner.query('DELETE FROM "Org" WHERE id = $1', [orgId]);
    } finally {
      await rw.end();
      await sys.end();
    }
  });

  it('refuses weak or equal passwords and bad names, and says what is wrong with a login that is not fit to run as', async () => {
    await expect(ensureAppRoles(owner, { rw: 'short', sys: pw.sys }, { roles })).rejects.toBeInstanceOf(RoleRefusal);
    await expect(ensureAppRoles(owner, { rw: pw.rw, sys: pw.rw }, { roles })).rejects.toThrow(/the two must differ/);
    await expect(ensureAppRoles(owner, { rw: `it's-a-quote-in-a-long-enough-password-0123`, sys: pw.sys }, { roles })).rejects.toThrow(/32 to 128 characters/);
    await expect(ensureAppRoles(owner, pw, { roles: { rw: 'App"; DROP ROLE x; --', sys: roles.sys } })).rejects.toThrow(/Role names are/);
    await expect(ensureAppRoles(owner, pw, { roles: { rw: roles.rw, sys: roles.rw } })).rejects.toThrow(/the two must differ/);
    const me = (await owner.query('SELECT current_user::text AS u')).rows[0].u as string;
    const problems = await runtimeRoleProblems(owner, [me, 'kw_no_such_role']);
    expect(problems.join('\n')).toMatch(new RegExp(`${me} (is a superuser|owns the )`));
    expect(problems).toContain('kw_no_such_role does not exist');
    // A login that owns a table, or sits in another role, is caught by name.
    await ensureAppRoles(owner, pw, { roles });
    await owner.query(`CREATE TABLE public.kw_runtime_owned (x int); ALTER TABLE public.kw_runtime_owned OWNER TO "${roles.sys}"; GRANT "${roles.rw}" TO "${roles.sys}"`);
    try {
      expect(await runtimeRoleProblems(owner, [roles.sys])).toEqual(expect.arrayContaining([expect.stringMatching(/owns the table kw_runtime_owned/), `${roles.sys} is a member of ${roles.rw}`])); // (and, as its owner, every right on that table)
      await expect(ensureAppRoles(owner, pw, { roles })).rejects.toThrow(/not what the app may run as/);
    } finally {
      await owner.query(`REVOKE "${roles.rw}" FROM "${roles.sys}"; DROP TABLE public.kw_runtime_owned`);
    }
  });

  // Found by the independent review (D-250): each of these was granted to a login that owns nothing, the check
  // called it fit, and the login then got round a guard. One grant at a time, each caught by name, each undone.
  it.each([
    ['the right to set session_replication_role, which switches every trigger off', (r: string) => `GRANT SET ON PARAMETER session_replication_role TO "${r}"`, (r: string) => `REVOKE SET ON PARAMETER session_replication_role FROM "${r}"`, /may set the server parameter session_replication_role/],
    ['TRIGGER on a guarded table, which lets it add a trigger ahead of the guard', (r: string) => `GRANT TRIGGER ON "AuditEvent" TO "${r}"`, (r: string) => `REVOKE TRIGGER ON "AuditEvent" FROM "${r}"`, /holds TRIGGER on the table AuditEvent/],
    ['TRUNCATE', (r: string) => `GRANT TRUNCATE ON "ConsentRequest" TO "${r}"`, (r: string) => `REVOKE TRUNCATE ON "ConsentRequest" FROM "${r}"`, /holds TRUNCATE on the table ConsentRequest/],
    ['CREATE on schema public', (r: string) => `GRANT CREATE ON SCHEMA public TO "${r}"`, (r: string) => `REVOKE CREATE ON SCHEMA public FROM "${r}"`, /may create objects in schema public/],
    // Found by the pre-merge review (D-271): three more, each passed as fit before.
    ['session_replication_role = replica as its login default, which switches every trigger off with no SET at all', (r: string) => `ALTER ROLE "${r}" SET session_replication_role = 'replica'`, (r: string) => `ALTER ROLE "${r}" RESET session_replication_role`, /has session_replication_role=replica as a login default/],
    ['a schema of its own beside public (step 4\'s knotwork_private is one such)', (r: string) => `CREATE SCHEMA kw_runtime_private; GRANT USAGE ON SCHEMA kw_runtime_private TO "${r}"`, () => 'DROP SCHEMA kw_runtime_private', /may use the schema kw_runtime_private, which PUBLIC may not/],
    ['EXECUTE on a function PUBLIC may not run (step 4\'s knotwork_sign is one such)', (r: string) => `CREATE FUNCTION public.kw_runtime_fn() RETURNS integer LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS 'SELECT 1'; REVOKE EXECUTE ON FUNCTION public.kw_runtime_fn() FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.kw_runtime_fn() TO "${r}"`, () => 'DROP FUNCTION public.kw_runtime_fn()', /may run the function kw_runtime_fn, which PUBLIC may not/],
    ['one column of the migration history', (r: string) => `GRANT UPDATE (checksum) ON "_prisma_migrations" TO "${r}"`, (r: string) => `REVOKE UPDATE (checksum) ON "_prisma_migrations" FROM "${r}"`, /may write the migration history \(UPDATE\)/],
  ])('a login granted %s is not fit to run as', async (_what, grant, revoke, sentence) => {
    await ensureAppRoles(owner, pw, { roles });
    expect(await appRoleProblems(owner, roles)).toEqual([]);
    await owner.query(grant(roles.sys));
    try {
      expect((await appRoleProblems(owner, roles)).join('\n')).toMatch(sentence);
    } finally {
      await owner.query(revoke(roles.sys));
    }
    expect(await appRoleProblems(owner, roles)).toEqual([]);
  });

  it('BYPASSRLS on the app login, or none on the system login, is not fit either', async () => {
    await ensureAppRoles(owner, pw, { roles });
    await owner.query(`ALTER ROLE "${roles.rw}" BYPASSRLS; ALTER ROLE "${roles.sys}" NOBYPASSRLS`);
    try {
      expect(await appRoleProblems(owner, roles)).toEqual([`${roles.rw} has BYPASSRLS: row-level security would not bind the app`, `${roles.sys} has no BYPASSRLS: the cross-workspace paths would see nothing`]);
    } finally {
      await owner.query(`ALTER ROLE "${roles.rw}" NOBYPASSRLS; ALTER ROLE "${roles.sys}" BYPASSRLS`);
    }
  });
});

describe('nothing the app ships reads the owner\'s URL', () => {
  const files = (pattern: string) => globSync(pattern, { cwd: ROOT }).filter((f) => !f.startsWith('src/generated/')).sort();
  it('TEST_OWNER_URL is read under tests/ and e2e/ only', () => {
    expect(files('scripts/**/*.{ts,mjs}').length, 'the scan found the scripts at all').toBeGreaterThan(5);
    const readers = [...files('src/**/*.{ts,tsx}'), ...files('scripts/**/*.{ts,mjs}'), 'prisma.config.ts', 'next.config.ts', 'playwright.config.ts', 'vitest.config.ts'].filter((f) => /TEST_OWNER_URL/.test(read(f)));
    expect(readers).toEqual([]);
    expect(read('tests/helpers/owner.ts')).toMatch(/process\.env\.TEST_OWNER_URL/);
  });
  it('the migration URL (DIRECT_URL) is read by Prisma\'s CLI config and by nothing at run time', () => {
    const readers = files('src/**/*.{ts,tsx}').filter((f) => /\bDIRECT_URL\b/.test(strip(read(f))));
    expect(readers).toEqual(['src/core/env.ts']); // named in the schema as optional; no code reads env.DIRECT_URL
    expect(files('src/**/*.{ts,tsx}').filter((f) => /env\.DIRECT_URL/.test(strip(read(f))))).toEqual([]);
    expect(read('prisma.config.ts')).toMatch(/process\.env\.DIRECT_URL \?\? process\.env\.DATABASE_URL/);
    expect(JSON.parse(read('package.json')).scripts.build).toBe('next build'); // the build does not migrate
    expect(read('vercel.json')).not.toMatch(/migrate/);
  });
  it('the operator\'s credentials are read by the operator\'s scripts only, and nothing under src/ imports those scripts', () => {
    const src = files('src/**/*.{ts,tsx}');
    // Code, not comments (the pre-merge review, D-270): a file under src/ may NAME an operator script in a sentence, as
    // step 4's signing/operator-key.ts does ("made by scripts/knotwork/operator/keygen.ts"); it may not import one or
    // read the operator's credentials. On the raw text this test went red on every CI leg once steps 4 and 6 were both merged.
    expect(src.filter((f) => /KNOTWORK_OWNER_URL|KNOTWORK_APP_(RW|SYS)_PASSWORD|scripts\/knotwork\/operator|app-roles/.test(strip(read(f))))).toEqual([]);
    // ... and the scan still bites: the same pattern on code that does import one.
    expect(/scripts\/knotwork\/operator/.test(strip("// a comment naming scripts/knotwork/operator/keygen.ts\nimport { x } from '../../../scripts/knotwork/operator/lib';"))).toBe(true);
    expect(/scripts\/knotwork\/operator/.test(strip('// a comment naming scripts/knotwork/operator/keygen.ts\nexport const y = 1;'))).toBe(false);
    expect(src.filter((f) => /\b(CREATE|ALTER|DROP)\s+ROLE\b/i.test(strip(read(f))))).toEqual([]);
  });
  it('CI has the shipped leg: the operator\'s script makes the logins, and the app gets neither the owner\'s URL nor a migration URL', () => {
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toMatch(/'\["off","enforce","shipped"\]'/);
    expect(ci).toMatch(/npx tsx scripts\/knotwork\/operator\/app-roles\.ts/);
    expect(ci).toMatch(/echo "DIRECT_URL=" >> "\$GITHUB_ENV"/);
    expect(ci).toMatch(/echo "DATABASE_URL_SYSTEM=postgresql:\/\/app_sys:/);
    expect(ci).toMatch(/echo "KNOTWORK_REQUIRE_SHIPPED=1" >> "\$GITHUB_ENV"/);
  });
});
