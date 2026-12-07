// The app's two database logins, made by the OPERATOR as the database owner (plan PR #10, section 6; owner decision
// Q2, second half: the owner URL is not in the running app).
//
//   app_rw   LOGIN NOBYPASSRLS. The app's DATABASE_URL. Row-level security binds it; it owns nothing.
//   app_sys  LOGIN BYPASSRLS, and it OWNS NOTHING. The app's DATABASE_URL_SYSTEM (asSystem: the closed list of
//            cross-workspace paths in src/core/db/cross-org.ts). It crosses workspaces; it cannot disable a trigger,
//            replace a function, alter a table or touch a role, so every guard binds it exactly as it binds app_rw.
//
// The owner's own URL is then used for two things only, neither of them the running app: migrations
// (`prisma migrate deploy`, from the operator's machine) and this script. Nothing under src/ imports this file.
// It replaces, for Knotwork, the SQL block in README.md's "Row-level security on Neon" (template-owned, not edited).
import pg from 'pg';
import { assertLocalOrAllowed } from '@/core/db/local-guard';

/** What the operator did wrong or what the database will not allow, in a sentence safe to print. */
export class RoleRefusal extends Error {}

export type AppRoles = { rw: string; sys: string };
export const DEFAULT_ROLES: AppRoles = { rw: 'app_rw', sys: 'app_sys' };
const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const PASSWORD = /^[A-Za-z0-9_.+=-]{32,128}$/;

