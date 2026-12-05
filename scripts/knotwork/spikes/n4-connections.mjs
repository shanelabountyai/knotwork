// Spike N4 (plan section 7, step 2): how long a per-role connection lingers after an HTTP query; what happens at
// CONNECTION LIMIT; the round trip warm and after scale-to-zero.
//
//   npm i --no-save @neondatabase/serverless@1.2.2
//   SPIKE_OWNER_URL=<owner URL of a scratch Neon branch> node scripts/knotwork/spikes/n4-connections.mjs
//       warm round trips, the connection limit, then how long the login's connection stays open (polls every 5 s,
//       up to SPIKE_LINGER_SECONDS, default 600)
//   SPIKE_OWNER_URL=... node scripts/knotwork/spikes/n4-connections.mjs --cold
//       run this only after the Neon console shows the compute as suspended; it times the first query
//   --direct   the connection-limit part only, over ordinary connections (the only form that runs locally;
//              it says nothing about Neon's HTTP endpoint or its pooler)
//
// This spike MEASURES; it has no pass or fail except "it ran". What to write down: docs/knotwork/SPIKES.md.
import { asLogin, cleanup, connect, isLocal, onCrash, ownerUrl, password, scratchOnly, tryQuery, version, where } from './lib.mjs';

const url = ownerUrl();
const direct = process.argv.includes('--direct');
const cold = process.argv.includes('--cold');
const LINGER = Number(process.env.SPIKE_LINGER_SECONDS ?? 600);
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const stats = (ms) => { const s = [...ms].sort((a, b) => a - b); return `min ${s[0]} ms, median ${s[Math.floor(s.length / 2)]} ms, max ${s[s.length - 1]} ms (n=${s.length})`; };

async function driver() {
  try {
    return (await import('@neondatabase/serverless')).neon;
  } catch {
    console.error('The driver is not installed. Run:  npm i --no-save @neondatabase/serverless@1.2.2');
    process.exit(2);
  }
}

if (cold) {
  // No ordinary connection is opened first: that would wake the compute before the measurement.
  const sql = (await driver())(url);
  const t0 = Date.now();
  await sql.query('SELECT 1');
  console.log(`N4.cold first HTTP query after suspension: ${Date.now() - t0} ms`);
  const warm = [];
  for (let i = 0; i < 5; i++) { const t = Date.now(); await sql.query('SELECT 1'); warm.push(Date.now() - t); }
  console.log(`N4.cold the next five: ${stats(warm)}`);
  console.log('NOTE  timed from Node as the owner login, not from a browser as a partner login: a first look at the wake time only.');
  console.log('NOTE  this is only a cold start if the console showed the compute suspended before you ran it.');
  process.exit(0);
}

const neon = direct ? null : await driver(); // before anything is created: a missing driver must leave nothing behind
const owner = await connect(url);
console.log(`N4 on ${where(url)}, Postgres ${await version(owner)}${direct ? ' (direct connections only)' : ''}`);
await scratchOnly(owner, url);
onCrash(owner, 'N4');
await cleanup(owner);
const pw = password();
await owner.query(`CREATE ROLE kwspike_n4 LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${pw}'`);
const roleUrl = asLogin(url, 'kwspike_n4', pw);
const open = async () => (await owner.query(`SELECT count(*)::int AS n, coalesce(string_agg(DISTINCT state, ','), '') AS states, coalesce(string_agg(DISTINCT application_name, ','), '') AS apps FROM pg_stat_activity WHERE usename = 'kwspike_n4'`)).rows[0];

if (direct) {
  const a = await connect(roleUrl);
  const b = await connect(roleUrl);
  let third = 'connected';
  try { const c = await connect(roleUrl); await c.end(); } catch (e) { third = `refused: ${e.message}`; }
  console.log(`N4.direct with CONNECTION LIMIT 2 and two connections open, a third is: ${third}`);
  await a.end();
  await b.end();
  let after = 'connected';
  try { const c = await connect(roleUrl); await c.end(); } catch (e) { after = `refused: ${e.message}`; }
  console.log(`N4.direct after closing them, a new one is: ${after}`);
} else {
  if (isLocal(url)) console.log('NOTE  a local Postgres has no HTTPS SQL endpoint; the HTTP parts below will fail. Use --direct locally.');
  const sql = neon(roleUrl);
  try {
  // 1. Warm round trips.
  const first = Date.now();
  await sql.query('SELECT 1');
  console.log(`N4.1 first HTTP query as the login: ${Date.now() - first} ms`);
  const ms = [];
  for (let i = 0; i < 20; i++) { const t = Date.now(); await sql.query('SELECT 1'); ms.push(Date.now() - t); }
  console.log(`N4.2 twenty warm HTTP queries, one after another: ${stats(ms)}`);
  const seen = await open();
  console.log(`N4.3 right after: ${seen.n} server connection(s) open as the login (states: ${seen.states || 'none'}; application_name: ${seen.apps || 'none'})`);

  // 2. At the connection limit: six statements at once, each holding its connection for three seconds.
  let peak = 0;
  const watch = setInterval(() => { open().then((o) => { peak = Math.max(peak, o.n); }, () => {}); }, 250);
  const t = Date.now();
  const six = await Promise.all(Array.from({ length: 6 }, () => tryQuery({ query: (q) => sql.query(q) }, 'SELECT pg_sleep(3)')));
  clearInterval(watch);
  const refused = six.filter((x) => x !== null).map((x) => `${x.code ? `[${x.code}] ` : ''}${x.message}`);
  console.log(`N4.4 six HTTP queries at once (CONNECTION LIMIT 2): ${6 - refused.length} worked, ${refused.length} refused, in ${Date.now() - t} ms; most connections seen at once: ${peak}`);
  [...new Set(refused)].forEach((m) => console.log(`      not completed: ${m}`));
  console.log('      (about 3 s total = they ran side by side; about 9 s = they queued two at a time)');

  // 3. How long the login's connection lingers with nothing using it.
  console.log(`N4.5 watching how long the login's connection stays open (up to ${LINGER} s) ...`);
  const start = Date.now();
  let gone = null;
  while ((Date.now() - start) / 1000 < LINGER) {
    if ((await open()).n === 0) { gone = Math.round((Date.now() - start) / 1000); break; }
    await sleep(5000);
  }
  console.log(gone === null ? `N4.5 still open after ${LINGER} s (${(await open()).n} connection(s))` : `N4.5 no connection left as the login after about ${gone} s (5 s steps)`);
  console.log('NOTE  the owner connection this script polls with keeps the compute awake; scale-to-zero is measured by --cold.');
  } catch (e) {
    console.log(`N4 STOPPED: the HTTP query failed: ${String(e.message ?? e).split('\n')[0]}`);
    process.exitCode = 1;
  }
}
await cleanup(owner);
await owner.end();
