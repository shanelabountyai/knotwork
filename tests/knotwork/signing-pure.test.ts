import { describe, expect, it } from 'vitest';
import { fingerprintOf, fromB64, importOperatorPrivateKey, isOperatorPublicKey, isPassword, newKey, openSealed, passwordOf, prfSalt, sealToOperator, spoken, toB64, unwrapKey, wrapKey } from '@/lib/knotwork/signing/crypto';
import { DEV_OPERATOR_PUBLIC_KEY, enrolmentKey, OPERATOR_PUBLIC_KEY } from '@/lib/knotwork/signing/operator-key';
import { relayAllowed, servedLocally } from '@/lib/knotwork/signing/relay-guard';
import { relay } from '@/lib/knotwork/signing/relay';
import { refusal, signRoute } from '@/lib/knotwork/signing/sign';
import { DEMO_PARTNER_PASSWORDS, MAX_AUTHENTICATORS, partnerRoleName, SIGN_ACTIONS } from '@/lib/knotwork/signing/roles';
import { isCredentialId, isSealedKey, isWrappedKey } from '@/lib/knotwork/signing/store';
import { DEV_KEY_SENTENCE, devOperatorJwk, devOperatorKey } from '../../scripts/knotwork/operator/dev-key';

// The parts of a partner's signing login that need no database and no browser (plan PR #10, step 4): the key handling
// the page, the operator's scripts and the tests share; and the guard on the localhost-only relay (Shane's answer 3).
const prf = () => crypto.getRandomValues(new Uint8Array(32));
const USER = '7b0e5d0c-1f0a-4c57-9d3e-2f6f5f8f0a11';

describe('the key a passkey guards', () => {
  it('the password is 64 lowercase hex characters of 32 random bytes, and the fingerprint is 16 of its hash', async () => {
    const k = newKey();
    expect(k).toHaveLength(32);
    expect(isPassword(passwordOf(k))).toBe(true);
    expect(passwordOf(newKey())).not.toBe(passwordOf(k));
    const ORG = '11111111-2222-4333-8444-555555555555';
    const fp = await fingerprintOf(k, USER, ORG);
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect(await fingerprintOf(k, USER.toUpperCase(), ORG)).toBe(fp);
    // It covers the person and the workspace as well as the password: change any one and it is another fingerprint.
    expect(await fingerprintOf(k, USER, USER)).not.toBe(fp);
    expect(await fingerprintOf(k, ORG, ORG)).not.toBe(fp);
    expect(await fingerprintOf(newKey(), USER, ORG)).not.toBe(fp);
    expect(passwordOf(k)).not.toContain(fp); // a hash of it, not a piece of it
    expect(spoken('0123456789abcdef')).toBe('0123 4567 89ab cdef');
  });
  it('wrapped under one PRF value, it unwraps under that value and under no other', async () => {
    const [k, mine, other] = [newKey(), prf(), prf()];
    const wrapped = await wrapKey(mine, k);
    expect(isWrappedKey(wrapped)).toBe(true);
    expect(passwordOf((await unwrapKey(mine, wrapped))!)).toBe(passwordOf(k));
    expect(await unwrapKey(other, wrapped)).toBeNull(); // AES-GCM fails loudly on a wrong key
    expect(await wrapKey(mine, k)).not.toBe(wrapped); // a fresh iv each time
    const bytes = fromB64(wrapped);
    bytes[20] = bytes[20]! ^ 1;
    expect(await unwrapKey(mine, toB64(bytes))).toBeNull(); // nor an altered one
    expect(await unwrapKey(mine, 'not base64 !')).toBeNull();
    expect(wrapped).not.toContain(passwordOf(k));
  });
  it('the salt asked of every passkey is fixed', async () => {
    expect(toB64(await prfSalt())).toBe(toB64(await prfSalt()));
    expect(await prfSalt()).toHaveLength(32);
  });
});

