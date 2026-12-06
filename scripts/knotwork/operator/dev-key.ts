// THE DEVELOPMENT OPERATOR KEY. PUBLIC ON PURPOSE, like the demo TOTP seed: its private half is derived from the
// sentence below, so anyone can open what is sealed to it. It exists so that local development, the tests and CI can
// run the real enrolment (seal in the browser, open in the operator's script) with no secret anywhere.
// It is offered only where the localhost-only relay is allowed (src/lib/knotwork/signing/relay-guard.ts) and
// enrol.ts takes it only for a local database. A real deployment uses the key keygen.ts makes.
import { createECDH, createHash } from 'node:crypto';
import { importOperatorPrivateKey, toB64 } from '@/lib/knotwork/signing/crypto';

export const DEV_KEY_SENTENCE = 'knotwork DEV operator key: public, local development and CI only, never for a real partner';

export function devOperatorJwk(): JsonWebKey & { publicKey: string } {
  const d = createHash('sha256').update(DEV_KEY_SENTENCE).digest();
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey(); // 0x04, x (32 bytes), y (32 bytes)
  return { kty: 'EC', crv: 'P-256', d: toB64(d), x: toB64(pub.subarray(1, 33)), y: toB64(pub.subarray(33, 65)), publicKey: toB64(pub) };
}
export const devOperatorKey = () => {
  const { publicKey: _publicKey, ...jwk } = devOperatorJwk();
  void _publicKey;
  return importOperatorPrivateKey(jwk);
};
