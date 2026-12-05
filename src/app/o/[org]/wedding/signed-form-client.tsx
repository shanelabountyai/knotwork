'use client';
import Link from 'next/link';
import { startTransition, useActionState, useState } from 'react';
import type { SignRequest } from '@/lib/knotwork/consent/signature';
import { passwordOf, unwrapKey } from '@/lib/knotwork/signing/crypto';
import { evaluate, PasskeyRefused } from '@/lib/knotwork/signing/passkey';
import { signAll, SignRefused, type SignRoute } from '@/lib/knotwork/signing/sign';

export type Signer = {
  slug: string;
  userId: string;
  orgId: string;
  /** A demo partner's public login (plan section 4): no passkey, signed without a press. */
  demoPassword: string | null;
  devices: { credentialId: string; wrappedKey: string }[];
  /** Null where this page cannot reach a database as the partner: the form says so instead of asking for a passkey. */
  route: SignRoute | null;
};

type Prf = { credentialId: string; prf: Uint8Array<ArrayBuffer> };
type State = { result: unknown; pending: { form: FormData; sign: SignRequest[] } | null };
const asSign = (r: unknown): SignRequest[] | null => (r && typeof r === 'object' && 'sign' in r && Array.isArray(r.sign) ? (r.sign as SignRequest[]) : null);
const said = (r: unknown, key: 'error' | 'notice') => (r && typeof r === 'object' && key in r ? String((r as Record<string, unknown>)[key]) : null);

/**
 * ActionForm (src/core/ui/action-form.tsx) for the twelve designated actions (D-265). The first submit runs the action
 * unsigned; an answer of `{ sign }` means "nothing was written, sign these". A demo partner signs at once with the
 * public login. Anyone else presses "Confirm with your passkey": the passkey prompt is the FIRST thing that press does
 * (some browsers allow a prompt only straight from a person's own press, as in the Signing panel), its PRF value unlocks
 * the password, each request is signed as the partner's own login, and the same form goes again with `signed[]`.
 */
export function SignedFormClient({ action, signer, children }: { action: (form: FormData) => Promise<unknown>; signer: Signer; children: React.ReactNode }) {
  const [local, setLocal] = useState<string | null>(null);
  async function commit(form: FormData, sign: SignRequest[], password: string): Promise<unknown> {
    if (!signer.route) return { error: 'Signing is not available on this server, so nothing that needs both keys can be done here.' };
    const again = new FormData();
    for (const [k, v] of form) if (k !== 'signed[]') again.append(k, v);
    for (const id of await signAll(signer.route, signer, password, sign)) again.append('signed[]', id);
    const result = await action(again);
    return asSign(result) ? { error: 'The database did not take the signature. Nothing was done; try again.' } : result;
  }

  const [state, dispatch, busy] = useActionState(async (prev: State, input: FormData | Prf | 'cancel'): Promise<State> => {
    if (input === 'cancel') return { result: null, pending: null };
    try {
      if (input instanceof FormData) {
        const result = await action(input);
        const sign = asSign(result);
        if (!sign) return { result, pending: null };
        if (signer.demoPassword !== null) return { result: await commit(input, sign, signer.demoPassword), pending: null };
        return { result: null, pending: { form: input, sign } };
      }
      if (!prev.pending) return prev;
      const device = signer.devices.find((d) => d.credentialId === input.credentialId);
      const k = device ? await unwrapKey(input.prf, device.wrappedKey) : null;
      if (!k) return { result: { error: 'That passkey is not one of your signing devices, or it gave a different key than before. Nothing was done.' }, pending: prev.pending };
      return { result: await commit(prev.pending.form, prev.pending.sign, passwordOf(k)), pending: null };
    } catch (e) {
      const text = e instanceof SignRefused || e instanceof PasskeyRefused ? e.message : 'Something went wrong on this device. Nothing was done.';
      return { result: { error: text }, pending: null };
    }
  }, { result: null, pending: null });

  const confirm = async () => {
    setLocal(null);
    try {
      const got = await evaluate(signer.devices.map((d) => d.credentialId)); // the press's first await: the prompt
      startTransition(() => dispatch(got));
    } catch (e) {
      setLocal(e instanceof PasskeyRefused ? e.message : 'The passkey could not be used. Nothing was done.');
    }
  };

  const cancel = () => { setLocal(null); startTransition(() => dispatch('cancel')); };

  const error = local ?? said(state.result, 'error');
  const notice = said(state.result, 'notice');
  const waiting = state.pending !== null;
  return (
    <form action={dispatch}>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <fieldset disabled={busy || waiting} style={{ border: 0, margin: 0, padding: 0 }}>
        {children}
      </fieldset>
      {waiting && (
        signer.devices.length === 0 ? (
          <p role="alert">This needs your signing passkey, and this account has none. <Link href={`/o/${signer.slug}/wedding/signing`}>Set one up on the Signing page</Link>. Nothing was done. <button type="button" className="secondary" onClick={cancel}>Close</button></p>
        ) : (
          <p role="status">
            Nothing is done yet: confirm it with your passkey. <button type="button" onClick={confirm} disabled={busy}>Confirm with your passkey</button>{' '}
            <button type="button" className="secondary" onClick={cancel} disabled={busy}>Cancel</button>
          </p>
        )
      )}
    </form>
  );
}
