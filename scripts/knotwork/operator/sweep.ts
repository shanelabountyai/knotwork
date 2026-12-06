// Operator, now and then: logins left behind by a deleted workspace or account (the app cannot drop a role).
//   KNOTWORK_PROVISIONER_URL=<url> npx tsx scripts/knotwork/operator/sweep.ts            lists; changes nothing
//   KNOTWORK_PROVISIONER_URL=<url> npx tsx scripts/knotwork/operator/sweep.ts --apply    removes the stale rows and drops logins left with none
// Until it runs, such a login can still connect and do nothing, and still counts toward the host's 500 roles.
import { args, main, provisionerUrl } from './cli';
import { countRoles, sweep } from './lib';

await main(provisionerUrl, async (c) => {
  const { flags } = args([], ['apply']);
  const r = await sweep(c, { apply: flags.has('apply') });
  for (const s of r.stale) console.log(`stale: ${s.role} for workspace ${s.orgId} (${[s.userGone && 'account gone', s.orgGone && 'workspace gone'].filter(Boolean).join(', ')})`);
  for (const role of r.dropped) console.log(`dropped: ${role}`);
  for (const role of r.unmapped) console.log(`no mapping in this database (not touched): ${role}`);
  console.log(`${r.stale.length} stale mapping row(s)${flags.has('apply') ? ' removed' : ' (run with --apply to remove them)'}; ${r.dropped.length} login(s) dropped; ${await countRoles(c)} roles on this server.`);
});
