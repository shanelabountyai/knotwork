// Spike N2 (plan section 7, step 2; section 6): may the owner create a BYPASSRLS login that owns nothing (the
// future `app_sys`), does it cross row-level security, and is it still bound by triggers it does not own?
//   SPIKE_OWNER_URL=<owner URL of a scratch database> node scripts/knotwork/spikes/n2-bypassrls.mjs
// The second half of N2 ("the enforce suite passes with it as the system URL") is a hand step in SPIKES.md.
import { asLogin, cleanup, connect, onCrash, ownerUrl, password, report, scratchOnly, tryQuery, version, where } from './lib.mjs';

const url = ownerUrl();
const owner = await connect(url);
const r = report('N2', `${where(url)}, Postgres ${await version(owner)}`);
await scratchOnly(owner, url);
onCrash(owner, 'N2');
await cleanup(owner);

const sysPw = password();
const rwPw = password();

const made = await tryQuery(owner, `CREATE ROLE kwspike_sys LOGIN BYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB PASSWORD '${sysPw}'`);
if (!r.check('N2.1 the owner creates a SQL login with BYPASSRLS', 'works', made)) {
  r.note('NO FALLBACK IS DECIDED: there is no app_sys on this host, so Q2\'s second half (no owner URL in the running app) cannot be met here as planned. That comes back to Shane (SPIKES.md, N2).');
  await cleanup(owner);
  await owner.end();
  r.done();
  process.exit();
}
await owner.query(`CREATE ROLE kwspike_rw LOGIN NOBYPASSRLS PASSWORD '${rwPw}'`);

// A table shaped like Knotwork's: an org column, forced row-level security, one policy on app.org_id, and a guard
// trigger. Both logins get the app's table grants and own nothing.
await owner.query(`
  CREATE SCHEMA kwspike;
  CREATE TABLE kwspike.thing (id int PRIMARY KEY, "orgId" text NOT NULL, frozen text NOT NULL DEFAULT 'a');
  ALTER TABLE kwspike.thing ENABLE ROW LEVEL SECURITY;
  ALTER TABLE kwspike.thing FORCE ROW LEVEL SECURITY;
  CREATE POLICY org_isolation ON kwspike.thing USING ("orgId" = current_setting('app.org_id', true));
  CREATE FUNCTION kwspike.guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, kwspike, pg_temp AS $$
  BEGIN
    IF NEW.frozen <> OLD.frozen THEN RAISE EXCEPTION 'kwspike: frozen' USING ERRCODE = 'check_violation'; END IF;
    RETURN NEW;
  END $$;
  CREATE TRIGGER thing_guard BEFORE UPDATE ON kwspike.thing FOR EACH ROW EXECUTE FUNCTION kwspike.guard();
  INSERT INTO kwspike.thing (id, "orgId") VALUES (1, 'org-a'), (2, 'org-b');
  GRANT USAGE ON SCHEMA kwspike TO kwspike_sys, kwspike_rw;
  GRANT SELECT, INSERT, UPDATE, DELETE ON kwspike.thing TO kwspike_sys, kwspike_rw;
`);

const sys = await connect(asLogin(url, 'kwspike_sys', sysPw));
const rw = await connect(asLogin(url, 'kwspike_rw', rwPw));

const count = async (c) => Number((await c.query('SELECT count(*) AS n FROM kwspike.thing')).rows[0].n);
r.fact('N2.2 the BYPASSRLS login sees rows of every org', (await count(sys)) === 2);
r.fact('N2.3 the control: a NOBYPASSRLS login with the same grants sees none without app.org_id', (await count(rw)) === 0);
const attrs = (await owner.query(`SELECT rolsuper, rolcreaterole, rolcreatedb, rolbypassrls FROM pg_roles WHERE rolname = 'kwspike_sys'`)).rows[0];
r.fact('N2.4 it is BYPASSRLS and nothing more', attrs.rolbypassrls && !attrs.rolsuper && !attrs.rolcreaterole && !attrs.rolcreatedb, JSON.stringify(attrs));
const owned = Number((await owner.query(`SELECT (SELECT count(*) FROM pg_class c JOIN pg_roles o ON o.oid = c.relowner WHERE o.rolname = 'kwspike_sys') + (SELECT count(*) FROM pg_proc p JOIN pg_roles o ON o.oid = p.proowner WHERE o.rolname = 'kwspike_sys') AS n`)).rows[0].n);
r.fact('N2.5 it owns no table and no function', owned === 0, `owns ${owned}`);
const memberOf = (await owner.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'kwspike_sys'`)).rows.map((x) => x.rolname);
r.fact('N2.6 it is a member of no other role (not the owner, not neon_superuser)', memberOf.length === 0, `member of: ${memberOf.join(', ') || 'nothing'}`);

// The point of app_sys: a guard binds it exactly as it binds the app login.
r.check('N2.7 the guard trigger refuses the BYPASSRLS login', 'refused', await tryQuery(sys, `UPDATE kwspike.thing SET frozen = 'b' WHERE id = 1`));
r.check('N2.8 it cannot disable the trigger', 'refused', await tryQuery(sys, 'ALTER TABLE kwspike.thing DISABLE TRIGGER thing_guard'));
r.check('N2.9 it cannot replace the guard function', 'refused', await tryQuery(sys, `CREATE OR REPLACE FUNCTION kwspike.guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$`));
r.check('N2.10 it cannot switch row-level security off', 'refused', await tryQuery(sys, 'ALTER TABLE kwspike.thing DISABLE ROW LEVEL SECURITY'));
r.check('N2.11 it cannot create a role', 'refused', await tryQuery(sys, `CREATE ROLE kwspike_x LOGIN PASSWORD '${password()}'`));
r.check('N2.12 it cannot change the other login', 'refused', await tryQuery(sys, `ALTER ROLE kwspike_rw PASSWORD '${password()}'`));
r.check('N2.13 it cannot session_replication_role = replica (which would skip triggers)', 'refused', await tryQuery(sys, `SET session_replication_role = 'replica'`));
r.check('N2.14 an ordinary write still works', 'works', await tryQuery(sys, `UPDATE kwspike.thing SET "orgId" = "orgId" WHERE id = 1`));

await sys.end();
await rw.end();
await cleanup(owner);
await owner.end();
r.done();