describe('sealed to the operator (Shane\'s answer 1)', () => {
  it('only the operator\'s private key opens it, only for the person it was sealed for, and not if altered', async () => {
    const operator = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const stranger = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = toB64(new Uint8Array(await crypto.subtle.exportKey('raw', operator.publicKey)));
    expect(await isOperatorPublicKey(publicKey)).toBe(true);
    const k = newKey();
    const sealed = await sealToOperator(publicKey, k, USER);
    expect(isSealedKey(sealed)).toBe(true);
    expect(passwordOf((await openSealed(operator.privateKey, sealed, USER))!)).toBe(passwordOf(k));
    expect(passwordOf((await openSealed(operator.privateKey, sealed, USER.toUpperCase()))!)).toBe(passwordOf(k));
    expect(await openSealed(stranger.privateKey, sealed, USER)).toBeNull();
    expect(await openSealed(operator.privateKey, sealed, 'aaaaaaaa-1f0a-4c57-9d3e-2f6f5f8f0a11')).toBeNull(); // filed under another name
    const bytes = fromB64(sealed);
    bytes[100] = bytes[100]! ^ 1;
    expect(await openSealed(operator.privateKey, toB64(bytes), USER)).toBeNull();
    expect(await sealToOperator(publicKey, k, USER)).not.toBe(sealed);
    await expect(sealToOperator('AAAA', k, USER)).rejects.toThrow(); // not a point on the curve
  });
  it('the development key is public on purpose, is exactly its published derivation, and is never the real key', async () => {
    const jwk = devOperatorJwk();
    expect(jwk.publicKey).toBe(DEV_OPERATOR_PUBLIC_KEY);
    expect(DEV_KEY_SENTENCE).toMatch(/public, local development and CI only, never for a real partner/);
    const k = newKey();
    expect(passwordOf((await openSealed(await devOperatorKey(), await sealToOperator(DEV_OPERATOR_PUBLIC_KEY, k, USER), USER))!)).toBe(passwordOf(k));
    expect(OPERATOR_PUBLIC_KEY).not.toBe(DEV_OPERATOR_PUBLIC_KEY);
    if (OPERATOR_PUBLIC_KEY !== null) expect(await isOperatorPublicKey(OPERATOR_PUBLIC_KEY)).toBe(true);
    const round = await importOperatorPrivateKey({ kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x, y: jwk.y });
    expect(round.type).toBe('private');
    expect(round.extractable).toBe(false);
  });
  it('which key an enrolment is sealed to: the dev key only where the relay is allowed; otherwise the real one, or closed', () => {
    expect(enrolmentKey(true, null)).toEqual({ mode: 'dev', publicKey: DEV_OPERATOR_PUBLIC_KEY });
    expect(enrolmentKey(false, null)).toEqual({ mode: 'closed' });
    expect(enrolmentKey(false, 'REAL')).toEqual({ mode: 'operator', publicKey: 'REAL' });
    expect(enrolmentKey(false)).toEqual(OPERATOR_PUBLIC_KEY ? { mode: 'operator', publicKey: OPERATOR_PUBLIC_KEY } : { mode: 'closed' });
  });
});

