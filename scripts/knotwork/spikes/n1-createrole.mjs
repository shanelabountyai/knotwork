// Spike N1 (plan section 7, step 2): may a SQL-created role hold CREATEROLE, and can it create, alter and drop a
// partner login IN ROLE the partner group, and nothing else?
//   SPIKE_OWNER_URL=<owner URL of a scratch database> node scripts/knotwork/spikes/n1-createrole.mjs
// What a result means, and what the build does on each outcome: docs/knotwork/SPIKES.md.
import { asLogin, cleanup, connect, onCrash, ownerUrl, password, report, scratchOnly, tryConnect, tryQuery, tryQueryRolledBack, version, where } from './lib.mjs';

const url = ownerUrl();
const owner = await connect(url);
const r = report('N1', `${where(url)}, Postgres ${await version(owner)}`);
await scratchOnly(owner, url);
onCrash(owner, 'N1');
await cleanup(owner);

const ownerName = (await owner.query('SELECT session_user AS u')).rows[0].u;
const provPw = password();
const appPw = password();
const k1 = password();
const k2 = password();

// The owner sets the stage, in SQL only (never the Neon console or API: roles made there join neon_superuser).
await owner.query('CREATE ROLE kwspike_partner NOLOGIN');
await owner.query('CREATE ROLE kwspike_other_group NOLOGIN'); // a group the provisioner gets NO admin option on
await owner.query(`CREATE ROLE kwspike_app_rw LOGIN NOBYPASSRLS PASSWORD '${appPw}'`); // stands in for the app's login

