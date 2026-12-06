// Shared by the spike scripts (docs/knotwork/SPIKES.md). Plan: docs/knotwork/PER-PERSON-DB-ROLES-PLAN.md, section 7 step 2.
// Each spike takes ONE input, the owner URL of a scratch database, in SPIKE_OWNER_URL. Nothing in the app reads that
// name. Every role, schema and function a spike makes starts with `kwspike_` and is dropped at the end, so a spike
// can be run again and never touches a real role. Nothing here prints a URL or a password.
import { randomBytes } from 'node:crypto';
import pg from 'pg';

export const PREFIX = 'kwspike_';

export function ownerUrl() {
  const url = process.env.SPIKE_OWNER_URL;
  if (!url) {
    console.error('Set SPIKE_OWNER_URL to the owner URL of a SCRATCH database (a new Neon branch, or a local database).');
    process.exit(2);
  }
  // Checked here, by hand, so that a mistyped URL ends in one plain line and never reaches `new URL` or `pg`
  // unguarded. Node's error for an invalid URL carries its input (the whole connection string); with the `pg` this
  // repository installs that input came out redacted when tried (the pre-merge review, D-273), so this is a guard
  // against a stack trace and against a later version that does not redact, not the fix of an observed leak.
  try {
    const u = new URL(url);
    if (!/^postgres(ql)?:$/.test(u.protocol) || !u.hostname) throw new Error('not a postgres URL');
  } catch {
    console.error('SPIKE_OWNER_URL is not a valid postgresql:// URL. (Its value is not printed.)');
    process.exit(2);
  }
  return url;
}

/** The same database as `url`, as another login. */
export function asLogin(url, user, password) {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}

export const host = (url) => new URL(url).hostname;
export const isLocal = (url) => ['localhost', '127.0.0.1'].includes(host(url));
export const password = () => randomBytes(32).toString('hex'); // 256 bits, as the plan's K

export async function connect(url) {
  const c = new pg.Client({ connectionString: url });
  c.on('error', () => {}); // a dropped role's connection may be closed by the server
  await c.connect();
  return c;
}

/**
 * What went wrong, and whether THE DATABASE said no. Only an error that carries a five-character SQLSTATE which is
 * not a connection failure (class 08) is a refusal by the server: `42501` permission denied, `28P01` wrong password,
 * `23514` a guard's check. A network error, a blocked request or a timeout has no SQLSTATE and is NOT a refusal: a
 * check that expects "refused" must not pass because the request never arrived.
 */
export function failure(e) {
  const message = (e instanceof Error ? e.message : String(e)).split('\n')[0];
  const code = typeof e?.code === 'string' ? e.code : '';
  return { message, code, refused: /^[0-9A-Z]{5}$/.test(code) && !code.startsWith('08') };
}

/** Runs `sql`; returns null when it worked, otherwise failure(e). */
export async function tryQuery(client, sql, params = []) {
  try {
    await client.query(sql, params);
    return null;
  } catch (e) {
    return failure(e);
  }
}

