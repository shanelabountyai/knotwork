// The N3 checks, shared by the browser page (over Neon's HTTPS endpoint) and by `serve.mjs --direct` (an ordinary
// connection, for a local run). `run(text)` resolves to rows or throws with the server's message.
export const BROWSER_ROLE = 'kwspike_browser';

export const CHECKS = [
  { name: 'N3.1 the login reaches the database and calls the function', sql: 'SELECT public.kwspike_whoami() AS who', expect: 'works' },
  { name: 'N3.2 session_user inside the SECURITY DEFINER function is the browser login', sql: 'SELECT public.kwspike_whoami() AS who', expect: 'works', test: (rows) => rows[0].who.session_user === BROWSER_ROLE, show: (rows) => `session_user=${rows[0].who.session_user}, current_user=${rows[0].who.current_user}` },
  { name: 'N3.3 current_user inside it is NOT the browser login (it is the function owner)', sql: 'SELECT public.kwspike_whoami() AS who', expect: 'works', test: (rows) => rows[0].who.current_user !== BROWSER_ROLE },
  { name: 'N3.4 the function writes a signature row for it', sql: `SELECT public.kwspike_sign('n3') AS id`, expect: 'works' },
  { name: 'N3.5 it cannot read the signature table itself', sql: 'SELECT * FROM kwspike.signature', expect: 'refused' },
  { name: 'N3.6 it cannot write the signature table itself', sql: `INSERT INTO kwspike.signature (who, note) VALUES ('forged', 'x')`, expect: 'refused' },
  { name: 'N3.7 it cannot read an ordinary table it has no grant on', sql: 'SELECT * FROM public.kwspike_app_table', expect: 'refused' },
  { name: 'N3.8 it cannot call a function revoked from PUBLIC and not granted to it', sql: 'SELECT public.kwspike_not_granted()', expect: 'refused' },
  { name: 'N3.9 it cannot read password check values', sql: 'SELECT rolpassword FROM pg_authid', expect: 'refused' },
  { name: 'N3.10 it cannot SET ROLE to the app stand-in', sql: 'SET ROLE kwspike_app_rw', expect: 'refused' },
  { name: 'N3.11 it cannot create a role', sql: `CREATE ROLE kwspike_made_by_browser`, expect: 'refused' },
  { name: 'N3.12 (note) what it can see: role names', sql: 'SELECT count(*)::int AS n FROM pg_roles', expect: 'note', show: (rows) => `${rows[0].n} role names visible` },
  { name: 'N3.13 (note) what it can see: function source', sql: `SELECT length(prosrc)::int AS n FROM pg_proc WHERE proname = 'kwspike_sign'`, expect: 'note', show: (rows) => (rows[0] ? `source of kwspike_sign readable (${rows[0].n} characters)` : 'not visible') },
  { name: 'N3.14 (note) whether it can create a temporary table', sql: 'CREATE TEMP TABLE kwspike_tmp (x int)', expect: 'note', show: () => 'yes' },
];

/**
 * Whether THE DATABASE said no (the same rule as lib.mjs `failure`, repeated here because the page cannot load `pg`):
 * a five-character SQLSTATE that is not a connection failure. A blocked or failed request has none, and must never
 * count as "refused": every "expected: refused" check would pass on a page that could not reach the host at all.
 */
export function failure(e) {
  const message = (e instanceof Error ? e.message : String(e)).split('\n')[0];
  const code = typeof e?.code === 'string' ? e.code : '';
  return { message, code, refused: /^[0-9A-Z]{5}$/.test(code) && !code.startsWith('08') };
}

export async function runChecks(run) {
  const out = [];
  for (const c of CHECKS) {
    const started = Date.now();
    let rows = null;
    let f = null;
    try {
      rows = await run(c.sql);
    } catch (e) {
      f = failure(e);
    }
    const ms = Date.now() - started;
    const got = f === null ? 'works' : f.refused ? 'refused' : 'error';
    let ok = c.expect === 'note' ? got !== 'error' : got === c.expect;
    if (ok && rows && c.test) ok = !!c.test(rows);
    const detail = f ? `${f.code ? `[${f.code}] ` : ''}${f.message}` : rows && c.show ? c.show(rows) : '';
    out.push({ name: c.name, expect: c.expect, got, ok, detail, ms });
  }
  return out;
}

export const line = (r) => `${!r.ok ? 'FAIL' : r.expect === 'note' ? 'NOTE' : 'PASS'}  ${r.name}  (${r.expect === 'note' ? '' : `expected: ${r.expect}; `}got: ${r.got}${r.detail ? `: ${r.detail}` : ''}; ${r.ms} ms)`;
