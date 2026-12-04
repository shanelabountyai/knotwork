'use client';
import { useState } from 'react';
import { fingerprintOf, newKey, passwordOf, sealToOperator, spoken, unwrapKey, wrapKey } from '@/lib/knotwork/signing/crypto';
import { DEV_OPERATOR_PUBLIC_KEY, OPERATOR_PUBLIC_KEY } from '@/lib/knotwork/signing/operator-key';
import { createPasskey, evaluate, NO_PRF, PasskeyRefused } from '@/lib/knotwork/signing/passkey';
import { DEMO_PARTNER_PASSWORDS } from '@/lib/knotwork/signing/roles';

type Device = { credentialId: string; wrappedKey: string; label: string; added: string };
type Result = { ok: true } | { error: string };
export type PanelProps = {
  slug: string;
  /** The workspace this page is for: the fingerprint covers it, so the operator enrols this login for this workspace or not at all. */
  orgId: string;
  me: { id: string; email: string; name: string };
  enrolment: 'none' | 'pending' | 'approved';
  devices: Device[];
  /** Which operator key a new enrolment is sealed to. The keys themselves are constants in this bundle, not props. */
  keyMode: 'operator' | 'dev' | 'closed';
  /** Local development and CI only: the database check goes through the local relay. */
  relay: boolean;
  demo: boolean;
  action: (input: unknown) => Promise<unknown>;
};

const failed = (r: unknown): string | null => (r && typeof r === 'object' && 'error' in r ? String((r as { error: unknown }).error) : null);
const LOCAL_HOSTS = ['localhost', '127.0.0.1'];

// The signing passkey, in the browser. Everything secret stays here: the password is made here, wrapped and sealed
// here, held in memory only between one button press and the next, and never put in storage. The server gets ciphertext.
//
// ONE PASSKEY PROMPT PER BUTTON PRESS. Some browsers allow a passkey prompt only straight from a person's own press,
// so nothing here chains two prompts: making a passkey, and each proof that it gives the same key again, is a press.
type Step =
  | { at: 'idle' }
  /** A passkey was just made for `k`; `wrappedKey` is set once a PRF value has wrapped it and awaits its proof. */
  | { at: 'confirm'; purpose: 'enrol' | 'add'; k: Uint8Array<ArrayBuffer>; credentialId: string; wrappedKey: string | null }
  /** "Add a device": the key is unlocked by a device that can already sign; the new passkey is the next press. */
  | { at: 'unlocked'; k: Uint8Array<ArrayBuffer> };