describe('the localhost-only relay (Shane\'s answer 3): the database host is literally localhost or 127.0.0.1, and VERCEL is unset', () => {
  const local = 'postgresql://app:pw@localhost:5432/knotwork';
  it('answers for the two literal local hosts', () => {
    expect(relayAllowed(local, {})).toBe(true);
    expect(relayAllowed('postgresql://app:pw@127.0.0.1:5432/knotwork?connection_limit=8', {})).toBe(true);
    expect(relayAllowed('postgres://app@localhost/knotwork', { NODE_ENV: 'production' })).toBe(true); // CI serves a production build on localhost
  });
  it.each([
    ['a Neon host', 'postgresql://app:pw@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb?sslmode=require'],
    ['a Neon pooler host', 'postgresql://app:pw@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/neondb'],
    ['any other cloud host, which the template\'s local-guard does not know', 'postgresql://app:pw@db.example-host.com:5432/knotwork'],
    ['a private network address', 'postgresql://app:pw@10.0.0.5:5432/knotwork'],
    ['another loopback address', 'postgresql://app:pw@127.0.0.2:5432/knotwork'],
    ['IPv6 loopback', 'postgresql://app:pw@[::1]:5432/knotwork'],
    ['0.0.0.0', 'postgresql://app:pw@0.0.0.0:5432/knotwork'],
    ['a name that starts with localhost', 'postgresql://app:pw@localhost.example.com:5432/knotwork'],
    ['a name that ends with localhost', 'postgresql://app:pw@evil-localhost:5432/knotwork'],
    ['a subdomain of localhost', 'postgresql://app:pw@db.localhost:5432/knotwork'],
    ['localhost as the user name of another host', 'postgresql://localhost@db.example-host.com:5432/knotwork'],
    ['localhost as the password of another host', 'postgresql://app:localhost@db.example-host.com/knotwork'],
    ['localhost as the database name of another host', 'postgresql://app:pw@db.example-host.com/localhost'],
    ['a host= parameter, which the driver would use instead', 'postgresql://app:pw@localhost:5432/knotwork?host=db.example-host.com'],
    ['a hostaddr= parameter', 'postgresql://app:pw@localhost:5432/knotwork?hostaddr=10.0.0.5'],
    ['a port= parameter', 'postgresql://app:pw@localhost:5432/knotwork?port=6543'],
    ['a service= parameter', 'postgresql://app:pw@localhost:5432/knotwork?service=elsewhere'],
    ['a socket path with no host', 'postgresql:///knotwork?host=/var/run/postgresql'],
    ['another scheme', 'https://localhost:5432/knotwork'],
    ['not a URL', 'localhost'],
    ['empty', ''],
  ])('refuses %s', (_name, url) => {
    expect(relayAllowed(url, {})).toBe(false);
  });
  it('refuses an unset URL', () => {
    expect(relayAllowed(undefined, {})).toBe(false);
  });
  it.each([{ VERCEL: '1' }, { VERCEL: 'true' }, { VERCEL: '0' }, { VERCEL_ENV: 'preview' }, { VERCEL_ENV: 'production' }, { VERCEL: '1', VERCEL_ENV: 'development' }])('refuses under %o, even with a local database host', (e) => {
    expect(relayAllowed(local, e)).toBe(false);
    expect(relayAllowed('postgresql://app:pw@127.0.0.1:5432/knotwork', e)).toBe(false);
  });
  it('and the request itself must be addressed to localhost', () => {
    for (const h of ['localhost', 'localhost:8400', '127.0.0.1:8400', 'LOCALHOST:3000']) expect(servedLocally(h), h).toBe(true);
    for (const h of ['knotwork.example', 'localhost.example.com', '127.0.0.2', '[::1]:8400', '', null, undefined]) expect(servedLocally(h), String(h)).toBe(false);
  });
  it('where it is refused, the relay is a 404 and the request body (the password) is never read', async () => {
    let read = 0;
    const body = async () => {
      read++;
      return { op: 'check', password: 'a'.repeat(64) };
    };
    const who = { userId: USER, orgId: USER, isPartner: true, host: 'localhost:8400' };
    expect(await relay('postgresql://app:pw@ep-cool-name-123456.us-east-2.aws.neon.tech/neondb', {}, who, body)).toEqual({ status: 404 });
    expect(await relay(local, { VERCEL: '1' }, who, body)).toEqual({ status: 404 });
    expect(await relay(undefined, {}, who, body)).toEqual({ status: 404 });
    expect(await relay(local, {}, { ...who, isPartner: false }, body)).toEqual({ status: 404 }); // a helper has no login to relay
    for (const host of ['knotwork.example', 'localhost.example.com', 'evil-localhost', '10.0.0.5:8400', '', null]) expect(await relay(local, {}, { ...who, host }, body), String(host)).toEqual({ status: 404 }); // not addressed to localhost
    expect(read).toBe(0);
  });
});

