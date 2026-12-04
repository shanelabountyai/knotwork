// Spike N3 (plan section 7, step 2): a SQL-created login with no grants calls a SECURITY DEFINER function FROM A REAL
// BROWSER through Neon's serverless driver over HTTPS; session_user inside the function is that login.
//
//   npm i --no-save @neondatabase/serverless@1.2.2      (the driver is NOT a dependency of the app; this adds nothing to package.json)
//   SPIKE_OWNER_URL=<owner URL of a scratch Neon branch> node scripts/knotwork/spikes/n3-browser/serve.mjs
//   then open http://127.0.0.1:8410 in the browser under test, press the button, and read this terminal.
//   Ctrl-C drops everything the spike made.
//
//   --direct   no browser and no HTTP: run the same checks over an ordinary connection and exit. This is the only
//              form that runs on a local Postgres, and it proves the SQL only, NOT the browser route.
//
// The page is served on 127.0.0.1 only. The throwaway login's URL is handed to that page (it has to be: the browser
// is what connects) and is never printed. What a result means: docs/knotwork/SPIKES.md.
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { asLogin, cleanup, connect, host, isLocal, onCrash, ownerUrl, password, report, scratchOnly, version, where } from '../lib.mjs';
import { BROWSER_ROLE, line, runChecks } from './checks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const direct = process.argv.includes('--direct');
const PORT = Number(process.env.SPIKE_PORT ?? 8410);

const url = ownerUrl();
const owner = await connect(url);
const r = report(direct ? 'N3 (direct connection, SQL only: NOT the browser route)' : 'N3', `${where(url)}, Postgres ${await version(owner)}`);
await scratchOnly(owner, url);
onCrash(owner, 'N3');
await cleanup(owner);

const pw = password();
await owner.query(`
  CREATE SCHEMA kwspike;
  CREATE TABLE kwspike.signature (id bigserial PRIMARY KEY, who text NOT NULL, note text NOT NULL, at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.kwspike_app_table (x int);
  CREATE ROLE kwspike_app_rw NOLOGIN;
  CREATE ROLE ${BROWSER_ROLE} LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${pw}';
  CREATE FUNCTION public.kwspike_whoami() RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
    AS $$ SELECT jsonb_build_object('session_user', session_user, 'current_user', current_user) $$;
  CREATE FUNCTION public.kwspike_sign(note text) RETURNS bigint LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
    AS $$ INSERT INTO kwspike.signature (who, note) VALUES (session_user, note) RETURNING id $$;
  CREATE FUNCTION public.kwspike_not_granted() RETURNS int LANGUAGE sql SET search_path = pg_catalog, public, pg_temp AS $$ SELECT 1 $$;
  REVOKE ALL ON FUNCTION public.kwspike_whoami(), public.kwspike_sign(text), public.kwspike_not_granted() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION public.kwspike_whoami(), public.kwspike_sign(text) TO ${BROWSER_ROLE};
`);

/** The owner's own look at the signature table: who does the DATABASE say signed? */
async function ownerSide() {
  const { rows } = await owner.query('SELECT who, count(*)::int AS n FROM kwspike.signature GROUP BY who ORDER BY who');
  r.fact('N3.16 seen from the owner: every signature row names the browser login', rows.length === 1 && rows[0].who === BROWSER_ROLE, rows.map((x) => `${x.who} x${x.n}`).join(', ') || 'no rows');
}

async function finish() {
  await cleanup(owner);
  await owner.end();
  r.done();
}

if (direct) {
  const c = await connect(asLogin(url, BROWSER_ROLE, pw));
  const results = await runChecks(async (text) => (await c.query(text)).rows);
  results.forEach((x) => (x.expect === 'note' ? r.note(`${x.name}: ${x.detail}`) : r.fact(x.name, x.ok, `expected: ${x.expect}; got: ${x.got}${x.detail ? `: ${x.detail}` : ''}`)));
  await c.end();
  await ownerSide();
  r.note('The browser route (HTTPS, CORS, the serverless driver) was NOT exercised. Only a run without --direct against Neon answers N3.');
  await finish();
} else {
  const driver = join(process.cwd(), 'node_modules/@neondatabase/serverless/index.mjs');
  if (!existsSync(driver)) {
    console.error('The driver is not installed. Run:  npm i --no-save @neondatabase/serverless@1.2.2');
    await finish();
    process.exit(2);
  }
  if (isLocal(url)) console.log('NOTE  this is a LOCAL database: the page will fail, because a local Postgres has no HTTPS SQL endpoint. Use --direct locally.');
  const files = { '/': ['index.html', 'text/html'], '/checks.mjs': ['checks.mjs', 'text/javascript'] };
  let runs = 0;
  const server = createServer((req, res) => {
    // Only a page opened at this address may talk to this server (not another site through this machine's browser).
    if (!['127.0.0.1', 'localhost'].includes((req.headers.host ?? '').split(':')[0])) return res.writeHead(403).end();
    if (req.method === 'POST' && req.headers.origin !== `http://${req.headers.host}`) return res.writeHead(403).end();
    if (req.method === 'GET' && req.url === '/neon.mjs') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(readFileSync(driver));
    if (req.method === 'GET' && req.url === '/config.json') {
      return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ host: host(url), url: asLogin(url, BROWSER_ROLE, pw), wrongUrl: asLogin(url, BROWSER_ROLE, password()) }));
    }
    if (req.method === 'POST' && req.url === '/result') {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', async () => {
        let got;
        try {
          got = JSON.parse(body);
          if (!Array.isArray(got.results)) throw new Error('no results');
        } catch {
          return res.writeHead(400).end();
        }
        runs++;
        console.log(`\nResults reported by the page at ${got.origin}\n  ${got.userAgent}`);
        // Every line the page reports counts toward this terminal's total and exit code.
        got.results.forEach((x) => (x.expect === 'note' && x.ok ? console.log(line(x)) : r.fact(`${x.name} [run ${runs}]`, !!x.ok, `expected: ${x.expect}; got: ${x.got}${x.detail ? `: ${x.detail}` : ''}; ${x.ms} ms`)));
        r.fact(`N3.15 a wrong password is refused [run ${runs}]`, got.wrongOk === true, `got: ${got.wrong}`);
        console.log(`NOTE  round trips for 5 further calls, ms: ${got.times.join(', ') || 'none completed'}`);
        await ownerSide();
        console.log('\nWrite the lines above into SPIKES.md\'s record table. Run again in another browser, or press Ctrl-C to clean up.');
        res.writeHead(204).end();
      });
      return undefined;
    }
    const f = req.method === 'GET' ? files[req.url ?? ''] : undefined;
    if (!f) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': f[1] }).end(readFileSync(join(here, f[0])));
  });
  server.listen(PORT, '127.0.0.1', () => console.log(`N3: open http://127.0.0.1:${PORT} in the browser under test. Ctrl-C to clean up.`));
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      server.close();
      if (!runs) console.log('\nNo page reported a result.');
      await finish();
      process.exit();
    });
  }
}
