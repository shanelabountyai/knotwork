// Operator, by hand, once per partner (Shane's answer 1), AFTER the partner has read you their 16-character
// fingerprint over a channel you trust (a call, in person: not the app, not email from the app):
//   KNOTWORK_PROVISIONER_URL=<url> KNOTWORK_OPERATOR_KEY_FILE=<private key file> \
//     npx tsx scripts/knotwork/operator/enrol.ts --email <partner's email> --workspace <slug> --fingerprint "<what they read out>"
// --dev-key         local database only: open with the public development key
// It opens the sealed password with your private key, refuses unless the fingerprint you typed is the one for THAT
// person, THAT workspace and that password (so a re-pointed email or address is caught) and the person is an owner
// of the workspace, counts the roles (warns from 400, refuses at 490: answer 4), creates the
// login and its mapping row, and writes an audit line. It never prints the password.
import { args, main, need, operatorKey, provisionerUrl } from './cli';
import { enrol } from './lib';

await main(provisionerUrl, async (c, url) => {
  const { values, flags } = args(['email', 'workspace', 'fingerprint'], ['dev-key']);
  const r = await enrol(c, { email: need(values, 'email'), orgSlug: need(values, 'workspace'), fingerprint: need(values, 'fingerprint'), operatorKey: await operatorKey(url, flags.has('dev-key')) });
  if (r.warning) console.log(r.warning);
  console.log(`Enrolled: ${r.role} created, for account ${r.userId} in workspace ${r.orgId} ("${r.orgName}").`);
});
