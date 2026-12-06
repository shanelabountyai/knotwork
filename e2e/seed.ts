import { execSync } from 'node:child_process';

/**
 * `npm run seed:couple:test` in a child process. The seed makes the demo partners' signing logins with the
 * provisioner's or the owner's URL; where the app's logins are not the owner (CI's shipped leg, DIRECT_URL empty) this
 * hands it the owner's, as the operator would (D-264). Only the seed's process gets it, never the app server's.
 */
export function seedCouple() {
  const operator = process.env.TEST_OWNER_URL && !process.env.KNOTWORK_PROVISIONER_URL ? { KNOTWORK_PROVISIONER_URL: process.env.TEST_OWNER_URL } : {};
  execSync('npm run seed:couple:test', { env: { ...process.env, ...operator } });
}