/** INV-18 applies here too: a cloud database only with ALLOW_CLOUD_DB=1, set deliberately for that one command. */
export async function connect(url: string): Promise<pg.Client> {
  assertLocalOrAllowed(url);
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}
const exists = async (c: pg.Client, role: string) => !!(await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount;

const TABLE_GRANTS = (role: string) => `
  GRANT USAGE ON SCHEMA public TO "${role}";
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}";
  GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO "${role}";
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${role}";
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO "${role}";
  REVOKE INSERT, UPDATE, DELETE ON "_prisma_migrations" FROM "${role}";`;

/**
 * Makes the two logins if they are absent and (re)applies their grants; safe to run again, and worth running after a
 * migration that was applied by a role other than this owner. A password is set only when a login is created, or
 * with `rotate`. Returns what it did, never a password.
 *   The same table grants for both (README's block for app_rw, which CI's enforce step also runs), on schema public
 *   only; the migration history is read-only to both (the data export's manifest reads it as the system login).
 */
export async function ensureAppRoles(owner: pg.Client, passwords: { rw: string; sys: string }, opts: { roles?: AppRoles; rotate?: boolean } = {}): Promise<{ created: string[]; rotated: string[] }> {
  const roles = opts.roles ?? DEFAULT_ROLES;
  if (!NAME.test(roles.rw) || !NAME.test(roles.sys) || roles.rw === roles.sys) throw new RoleRefusal('Role names are lowercase letters, digits and underscores, and the two must differ.');
  if (!PASSWORD.test(passwords.rw) || !PASSWORD.test(passwords.sys) || passwords.rw === passwords.sys) throw new RoleRefusal('Each password must be 32 to 128 characters from A-Z a-z 0-9 _ . + = -, and the two must differ.');
  const created: string[] = [];
  const rotated: string[] = [];
  for (const [role, password, attrs] of [
    [roles.rw, passwords.rw, 'LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION'],
    [roles.sys, passwords.sys, 'LOGIN BYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION'],
  ] as const) {
    if (!(await exists(owner, role))) {
      try {
        await owner.query(`CREATE ROLE "${role}" ${attrs} PASSWORD '${password}'`);
      } catch (e) {
        if (role === roles.sys) throw new RoleRefusal(`The database refused to create ${role} with BYPASSRLS (${e instanceof Error ? e.message : 'error'}). That is spike N2 failing on this host (docs/knotwork/SPIKES.md): the system URL cannot leave the owner here, and that comes back to Shane.`);
        throw e;
      }
      created.push(role);
    } else if (opts.rotate) {
      await owner.query(`ALTER ROLE "${role}" PASSWORD '${password}'`);
      rotated.push(role);
    }
    await owner.query(TABLE_GRANTS(role));
  }
  const problems = await appRoleProblems(owner, roles);
  if (problems.length) throw new RoleRefusal(`The logins exist but are not what the app may run as:\n- ${problems.join('\n- ')}`);
  return { created, rotated };
}

/** The invariant below for both logins, plus the one thing that differs between them: only the system login crosses row-level security. */
export async function appRoleProblems(c: pg.Client | { query: pg.Client['query'] }, roles: AppRoles): Promise<string[]> {
  const problems = await runtimeRoleProblems(c, [roles.rw, roles.sys]);
  const bypass = (await c.query<{ rolname: string; rolbypassrls: boolean }>('SELECT rolname::text, rolbypassrls FROM pg_roles WHERE rolname = ANY($1)', [[roles.rw, roles.sys]])).rows;
  if (bypass.find((r) => r.rolname === roles.rw)?.rolbypassrls) problems.push(`${roles.rw} has BYPASSRLS: row-level security would not bind the app`);
  if (bypass.some((r) => r.rolname === roles.sys) && !bypass.find((r) => r.rolname === roles.sys)?.rolbypassrls) problems.push(`${roles.sys} has no BYPASSRLS: the cross-workspace paths would see nothing`);
  return problems;
}

/**
 * The invariant of plan section 6: a login the running app uses is not a superuser, cannot create roles or
 * databases, owns no table, sequence, view, function or schema, and is a member of no other role (so not of the
 * owner, and not of neon_superuser). And, found by this change's review, each a way a login that owns nothing could
 * still get round a guard if someone granted it later: it owns no type and not the database; it holds no CREATE on
 * the database or on schema public; no TRUNCATE, TRIGGER (which lets a non-owner add a trigger of its own, ahead of a
 * guard) or REFERENCES on any table of public; no right to set a server parameter (session_replication_role
 * switches every trigger off), and no login default that sets it (ALTER ROLE or ALTER DATABASE ... SET, which needs
 * no grant at all); no schema and no function that PUBLIC may not use (the partner-login schema and its signing
 * function are exactly that); and no write to the migration history, by table or by column.
 * Returns one sentence per breach; empty means fit to run as.
 * Used by the script above and by tests/knotwork/runtime-roles.test.ts on CI's shipped leg.
 */
export async function runtimeRoleProblems(c: pg.Client | { query: pg.Client['query'] }, roles: string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const role of roles) {
    const r = (await c.query<{ rolsuper: boolean; rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean }>('SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = $1', [role])).rows[0];
    if (!r) {
      problems.push(`${role} does not exist`);
      continue;
    }
    if (r.rolsuper) problems.push(`${role} is a superuser`);
    if (r.rolcreaterole) problems.push(`${role} has CREATEROLE`);
    if (r.rolcreatedb) problems.push(`${role} has CREATEDB`);
    if (r.rolreplication) problems.push(`${role} has REPLICATION`);
    const owned = (
      await c.query<{ what: string }>(
        `SELECT 'the ' || CASE c.relkind WHEN 'r' THEN 'table' WHEN 'S' THEN 'sequence' WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' ELSE 'relation' END || ' ' || c.relname AS what
           FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner JOIN pg_namespace n ON n.oid = c.relnamespace WHERE o.rolname = $1 AND n.nspname NOT LIKE 'pg\\_%'
         UNION ALL SELECT 'the function ' || p.proname FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE o.rolname = $1
         UNION ALL SELECT 'the schema ' || n.nspname FROM pg_namespace n JOIN pg_roles o ON o.oid = n.nspowner WHERE o.rolname = $1 AND n.nspname NOT LIKE 'pg\\_%'
         ORDER BY 1 LIMIT 5`,
        [role],
      )
    ).rows;
    if (owned.length) problems.push(`${role} owns ${owned.map((o) => o.what).join(', ')}: an owner can switch off its own table's triggers`);
    const also = (
      await c.query<{ what: string }>(
        `SELECT 'owns the type ' || t.typname AS what FROM pg_type t JOIN pg_roles o ON o.oid = t.typowner JOIN pg_namespace n ON n.oid = t.typnamespace WHERE o.rolname = $1 AND n.nspname NOT LIKE 'pg\\_%' AND t.typrelid = 0 AND t.typelem = 0
         UNION ALL SELECT 'owns the database ' || d.datname FROM pg_database d JOIN pg_roles o ON o.oid = d.datdba WHERE o.rolname = $1
         UNION ALL SELECT 'may create schemas in this database' WHERE has_database_privilege($1, current_database(), 'CREATE')
         UNION ALL SELECT 'may create objects in schema public' WHERE has_schema_privilege($1, 'public', 'CREATE')
         UNION ALL SELECT 'holds ' || p.priv || ' on the table ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN (VALUES ('TRUNCATE'), ('TRIGGER'), ('REFERENCES')) p(priv)
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND has_table_privilege($1, c.oid, p.priv)
         UNION ALL SELECT 'may set the server parameter ' || a.parname FROM pg_parameter_acl a WHERE has_parameter_privilege($1, a.parname, 'SET') OR has_parameter_privilege($1, a.parname, 'ALTER SYSTEM')
         UNION ALL SELECT 'has ' || cfg || ' as a login default (ALTER ROLE or ALTER DATABASE ... SET): its triggers would be off from the first statement'
           FROM pg_db_role_setting s LEFT JOIN pg_roles o ON o.oid = s.setrole CROSS JOIN LATERAL unnest(s.setconfig) cfg
           WHERE (s.setrole = 0 OR o.rolname = $1) AND (s.setdatabase = 0 OR s.setdatabase = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database()))
             AND cfg LIKE 'session\\_replication\\_role=%' AND cfg <> 'session_replication_role=origin'
         UNION ALL SELECT 'may use the schema ' || n.nspname || ', which PUBLIC may not' FROM pg_namespace n
           WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT IN ('public', 'information_schema')
             AND (has_schema_privilege($1, n.oid, 'USAGE') OR has_schema_privilege($1, n.oid, 'CREATE')) AND NOT has_schema_privilege('public', n.oid, 'USAGE')
         UNION ALL SELECT 'may run the function ' || p.proname || ', which PUBLIC may not' FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' AND has_function_privilege($1, p.oid, 'EXECUTE') AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
         UNION ALL SELECT 'may write the migration history (' || p.priv || ')' FROM (VALUES ('INSERT'), ('UPDATE'), ('DELETE')) p(priv)
           WHERE to_regclass('public._prisma_migrations') IS NOT NULL AND (has_table_privilege($1, 'public._prisma_migrations', p.priv) OR (p.priv <> 'DELETE' AND has_any_column_privilege($1, 'public._prisma_migrations', p.priv)))
         ORDER BY 1 LIMIT 12`,
        [role],
      )
    ).rows;
    for (const a of also) problems.push(`${role} ${a.what}`);
    const memberOf = (await c.query<{ g: string }>('SELECT g.rolname::text AS g FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = $1 ORDER BY 1', [role])).rows.map((x) => x.g);
    if (memberOf.length) problems.push(`${role} is a member of ${memberOf.join(', ')}`);
  }
  return problems;
}
