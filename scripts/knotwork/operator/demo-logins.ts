// Operator, where a demo is seeded (DEMO_MODE=1), after `seed:couple`:
//   KNOTWORK_PROVISIONER_URL=<url> npx tsx scripts/knotwork/operator/demo-logins.ts
// Makes the demo partners' logins, whose passwords are PUBLIC (owner decision Q7), each pointed at its own demo
// workspace only. Locally `npm run seed:couple` does this itself (it has the owner's URL as DIRECT_URL there).
import { COUPLE, LIFE_COUPLE } from '../seed-couple';
import { main, provisionerUrl } from './cli';
import { ensureDemoLogins } from './lib';

await main(provisionerUrl, async (c) => {
  for (const slug of [COUPLE.slug, LIFE_COUPLE.slug]) {
    const r = await ensureDemoLogins(c, slug);
    if (r.warning) console.log(r.warning);
    console.log(`Demo logins ready for /o/${slug}: ${r.roles.length}, good for that workspace only.`);
  }
});