/** The same inside a transaction that is always rolled back: for probing a statement that must not take effect if the host lets it through. */
export async function tryQueryRolledBack(client, sql) {
  await client.query('BEGIN');
  try {
    return await tryQuery(client, sql);
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Can this login connect at all? null = yes; otherwise failure(e). */
export async function tryConnect(url) {
  try {
    const c = await connect(url);
    await c.end();
    return null;
  } catch (e) {
    return failure(e);
  }
}

export function report(spike, where) {
  const rows = [];
  return {
    /** `expected` is 'works' or 'refused'; `f` is tryQuery's result. An error that is not the server's refusal is 'error' and always fails. */
    check(name, expected, f) {
      const got = f === null ? 'works' : f.refused ? 'refused' : 'error';
      const ok = got === expected;
      rows.push({ name, ok });
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (expected: ${expected}; got: ${got}${f ? `: ${f.code ? `[${f.code}] ` : ''}${f.message}` : ''})`);
      return ok;
    },
    fact(name, ok, detail = '') {
      rows.push({ name, ok });
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
      return ok;
    },
    note(text) {
      console.log(`NOTE  ${text}`);
    },
    done() {
      const failed = rows.filter((r) => !r.ok);
      if (!rows.length) {
        console.log(`\n${spike} on ${where}: NO CHECK RAN. That is not a pass.`);
        process.exitCode = 1;
        return;
      }
      console.log(`\n${spike} on ${where}: ${rows.length - failed.length} of ${rows.length} checks passed.${failed.length ? ` FAILED: ${failed.map((r) => r.name).join('; ')}` : ''}`);
      process.exitCode = failed.length ? 1 : 0;
    },
  };
}

/**
 * If a spike throws where it did not expect to (a login that should have connected did not, say), say so plainly,
 * drop what it made, and exit 1: never a stack trace in place of a result, never roles left behind.
 */
export function onCrash(owner, spike) {
  let handling = false;
  const handler = async (e) => {
    if (handling) return;
    handling = true;
    const f = failure(e);
    console.log(`\nFAIL  ${spike} STOPPED on an error it did not expect: ${f.code ? `[${f.code}] ` : ''}${f.message}`);
    console.log(`${spike}: NOT a result. Send this line back.`);
    try {
      await cleanup(owner);
      await owner.end();
    } catch {
      console.log('NOTE  cleanup did not finish; the next run of any spike drops what is left.');
    }
    process.exit(1);
  };
  process.on('uncaughtException', handler);
  process.on('unhandledRejection', handler);
}

/**
 * Drops every kwspike_ role and the kwspike schema. Run as the owner, at the start and the end of each spike.
 * Roles are dropped in name order, which puts the logins a provisioner made (kwspike_p1 …) before kwspike_provisioner:
 * on a host whose owner is not a superuser (Neon) the owner can drop them only while it still has admin over their
 * creator. DROP OWNED BY may be refused there for a role the owner did not create; such a role owns nothing, so the
 * refusal is ignored. Not verified on Neon.
 */
export async function cleanup(owner) {
  await owner.query('DROP SCHEMA IF EXISTS kwspike CASCADE');
  const fns = await owner.query(`SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'kwspike\\_%'`);
  for (const { f } of fns.rows) await owner.query(`DROP FUNCTION ${f}`);
  const tables = await owner.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'kwspike\\_%'`);
  for (const { relname } of tables.rows) await owner.query(`DROP TABLE public."${relname}"`);
  const { rows } = await owner.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'kwspike\\_%' ORDER BY rolname`);
  for (const { rolname } of rows) {
    await tryQuery(owner, `DROP OWNED BY "${rolname}"`);
    const f = await tryQuery(owner, `DROP ROLE "${rolname}"`);
    if (f) console.log(`NOTE  could not drop ${rolname}: ${f.message}`);
  }
}

export const where = (url) => (isLocal(url) ? 'LOCAL Postgres (not Neon)' : `host ${host(url)}`);

/** Refuses a database that looks like a real one, and says so when the URL is a pooled one. Call before anything is created. */
export async function scratchOnly(owner, url) {
  const { rows } = await owner.query(`SELECT to_regclass('public._prisma_migrations') IS NOT NULL OR to_regclass('public."ConsentRequest"') IS NOT NULL AS real`);
  if (rows[0].real && !isLocal(url) && process.env.SPIKE_ALLOW_APP_DATABASE !== '1') {
    console.error('Refusing: this database holds an app schema (Prisma migrations). Spikes run on a SCRATCH branch. (SPIKE_ALLOW_APP_DATABASE=1 overrides.)');
    await owner.end();
    process.exit(2);
  }
  if (/-pooler\./.test(host(url))) console.log('NOTE  this is a POOLED host (-pooler). Use the direct connection string: through the pooler the session-level checks mean something else.');
}
export const version = async (client) => (await client.query('SHOW server_version')).rows[0].server_version;
