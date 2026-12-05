// Operator, by hand: a partner has lost every enrolled passkey (Shane's Q4: operator only), or is being replaced.
//   KNOTWORK_PROVISIONER_URL=<url> npx tsx scripts/knotwork/operator/reset.ts --email <partner's email>
//       changes nothing: says which account, login and workspaces that email leads to
//   ... reset.ts --email <partner's email> --confirm <the login it named>
// Drops the login (the old password stops working at once), deletes its mapping rows, its wrapped passwords, its
// enrolment and any unused signatures, and writes an audit line. The partner then enrols again from the start, with a
// new passkey, a new password and a new fingerprint check. Nothing the app's logins hold can do this.
import { args, main, need, provisionerUrl } from './cli';
import { reset } from './lib';

await main(provisionerUrl, async (c) => {
  const { values } = args(['email', 'confirm']);
  const r = await reset(c, { email: need(values, 'email'), confirm: values.confirm });
  console.log(`Reset: ${r.role} ${r.dropped ? 'dropped' : 'did not exist'}; ${r.workspaces} workspace mapping(s) and ${r.credentials} wrapped password(s) removed.`);
});
