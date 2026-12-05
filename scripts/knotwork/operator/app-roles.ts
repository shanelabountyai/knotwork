// Operator, once per database, as the OWNER, after `prisma migrate deploy` (and again after later migrations):
//   KNOTWORK_OWNER_URL=<owner url> KNOTWORK_APP_RW_PASSWORD=<32+ chars> KNOTWORK_APP_SYS_PASSWORD=<32+ chars> \
//     npx tsx scripts/knotwork/operator/app-roles.ts [--rotate] [--check]
// Makes app_rw (the app's DATABASE_URL) and app_sys (its DATABASE_URL_SYSTEM: BYPASSRLS, owns nothing), applies their
// grants, and checks that neither is something the app must not run as. --rotate changes both passwords.
// --check changes nothing: it only reports whether the two logins are fit to run as (no passwords needed).
// Then, in the app's environment: DATABASE_URL = app_rw through the pooler, DATABASE_URL_SYSTEM = app_sys through the
// pooler, RLS_MODE=enforce, and NO DIRECT_URL. The owner's URL stays with you (docs/knotwork/PRODUCTIONIZE.md).
import { appRoleProblems, connect, DEFAULT_ROLES, ensureAppRoles, RoleRefusal } from './app-roles-lib';

const flags = new Set(process.argv.slice(2));
const unknown = [...flags].filter((f) => !['--rotate', '--check'].includes(f));
let c: Awaited<ReturnType<typeof connect>> | undefined;
try {
  if (unknown.length) throw new RoleRefusal(`Unknown argument: ${unknown.join(' ')}`);
  const url = process.env.KNOTWORK_OWNER_URL;
  if (!url) throw new RoleRefusal('Set KNOTWORK_OWNER_URL to the database owner\'s connection string. Keep it in your shell, not in a file in the repository.');
  c = await connect(url);
  if (flags.has('--check')) {
    const problems = await appRoleProblems(c, DEFAULT_ROLES);
    if (problems.length) throw new RoleRefusal(`Not fit to run as:\n- ${problems.join('\n- ')}`);
    console.log(`${DEFAULT_ROLES.rw} and ${DEFAULT_ROLES.sys}: fit to run as (no superuser, no CREATEROLE, own nothing, members of nothing, no way round a trigger; only ${DEFAULT_ROLES.sys} crosses row-level security).`);
  } else {
    const [rw, sys] = [process.env.KNOTWORK_APP_RW_PASSWORD, process.env.KNOTWORK_APP_SYS_PASSWORD];
    if (!rw || !sys) throw new RoleRefusal('Set KNOTWORK_APP_RW_PASSWORD and KNOTWORK_APP_SYS_PASSWORD to the two passwords you chose (32 or more characters each; keep them in your password manager).');
    const r = await ensureAppRoles(c, { rw, sys }, { rotate: flags.has('--rotate') });
    console.log(`created: ${r.created.join(', ') || 'none'}; password changed: ${r.rotated.join(', ') || 'none'}; grants applied; both logins are fit to run as.`);
  }
} catch (e) {
  if (!(e instanceof RoleRefusal)) throw e;
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await c?.end();
}
