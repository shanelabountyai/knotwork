import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Signing from '@/app/o/[org]/wedding/signing/page';
import { signingDevice } from '@/app/o/[org]/wedding/signing/actions';
import { POST as relayRoute } from '@/app/o/[org]/wedding/signing/relay/route';
import { now } from '@/core/clock';
import { addDays, todayIn } from '@/lib/knotwork/days';
import { fingerprintOf, newKey, passwordOf, sealToOperator, toB64, unwrapKey, wrapKey } from '@/lib/knotwork/signing/crypto';
import { DEV_OPERATOR_PUBLIC_KEY } from '@/lib/knotwork/signing/operator-key';
import { MAX_AUTHENTICATORS, partnerRoleName } from '@/lib/knotwork/signing/roles';
import { devOperatorKey } from '../../scripts/knotwork/operator/dev-key';
import { enrol } from '../../scripts/knotwork/operator/lib';
import { NavSignal } from '../helpers/next';
import { as, db, log, makeWedding, refused, type Couple } from './db';
import { NOT_FOUND, render } from './render';
import { DIGEST, dropPartnerLogins, owner, provisioner } from './signing';

// Plan PR #10, step 4, the app's side: the signing page's one action, the page, and the localhost-only relay route
// (Shane's answer 3), driven as a signed-in partner. The passkey itself is a browser matter (e2e/signing.spec.ts runs
// it with a virtual authenticator); here a random value stands in for its PRF output, and everything else is real:
// the same key functions, the operator's enrol as a non-superuser provisioner, a real partner login.
const date = () => addDays(todayIn('America/Chicago', now()), 330);
const HOST = 'localhost:8400';
let c: Couple;
let own: pg.Client;
let prov: pg.Client;

