// Operator, once per database, as the OWNER (after `prisma migrate deploy`):
//   KNOTWORK_OWNER_URL=<owner url> KNOTWORK_PROVISIONER_PASSWORD=<32+ characters you chose> npx tsx scripts/knotwork/operator/roles.ts [--rotate]
// Makes knotwork_provisioner (LOGIN CREATEROLE) if it is absent and gives it what enrol, reset and sweep need. Run it
// again after a migration that adds to what they need; it is safe to repeat. --rotate changes the provisioner's
// password with ALTER ROLE (it is never re-created: that would lose its admin rights over every partner login).
// If the host refuses CREATEROLE on a SQL-made role (SPIKES.md, N1), skip this script and give enrol, reset and sweep
// the owner's URL instead.
import { args, main, ownerUrl } from './cli';
import { ensureProvisioner, OperatorRefusal, PROVISIONER } from './lib';

await main(ownerUrl, async (c) => {
  const { flags } = args([], ['rotate']);
  const password = process.env.KNOTWORK_PROVISIONER_PASSWORD;
  if (!password) throw new OperatorRefusal('Set KNOTWORK_PROVISIONER_PASSWORD to the password you chose for knotwork_provisioner (32 or more characters; keep it in your password manager).');
  const r = await ensureProvisioner(c, password, { rotate: flags.has('rotate') });
  console.log(`${PROVISIONER}: ${r.created ? 'created' : r.rotated ? 'password changed' : 'already there (password unchanged)'}; grants applied.`);
});
