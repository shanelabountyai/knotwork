// Operator, ONCE, on your own machine, before the first real partner enrols:
//   npx tsx scripts/knotwork/operator/keygen.ts <path to a new file OUTSIDE the repository>
// Writes the operator's PRIVATE enrolment key to that file (readable by you only) and prints the PUBLIC key. Paste
// the printed line into src/lib/knotwork/signing/operator-key.ts as OPERATOR_PUBLIC_KEY, in a commit of its own.
// Keep the private file in your password manager; it never goes in the repository, the app or CI. Losing it loses
// nothing already enrolled (it only opens enrolments still waiting); make a new one and commit the new public key.
import { existsSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { toB64 } from '@/lib/knotwork/signing/crypto';

const target = process.argv[2];
if (!target) {
  console.error('Give the path of a new file outside the repository for the private key.');
  process.exit(1);
}
const path = resolve(target);
if (!relative(process.cwd(), path).startsWith('..')) {
  console.error('Refusing: that path is inside the repository. The private key must never be committed.');
  process.exit(1);
}
if (existsSync(path)) {
  console.error('Refusing: that file exists. Choose a new path.');
  process.exit(1);
}
const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
writeFileSync(path, JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey)), { mode: 0o600, flag: 'wx' });
console.log(`Private key written to ${path} (keep it; never commit it).`);
console.log('Paste this as OPERATOR_PUBLIC_KEY:');
console.log(`export const OPERATOR_PUBLIC_KEY: string | null = '${toB64(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))}';`);