export function SigningPanel(p: PanelProps) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [fingerprint, setFingerprint] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [step, setStep] = useState<Step>({ at: 'idle' });
  const ids = p.devices.map((d) => d.credentialId);

  const run = (fn: () => Promise<string | null>) => async () => {
    setBusy(true);
    setMessage(null);
    try {
      const text = await fn();
      if (text) setMessage({ kind: 'ok', text });
    } catch (e) {
      setStep({ at: 'idle' }); // whatever was in hand is dropped
      setMessage({ kind: 'error', text: e instanceof PasskeyRefused ? e.message : 'Something went wrong on this device. Nothing was saved.' });
    } finally {
      setBusy(false);
    }
  };
  const send = async (input: unknown) => {
    const error = failed((await p.action(input)) as Result);
    if (error) throw new PasskeyRefused(error); // on success the action revalidates this page, so the lists below re-render on their own
  };
  /** The password, unlocked by one of this account's passkeys on this device; null when none of them is here. */
  const unlock = async () => {
    const got = await evaluate(ids);
    const device = p.devices.find((d) => d.credentialId === got.credentialId);
    return device ? unwrapKey(got.prf, device.wrappedKey) : null;
  };
  const database = async (password: string): Promise<string> => {
    if (!p.relay || !LOCAL_HOSTS.includes(window.location.hostname)) return 'The database itself is not asked from this page yet: that part waits for the hosting checks.';
    const res = await fetch(`/o/${p.slug}/wedding/signing/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'check', password }) });
    const body = res.ok ? ((await res.json()) as { ok: boolean; message?: string }) : null;
    if (!body) return 'The local database check did not answer.';
    return body.ok ? 'The database accepted this login.' : (body.message ?? 'The database did not accept this login.');
  };
  const operatorKey = () => (p.keyMode === 'operator' ? OPERATOR_PUBLIC_KEY : p.keyMode === 'dev' && LOCAL_HOSTS.includes(window.location.hostname) ? DEV_OPERATOR_PUBLIC_KEY : null);

  /** Press 1: make a passkey for `k`. If the authenticator gives its PRF value at creation, `k` is wrapped at once. */
  const make = (purpose: 'enrol' | 'add', k: Uint8Array<ArrayBuffer>) => async () => {
    if (purpose === 'enrol' && !operatorKey()) throw new PasskeyRefused('Enrolment is not open yet: the operator has not published an enrolment key.');
    const made = await createPasskey(p.me, purpose === 'add' ? ids : []); // a fresh enrolment replaces the earlier passkeys, so none is excluded
    setStep({ at: 'confirm', purpose, k, credentialId: made.credentialId, wrappedKey: made.prf ? await wrapKey(made.prf, k) : null });
    return 'The passkey is made. Now confirm it, so we know it gives the same key every time.';
  };
  /** Each further press: ask the new passkey for its value. The first value wraps the key; the next must unwrap it. */
  const confirm = run(async () => {
    if (step.at !== 'confirm') return null;
    const { prf } = await evaluate([step.credentialId]);
    if (!step.wrappedKey) {
      setStep({ ...step, wrappedKey: await wrapKey(prf, step.k) });
      return 'Once more: confirm it again.';
    }
    const again = await unwrapKey(prf, step.wrappedKey);
    if (!again || passwordOf(again) !== passwordOf(step.k)) throw new PasskeyRefused(NO_PRF); // a different value the second time: it cannot hold a key
    const device = { credentialId: step.credentialId, wrappedKey: step.wrappedKey, label };
    if (step.purpose === 'add') {
      await send({ op: 'add', ...device });
      setStep({ at: 'idle' });
      setLabel('');
      return 'Added. That device can sign too.';
    }
    const publicKey = operatorKey();
    if (!publicKey) throw new PasskeyRefused('Enrolment is not open yet: the operator has not published an enrolment key.');
    const fp = await fingerprintOf(step.k, p.me.id, p.orgId);
    await send({ op: 'enrol', ...device, sealedKey: await sealToOperator(publicKey, step.k, p.me.id) });
    setStep({ at: 'idle' });
    setFingerprint(fp);
    return 'Your request is in. Now give the operator the fingerprint below.';
  });
  const enrol = run(() => make('enrol', newKey())());
  const check = run(async () => {
    if (p.demo) return `This is a demo account: it signs with a public demo login, no passkey. ${await database(DEMO_PARTNER_PASSWORDS[p.me.email] ?? '')}`;
    const k = await unlock();
    if (!k) throw new PasskeyRefused('That passkey is not one of your signing devices, or it gave a different key than before. This device cannot sign.');
    return `This device can sign: its passkey unlocked your signing key (fingerprint ${spoken(await fingerprintOf(k, p.me.id, p.orgId))}). ${p.enrolment === 'approved' ? await database(passwordOf(k)) : 'The operator has not approved your enrolment yet.'}`;
  });
  const startAdd = run(async () => {
    const k = await unlock();
    if (!k) throw new PasskeyRefused('Unlock with a passkey that can already sign first. Nothing was saved.');
    setStep({ at: 'unlocked', k });
    return 'Unlocked. Now make the new passkey: a security key, or a phone over the QR code.';
  });
  const makeAdded = run(async () => (step.at === 'unlocked' ? make('add', step.k)() : null));
  const remove = (credentialId: string) => run(async () => {
    await send({ op: 'remove', credentialId });
    return 'Removed.';
  });
  const confirming = step.at === 'confirm' && (
    <p><button type="button" onClick={confirm} disabled={busy}>Confirm with the new passkey</button> <button type="button" onClick={() => { setStep({ at: 'idle' }); setMessage(null); }} disabled={busy}>Cancel</button></p>
  );

  return (
    <div className="kw-stack">
      {message && <p role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
      {fingerprint && (
        <section aria-label="Your fingerprint" className="kw-request">
          <h2>Your fingerprint</h2>
          <p><strong data-testid="fingerprint" style={{ fontSize: 'var(--t-xl, 1.5rem)', letterSpacing: '0.08em' }}>{spoken(fingerprint)}</strong></p>
          <p>Read these 16 characters to the operator yourself, by phone or in person: not by a message from this app. The operator enrols you, for this wedding, only if they match. They are kept nowhere; a device that can sign shows them again when you check it.</p>
        </section>
      )}

      {p.demo ? (
        <section aria-label="This device" className="kw-stack">
          <p>Demo accounts are shared by everyone who opens the demo, so they have no passkey: each signs with a public demo login that works for this demo wedding only.</p>
          <p><button type="button" onClick={check} disabled={busy}>Check the demo login</button></p>
        </section>
      ) : p.devices.length === 0 || p.enrolment === 'none' ? (
        <section aria-label="Enrol" className="kw-stack">
          <h2>Enrol this device</h2>
          {p.keyMode === 'closed' ? (
            <p role="status">Enrolment is not open yet: the operator has not published an enrolment key.</p>
          ) : (
            <>
              <p>Two or three steps, each with its own passkey prompt: make the passkey, then confirm it once or twice to prove it gives the same key each time.</p>
              <label>A name for this device (optional) <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} /></label>
              {confirming || <p><button type="button" onClick={enrol} disabled={busy}>Create a signing passkey</button></p>}
            </>
          )}
        </section>
      ) : (
        <>
          <section aria-label="This device" className="kw-stack">
            <h2>This device</h2>
            {p.enrolment === 'pending' && <p>Waiting for the operator to approve your enrolment. If you did not pass on your fingerprint, start again: <button type="button" onClick={enrol} disabled={busy || p.keyMode === 'closed' || step.at !== 'idle'}>Start again with a new passkey</button></p>}
            {step.at === 'confirm' && step.purpose === 'enrol' && confirming}
            <p><button type="button" onClick={check} disabled={busy || step.at !== 'idle'}>Check that this device can sign</button></p>
          </section>
          <section aria-label="Your signing devices" className="kw-stack">
            <h2>Your signing devices</h2>
            <ul>
              {p.devices.map((d) => (
                <li key={d.credentialId}>
                  {d.label || 'A passkey'} <small>(added {d.added})</small>{' '}
                  {p.devices.length > 1 && <button type="button" onClick={remove(d.credentialId)} disabled={busy}>Remove</button>}
                </li>
              ))}
            </ul>
            <h3>Add a device</h3>
            <p>On this device: unlock with a passkey that can already sign, make the new one (a security key, or a phone over the QR code), then confirm it. Each step has its own prompt. No operator step.</p>
            <label>A name for the new device (optional) <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} /></label>
            {step.at === 'idle' && <p><button type="button" onClick={startAdd} disabled={busy}>Add a device</button></p>}
            {step.at === 'unlocked' && <p><button type="button" onClick={makeAdded} disabled={busy}>Make the new passkey</button> <button type="button" onClick={() => { setStep({ at: 'idle' }); setMessage(null); }} disabled={busy}>Cancel</button></p>}
            {step.at === 'confirm' && step.purpose === 'add' && confirming}
          </section>
        </>
      )}
    </div>
  );
}
