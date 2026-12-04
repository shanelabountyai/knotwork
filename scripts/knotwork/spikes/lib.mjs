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

/** Runs `sql`; returns null when it worked, the server's message when it was refused. */
export async function tryQuery(client, sql, params = []) {
  try {
    await client.query(sql, params);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Can this login connect at all? null = yes; otherwise the refusal. */
export async function tryConnect(url) {
  try {
    const c = await connect(url);
    await c.end();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

export function report(spike, where) {
  const rows = [];
  return {
    /** `expected` is 'works' or 'refused'; `refusal` is tryQuery's result. */
    check(name, expected, refusal) {
      const got = refusal === null ? 'works' : 'refused';
      const ok = got === expected;
      rows.push({ name, ok });
      console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (expected: ${expected}; got: ${got}${refusal ? `: ${refusal.split('\n')[0]}` : ''})`);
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
      console.log(`\n${spike} on ${where}: ${rows.length - failed.length} of ${rows.length} checks passed.${failed.length ? ` FAILED: ${failed.map((r) => r.name).join('; ')}` : ''}`);
      process.exitCode = failed.length ? 1 : 0;
    },
  };
}

/** Drops every kwspike_ role and the kwspike schema. Run as the owner, at the start and the end of each spike. */
export async function cleanup(owner) {
  await owner.query('DROP SCHEMA IF EXISTS kwspike CASCADE');
  const fns = await owner.query(`SELECT p.oid::regprocedure::text AS f FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'kwspike\\_%'`);
  for (const { f } of fns.rows) await owner.query(`DROP FUNCTION ${f}`);
  const tables = await owner.query(`SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE 'kwspike\\_%'`);
  for (const { relname } of tables.rows) await owner.query(`DROP TABLE public."${relname}"`);
  const { rows } = await owner.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'kwspike\\_%' ORDER BY rolname`);
  for (const { rolname } of rows) {
    await tryQuery(owner, `DROP OWNED BY "${rolname}"`);
    const refusal = await tryQuery(owner, `DROP ROLE "${rolname}"`);
    if (refusal) console.log(`NOTE  could not drop ${rolname}: ${refusal}`);
  }
}

export const where = (url) => (isLocal(url) ? 'LOCAL Postgres (not Neon)' : `host ${host(url)}`);
export const version = async (client) => (await client.query('SHOW server_version')).rows[0].server_version;