describe('names and limits', () => {
  it('a partner login is kwp_ and the user id without dashes, and nothing else makes one', () => {
    expect(partnerRoleName(USER)).toBe('kwp_7b0e5d0c1f0a4c579d3e2f6f5f8f0a11');
    expect(partnerRoleName(USER.toUpperCase())).toBe('kwp_7b0e5d0c1f0a4c579d3e2f6f5f8f0a11');
    expect(partnerRoleName(USER).length).toBeLessThanOrEqual(63);
    for (const bad of ['', 'x', `${USER}"; DROP ROLE x; --`, 'kwp_7b0e5d0c1f0a4c579d3e2f6f5f8f0a11']) expect(() => partnerRoleName(bad)).toThrow(/uuid/);
  });
  it('the four actions a partner signs, the device limit, and the public demo logins', () => {
    expect(SIGN_ACTIONS).toEqual(['propose', 'approve', 'decline', 'withdraw']); // expiry has no person and is never signed
    expect(MAX_AUTHENTICATORS).toBe(8);
    for (const [email, password] of Object.entries(DEMO_PARTNER_PASSWORDS)) {
      expect(email).toMatch(/@knotwork\.demo\.test$/);
      expect(isPassword(password)).toBe(true);
    }
    expect(new Set(Object.values(DEMO_PARTNER_PASSWORDS)).size).toBe(Object.keys(DEMO_PARTNER_PASSWORDS).length);
  });
  it('what the server will store: exact sizes, base64url only', () => {
    expect(isWrappedKey('A'.repeat(80))).toBe(true);
    expect(isWrappedKey('A'.repeat(79))).toBe(false);
    expect(isWrappedKey(`${'A'.repeat(79)}+`)).toBe(false);
    expect(isSealedKey('A'.repeat(167))).toBe(true);
    expect(isSealedKey('A'.repeat(168))).toBe(false);
    expect(isCredentialId('A'.repeat(22))).toBe(true);
    expect(isCredentialId('short')).toBe(false);
    expect(isCredentialId('A'.repeat(1367))).toBe(false);
  });
});

// Step 5, the browser's side (sign.ts): which route a page signs by, and how a refusal reads.
describe('signing from the page', () => {
  it('signs through the relay only where relay-guard allows it, through Neon only on a Neon host, nowhere else', () => {
    expect(signRoute('postgresql://app_rw:x@localhost:5432/knotwork', {}, 'w')).toEqual({ via: 'relay', slug: 'w' });
    expect(signRoute('postgresql://app_rw:x@localhost:5432/knotwork', { VERCEL: '1' }, 'w')).toBeNull();
    const neon = signRoute('postgresql://app_rw:secret@ep-a-b-123-pooler.us-east-2.aws.neon.tech/knot%20db?sslmode=require', { VERCEL: '1' }, 'w');
    expect(neon).toEqual({ via: 'neon', host: 'ep-a-b-123-pooler.us-east-2.aws.neon.tech', database: 'knot db' });
    expect(JSON.stringify(neon)).not.toContain('secret'); // the app's own credentials never reach the page
    expect(signRoute('postgresql://u:p@db.example.com/k', {}, 'w')).toBeNull();
    expect(signRoute('postgresql://u:p@neon.tech.example.com/k', {}, 'w')).toBeNull();
    // A Neon host the content security policy does not allow is no route at all (D-281): the page says signing is
    // not available, instead of trying, being blocked by the browser, and saying the database refused.
    expect(signRoute('postgresql://u:p@ep-a-b-123.eastus2.azure.neon.tech/k', { VERCEL: '1' }, 'w')).toBeNull();
    expect(signRoute('postgresql://u:p@console.neon.tech/k', { VERCEL: '1' }, 'w')).toBeNull();
    expect(signRoute(undefined, {}, 'w')).toBeNull();
  });
  it('reads a wrong password by its message, not a SQLSTATE (Neon sends none, D-257)', () => {
    expect(refusal(new Error("password authentication failed for user 'kwp_1'"))).toMatch(/did not accept your signing login/);
    expect(refusal(new Error('knotwork sign: that request is not in your workspace'))).toBe('Not signed: that request is not in your workspace.');
    expect(refusal(new Error('fetch failed'))).toBe('Not signed: the database refused it.');
  });
});