type Device = { k: Uint8Array<ArrayBuffer>; prf: Uint8Array<ArrayBuffer>; credentialId: string; wrappedKey: string; fingerprint: string };
/** What the page does in the browser for a new passkey. */
async function device(k = newKey()): Promise<Device> {
  const prf = crypto.getRandomValues(new Uint8Array(32));
  return { k, prf, credentialId: toB64(crypto.getRandomValues(new Uint8Array(20))), wrappedKey: await wrapKey(prf, k), fingerprint: '' };
}
const enrolInput = async (d: Device, userId: string, label = 'Laptop') => ({ op: 'enrol', credentialId: d.credentialId, wrappedKey: d.wrappedKey, sealedKey: await sealToOperator(DEV_OPERATOR_PUBLIC_KEY, d.k, userId), label });
/** The operator, with the fingerprint that person's page showed for this wedding. */
const approve = async (email: string, d: Device) => {
  const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
  return enrol(prov, { email, orgSlug: c.slug, fingerprint: await fingerprintOf(d.k, id, c.orgId), operatorKey: await devOperatorKey() });
};
const creds = (userId: string) => db.partnerCredential.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
async function post(body: unknown, opts: { origin?: string; org?: string; host?: string } = {}): Promise<{ status: number; json?: { ok: boolean; reason?: string; message?: string } }> {
  try {
    const r = await relayRoute(new Request(`http://${HOST}/o/${c.slug}/wedding/signing/relay`, { method: 'POST', headers: { host: opts.host ?? HOST, origin: opts.origin ?? `http://${opts.host ?? HOST}`, 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), { params: Promise.resolve({ org: opts.org ?? c.slug }) });
    return { status: r.status, json: r.status === 200 ? await r.json() : undefined };
  } catch (e) {
    if (e instanceof NavSignal && e.kind === 'notFound') return { status: 404 };
    throw e;
  }
}
const signatures = async () => (await own.query('SELECT request_id, action, user_id, org_id FROM knotwork_private.consent_signature ORDER BY signed_at')).rows;

beforeAll(async () => {
  own = await owner();
  prov = await provisioner();
});
afterAll(async () => {
  await dropPartnerLogins();
  await prov.end();
  await own.end();
});
beforeEach(async () => {
  await dropPartnerLogins();
  c = await makeWedding(date());
});
afterEach(() => {
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
});

describe('enrolment through the page\'s action', () => {
  it('a partner asks; the server keeps only ciphertext; the operator approves by fingerprint; the passkey unlocks the same password', async () => {
    await as(c.a);
    const d = await device();
    expect(await signingDevice(c.slug, await enrolInput(d, c.a))).toEqual({ ok: true });
    const stored = JSON.stringify([await creds(c.a), await db.partnerEnrolment.findMany()]);
    expect(stored).not.toContain(passwordOf(d.k));
    expect(stored).not.toContain(await fingerprintOf(d.k, c.a, c.orgId)); // the fingerprint is kept nowhere
    expect(await db.partnerEnrolment.findUniqueOrThrow({ where: { userId: c.a } })).toMatchObject({ state: 'pending' });
    expect(await creds(c.a)).toMatchObject([{ credentialId: d.credentialId, label: 'Laptop' }]);

    await approve('juniper@example.test', d);
    expect(passwordOf((await unwrapKey(d.prf, (await creds(c.a))[0]!.wrappedKey))!)).toBe(passwordOf(d.k));
    expect(await post({ op: 'check', password: passwordOf(d.k) })).toEqual({ status: 200, json: { ok: true } });
    // The change log has the request, with no secret in it.
    const entries = (await log(c.orgId)).filter((e) => e.action.startsWith('knotwork.signing.'));
    expect(entries.map((e) => e.action).sort()).toEqual(['knotwork.signing.enrolled', 'knotwork.signing.requested']);
    expect(JSON.stringify(entries.map((e) => e.data))).not.toMatch(/\b[0-9a-f]{64}\b/);
  });

  it('asking again while waiting replaces the request and its passkey; once approved, asking again is refused', async () => {
    await as(c.a);
    const first = await device();
    await signingDevice(c.slug, await enrolInput(first, c.a));
    const second = await device();
    await signingDevice(c.slug, await enrolInput(second, c.a, 'Phone'));
    expect(await creds(c.a)).toMatchObject([{ credentialId: second.credentialId, label: 'Phone' }]);
    expect(await db.partnerEnrolment.count({ where: { userId: c.a } })).toBe(1);
    await expect(approve('juniper@example.test', first)).rejects.toThrow(/the fingerprint does not match/); // the first password is gone
    await approve('juniper@example.test', second);
    await refused(signingDevice(c.slug, await enrolInput(await device(), c.a)), /already enrolled/);
    expect(await creds(c.a)).toMatchObject([{ credentialId: second.credentialId }]);
  });

  it('a second device holds the same password under its own key; the last device cannot be removed; someone else\'s cannot be touched', async () => {
    await as(c.a);
    const laptop = await device();
    await refused(signingDevice(c.slug, { op: 'add', credentialId: laptop.credentialId, wrappedKey: laptop.wrappedKey, label: '' }), /Enrol this account first/);
    await signingDevice(c.slug, await enrolInput(laptop, c.a));
    await approve('juniper@example.test', laptop);
    await refused(signingDevice(c.slug, { op: 'remove', credentialId: laptop.credentialId }), /your only signing device/);
    const key = await device(laptop.k); // the same password, wrapped under the security key's own PRF value
    expect(await signingDevice(c.slug, { op: 'add', credentialId: key.credentialId, wrappedKey: key.wrappedKey, label: 'Security key' })).toEqual({ ok: true });
    await refused(signingDevice(c.slug, { op: 'add', credentialId: key.credentialId, wrappedKey: key.wrappedKey, label: 'again' }), /already one of your signing devices/);
    const rows = await creds(c.a);
    expect(rows.map((r) => r.label)).toEqual(['Laptop', 'Security key']);
    for (const [i, dev] of [laptop, key].entries()) expect(passwordOf((await unwrapKey(dev.prf, rows[i]!.wrappedKey))!)).toBe(passwordOf(laptop.k));
    expect(await unwrapKey(laptop.prf, rows[1]!.wrappedKey)).toBeNull(); // each wrapping opens under its own authenticator only

    await as(c.b); // Rowan cannot remove or see Juniper's
    await refused(signingDevice(c.slug, { op: 'remove', credentialId: laptop.credentialId }), /not one of your signing devices/);
    expect(await creds(c.a)).toHaveLength(2);
    await as(c.a);
    expect(await signingDevice(c.slug, { op: 'remove', credentialId: laptop.credentialId })).toEqual({ ok: true });
    expect((await creds(c.a)).map((r) => r.label)).toEqual(['Security key']);
    expect(await post({ op: 'check', password: passwordOf(laptop.k) })).toEqual({ status: 200, json: { ok: true } }); // removing a wrapping does not change the login
    expect((await log(c.orgId)).filter((e) => e.action.startsWith('knotwork.signing.')).map((e) => e.action).sort()).toEqual(['knotwork.signing.added', 'knotwork.signing.enrolled', 'knotwork.signing.removed', 'knotwork.signing.requested']);
  });

  it(`at most ${MAX_AUTHENTICATORS} devices`, async () => {
    await as(c.a);
    const first = await device();
    await signingDevice(c.slug, await enrolInput(first, c.a));
    for (let i = 1; i < MAX_AUTHENTICATORS; i++) {
      const d = await device(first.k);
      await signingDevice(c.slug, { op: 'add', credentialId: d.credentialId, wrappedKey: d.wrappedKey, label: `Device ${i + 1}` });
    }
    const extra = await device(first.k);
    await refused(signingDevice(c.slug, { op: 'add', credentialId: extra.credentialId, wrappedKey: extra.wrappedKey, label: '' }), new RegExp(`You have ${MAX_AUTHENTICATORS} signing devices already`));
    expect(await creds(c.a)).toHaveLength(MAX_AUTHENTICATORS);
  });

  it('refused: a helper, and anything that is not whole ciphertext', async () => {
    const d = await device();
    await as(c.helper);
    await refused(signingDevice(c.slug, await enrolInput(d, c.helper)), /do not have access/);
    await as(c.a); // (a demo account is refused too: e2e/signing.spec.ts, where DEMO_MODE lets one sign in)
    const good = await enrolInput(d, c.a);
    await refused(signingDevice(c.slug, { ...good, wrappedKey: passwordOf(d.k) }), /did not come through whole/); // a bare password is not a wrapped one
    await refused(signingDevice(c.slug, { ...good, wrappedKey: `${good.wrappedKey}AAAA` }), /did not come through whole/);
    await refused(signingDevice(c.slug, { ...good, sealedKey: good.sealedKey.slice(4) }), /did not come through whole/);
    await refused(signingDevice(c.slug, { ...good, credentialId: 'short' }), /did not come through whole/);
    await refused(signingDevice(c.slug, { ...good, credentialId: 'has spaces and "quotes" in it' }), /did not come through whole/);
    expect(await db.partnerCredential.count()).toBe(0);
    expect(await db.partnerEnrolment.count()).toBe(0);
  });
});

describe('the page', () => {
  it('says where a partner stands, is not there for a helper, and hands the browser no key of the operator\'s but the public one', async () => {
    await as(c.a);
    const before = await render(Signing as never, { org: c.slug });
    expect(before).toContain('Not enrolled. This account cannot sign yet.');
    expect(before).toContain('Create a signing passkey');
    // Five-lens must-fix 2 (D-295): signing is required since step 5 (D-265); the page must not say otherwise.
    expect(before).toContain('You need it to ask for or approve');
    expect(before).not.toContain('Nothing asks for it yet');
    const d = await device();
    await signingDevice(c.slug, await enrolInput(d, c.a));
    expect(await render(Signing as never, { org: c.slug })).toContain('Asked to be enrolled. Waiting for the operator');
    await approve('juniper@example.test', d);
    const after = await render(Signing as never, { org: c.slug });
    expect(after).toContain('Enrolled. A device with one of your signing passkeys can sign.');
    expect(after).toContain('Check that this device can sign');
    expect(after).toContain('Add a device');
    expect(after).not.toContain(passwordOf(d.k));
    await as(c.b);
    expect(await render(Signing as never, { org: c.slug })).toContain('Not enrolled'); // Rowan sees her own state, not Juniper's
    await as(c.helper);
    expect(await render(Signing as never, { org: c.slug })).toBe(NOT_FOUND);
  });
});

describe('the localhost-only relay route (Shane\'s answer 3)', () => {
  let d: Device;
  beforeEach(async () => {
    await as(c.a);
    d = await device();
    await signingDevice(c.slug, await enrolInput(d, c.a));
    await approve('juniper@example.test', d);
  });

  it('opens the signed-in partner\'s own login, for the workspace in the URL, whatever the body says', async () => {
    const requestId = crypto.randomUUID();
    expect(await post({ op: 'sign', password: passwordOf(d.k), action: 'propose', requestId, digest: DIGEST('a'), orgId: crypto.randomUUID(), userId: c.b, role: partnerRoleName(c.b) })).toEqual({ status: 200, json: { ok: true } });
    expect(await signatures()).toEqual([{ request_id: requestId, action: 'propose', user_id: c.a, org_id: c.orgId }]);
  });

  it('a wrong password, or the other partner\'s session with this password, is refused by the database', async () => {
    expect(await post({ op: 'check', password: passwordOf(newKey()) })).toMatchObject({ status: 200, json: { ok: false, reason: 'login' } });
    await as(c.b); // Rowan's session, Juniper's password: the login opened is Rowan's, which does not exist
    expect(await post({ op: 'sign', password: passwordOf(d.k), action: 'approve', requestId: crypto.randomUUID(), digest: DIGEST('a') })).toMatchObject({ status: 200, json: { ok: false, reason: 'login' } });
    expect(await signatures()).toEqual([]);
  });

  it('a refusal from knotwork_sign comes back as a sentence', async () => {
    await own.query(`UPDATE knotwork_private.partner_role SET state = 'retired'`);
    expect(await post({ op: 'sign', password: passwordOf(d.k), action: 'approve', requestId: crypto.randomUUID(), digest: DIGEST('a') })).toEqual({ status: 200, json: { ok: false, reason: 'refused', message: 'Not signed: this login is not enrolled for that workspace.' } });
  });

  it('under VERCEL it is a 404, with a local database host and a right password', async () => {
    process.env.VERCEL = '1';
    expect(await post({ op: 'sign', password: passwordOf(d.k), action: 'propose', requestId: crypto.randomUUID(), digest: DIGEST('a') })).toEqual({ status: 404 });
    delete process.env.VERCEL;
    process.env.VERCEL_ENV = 'preview';
    expect(await post({ op: 'check', password: passwordOf(d.k) })).toEqual({ status: 404 });
    expect(await signatures()).toEqual([]);
  });

  it('it is not there for a helper, another workspace or another site, and takes nothing but its two shapes', async () => {
    expect((await post({ op: 'check', password: passwordOf(d.k) }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post({ op: 'check', password: passwordOf(d.k) }, { org: 'no-such-workspace' })).status).toBe(404);
    // Addressed to any name but localhost, it is not there either (a deployment behind a database proxy on 127.0.0.1).
    expect((await post({ op: 'check', password: passwordOf(d.k) }, { host: 'knotwork.example' })).status).toBe(404);
    expect((await post({ op: 'check', password: passwordOf(d.k) }, { host: '127.0.0.1:8400' })).status).toBe(200);
    for (const body of ['not json', { op: 'check' }, { op: 'check', password: 'x' }, { op: 'query', password: passwordOf(d.k), sql: 'SELECT 1' }, { op: 'sign', password: passwordOf(d.k), action: 'expire', requestId: crypto.randomUUID(), digest: DIGEST('a') }, { op: 'sign', password: passwordOf(d.k), action: 'approve', requestId: 'x', digest: DIGEST('a') }]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    await as(c.helper);
    expect((await post({ op: 'check', password: passwordOf(d.k) })).status).toBe(404);
  });
});