// THE question: is CREATEROLE accepted on a role made in SQL?
const createrole = await tryQuery(owner, `CREATE ROLE kwspike_provisioner LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS PASSWORD '${provPw}'`);
if (!r.check('N1.1 the owner creates a SQL role with CREATEROLE', 'works', createrole)) {
  r.note('FALLBACK (plan section 3): the operator scripts run as the owner role instead of knotwork_provisioner.');
  await cleanup(owner);
  await owner.end();
  r.done();
  process.exit();
}
r.check('N1.2 the owner grants the partner group WITH ADMIN OPTION', 'works', await tryQuery(owner, 'GRANT kwspike_partner TO kwspike_provisioner WITH ADMIN OPTION'));
r.check('N1.3 the provisioner can log in', 'works', await tryConnect(asLogin(url, 'kwspike_provisioner', provPw)));
// On a host that adds SQL-made roles to a group of its own, the provisioner could hold more than the plan gives it.
const provAttrs = (await owner.query(`SELECT rolsuper, rolbypassrls, rolcreatedb, rolreplication FROM pg_roles WHERE rolname = 'kwspike_provisioner'`)).rows[0];
r.fact('N1.3a the provisioner is CREATEROLE and nothing more', !provAttrs.rolsuper && !provAttrs.rolbypassrls && !provAttrs.rolcreatedb && !provAttrs.rolreplication, JSON.stringify(provAttrs));
const provGroups = (await owner.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'kwspike_provisioner' ORDER BY 1`)).rows.map((x) => x.rolname);
r.fact('N1.3b the provisioner is a member of the partner group and of nothing else', provGroups.join(',') === 'kwspike_partner', `member of: ${provGroups.join(', ') || 'nothing'}`);

const prov = await connect(asLogin(url, 'kwspike_provisioner', provPw));
const partner = (pw) => `LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 2 PASSWORD '${pw}'`;

r.check('N1.4 the provisioner creates a partner login IN ROLE the partner group', 'works', await tryQuery(prov, `CREATE ROLE kwspike_p1 ${partner(k1)} IN ROLE kwspike_partner`));
r.check('N1.5 without the admin option, IN ROLE is refused (Postgres 16+)', 'refused', await tryQuery(prov, `CREATE ROLE kwspike_p2 ${partner(k1)} IN ROLE kwspike_other_group`));
r.check('N1.6 the partner logs in with its password', 'works', await tryConnect(asLogin(url, 'kwspike_p1', k1)));
r.check('N1.7 a wrong password is refused', 'refused', await tryConnect(asLogin(url, 'kwspike_p1', k2)));
r.check('N1.8 the provisioner sets a statement_timeout on the partner', 'works', await tryQuery(prov, `ALTER ROLE kwspike_p1 SET statement_timeout = '5s'`));
r.check('N1.9 the provisioner resets the partner password', 'works', await tryQuery(prov, `ALTER ROLE kwspike_p1 PASSWORD '${k2}'`));
r.check('N1.10 the old password no longer logs in', 'refused', await tryConnect(asLogin(url, 'kwspike_p1', k1)));
r.check('N1.11 the new password logs in', 'works', await tryConnect(asLogin(url, 'kwspike_p1', k2)));

// What the provisioner must NOT reach.
r.check('N1.12 the provisioner cannot change the app login', 'refused', await tryQuery(prov, `ALTER ROLE kwspike_app_rw PASSWORD '${password()}'`));
r.check('N1.13 the provisioner cannot drop the app login', 'refused', await tryQuery(prov, 'DROP ROLE kwspike_app_rw'));
// Rolled back whatever happens: if the host DID let this through, the owner's password must not really change.
r.check('N1.14 the provisioner cannot change the owner', 'refused', await tryQueryRolledBack(prov, `ALTER ROLE "${ownerName}" PASSWORD '${password()}'`));
r.check('N1.15 the provisioner cannot make a BYPASSRLS role', 'refused', await tryQuery(prov, `CREATE ROLE kwspike_p3 LOGIN BYPASSRLS PASSWORD '${password()}'`));
r.check('N1.16 the provisioner cannot make a superuser', 'refused', await tryQuery(prov, `CREATE ROLE kwspike_p4 LOGIN SUPERUSER PASSWORD '${password()}'`));
r.check('N1.17 the provisioner cannot become the app login', 'refused', await tryQuery(prov, 'SET ROLE kwspike_app_rw'));

// What a partner login must not do to itself or others.
const p1 = await connect(asLogin(url, 'kwspike_p1', k2));
r.check('N1.18 a partner cannot create a role', 'refused', await tryQuery(p1, `CREATE ROLE kwspike_p5 LOGIN PASSWORD '${password()}'`));
r.check('N1.19 a partner cannot become the app login', 'refused', await tryQuery(p1, 'SET ROLE kwspike_app_rw'));
r.check('N1.20 a partner cannot SET SESSION AUTHORIZATION', 'refused', await tryQuery(p1, 'SET SESSION AUTHORIZATION kwspike_app_rw'));
const attrs = (await owner.query(`SELECT rolsuper, rolcreaterole, rolbypassrls, rolconnlimit FROM pg_roles WHERE rolname = 'kwspike_p1'`)).rows[0];
r.fact('N1.21 the partner has no superuser, CREATEROLE or BYPASSRLS, and CONNECTION LIMIT 2', !attrs.rolsuper && !attrs.rolcreaterole && !attrs.rolbypassrls && attrs.rolconnlimit === 2, JSON.stringify(attrs));
const memberships = (await owner.query(`SELECT r.rolname FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE u.rolname = 'kwspike_p1' ORDER BY 1`)).rows.map((x) => x.rolname);
r.fact('N1.22 the partner is a member of the partner group and of nothing else', memberships.join(',') === 'kwspike_partner', `member of: ${memberships.join(', ') || 'nothing'}`);
await p1.end();

r.check('N1.23 the provisioner drops the partner login', 'works', await tryQuery(prov, 'DROP ROLE kwspike_p1'));
r.check('N1.24 a dropped login cannot connect', 'refused', await tryConnect(asLogin(url, 'kwspike_p1', k2)));
const rotated = password();
r.check('N1.25 the provisioner rotates its own password without being re-created', 'works', await tryQuery(prov, `ALTER ROLE kwspike_provisioner PASSWORD '${rotated}'`));
r.check('N1.26 and logs in with the new one', 'works', await tryConnect(asLogin(url, 'kwspike_provisioner', rotated)));

await prov.end();
await cleanup(owner);
await owner.end();
r.done();
