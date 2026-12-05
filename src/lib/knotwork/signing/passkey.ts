// The browser's side of a signing passkey (plan PR #10, section 3, "The passkey flow"). Browser only: it calls
// navigator.credentials. The passkey is NOT a way to sign in (the template's sign-in and TOTP are unchanged) and the
// server verifies nothing about it: what it guards is a key. An authenticator that cannot give a PRF value is refused
// (Shane's answer 2: no recovery code, no server-held password); and no capability flag is trusted, only a real value
// that comes back and unwraps what was wrapped.
import { fromB64, prfSalt, toB64 } from './crypto';

type Bytes = Uint8Array<ArrayBuffer>;
export class PasskeyRefused extends Error {}

/** What to say when an authenticator returns no PRF value, naming what does work. */
export const NO_PRF = 'This passkey cannot hold a signing key (it returned no PRF value), so this device cannot sign. A phone\'s built-in passkey (iPhone, iPad or Android, also over the QR code) or a security key works. Nothing was saved.';

const idBytes = (userId: string): Bytes => {
  const hex = userId.replaceAll('-', '');
  return Uint8Array.from(hex.match(/.{2}/g) ?? [], (b) => parseInt(b, 16));
};
const asBytes = (v: BufferSource | undefined): Bytes | null => (v ? new Uint8Array(v instanceof ArrayBuffer ? v.slice(0) : v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer) : null);
const cancelled = (e: unknown) => new PasskeyRefused(e instanceof DOMException && e.name === 'NotAllowedError' ? 'The passkey prompt was dismissed or timed out. Nothing was saved.' : `The passkey could not be used (${e instanceof Error ? e.name : 'error'}). Nothing was saved.`);

export function supported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;
}

/** Makes a passkey on this device, asking for PRF. Returns its id and, if the authenticator gave one at creation, the PRF value. */
export async function createPasskey(user: { id: string; email: string; name: string }, exclude: string[]): Promise<{ credentialId: string; prf: Bytes | null }> {
  if (!supported()) throw new PasskeyRefused('This browser cannot make a passkey here.');
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        rp: { name: 'Knotwork' },
        user: { id: idBytes(user.id), name: user.email, displayName: user.name || user.email },
        challenge: crypto.getRandomValues(new Uint8Array(32)), // nothing verifies it: the passkey is not a sign-in
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
        excludeCredentials: exclude.map((id) => ({ type: 'public-key' as const, id: fromB64(id) })),
        extensions: { prf: { eval: { first: await prfSalt() } } },
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw cancelled(e);
  }
  if (!cred) throw new PasskeyRefused('No passkey was made.');
  return { credentialId: toB64(new Uint8Array(cred.rawId)), prf: asBytes(cred.getClientExtensionResults().prf?.results?.first) };
}

/** Asks one of these passkeys for its PRF value. Throws PasskeyRefused with NO_PRF when none comes back. */
export async function evaluate(credentialIds: string[]): Promise<{ credentialId: string; prf: Bytes }> {
  if (!supported()) throw new PasskeyRefused('This browser cannot use a passkey here.');
  let cred: PublicKeyCredential | null;
  try {
    cred = (await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        userVerification: 'required',
        allowCredentials: credentialIds.map((id) => ({ type: 'public-key' as const, id: fromB64(id) })),
        extensions: { prf: { eval: { first: await prfSalt() } } },
      },
    })) as PublicKeyCredential | null;
  } catch (e) {
    throw cancelled(e);
  }
  const prf = asBytes(cred?.getClientExtensionResults().prf?.results?.first);
  if (!cred || !prf) throw new PasskeyRefused(NO_PRF);
  return { credentialId: toB64(new Uint8Array(cred.rawId)), prf };
}
