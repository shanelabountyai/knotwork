// Prepare, sign, commit (plan step 5, D-265). A designated action first runs WITHOUT a signature: it validates as
// always, and where it would write the request (or the decision) it throws NeedsSignature instead, so its transaction
// rolls back with nothing written. The action returns `{ sign }` (a list: executing a contingency branch can propose
// several spends at once); the partner's browser unlocks their database login with the passkey, calls knotwork_sign
// for each, and submits the same form again with the signed ids, in order, as `signed[]`. The trigger
// ConsentRequest_proven_actor then finds the signature, or refuses. The server never sees the partner's password and
// never decides whether a signature exists: it cannot read knotwork_private.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { notRef } from '@/core/authz/action';
import type { Tx } from '@/core/db/rls';
import type { SignAction } from '../signing/roles';

export type SignRequest = { requestId: string; action: SignAction; digest: string };

export class NeedsSignature extends Error {
  constructor(readonly sign: SignRequest[]) {
    super('This needs your passkey.');
  }
}

/**
 * The field a signed form carries on its second submit (`signed[]`, one id per signature, in order). Empty: prepare.
 * Not a row reference: a proposal's id names a request that does not exist yet, and a decision's must equal the
 * request id the action has already scoped (`ref('consentRequest')`). A value that is not a uuid is dropped, never
 * refused: the call is then unsigned, and an unsigned call can only be answered with `{ sign }`, before any write.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const signedField = { signed: z.array(notRef(z.string().max(64))).max(20).default([]).transform((a) => a.filter((s) => UUID.test(s))) };

/** The id a new request takes: the one the partner signed, or a fresh one to be signed. */
export const requestIdFor = (signedRequestId: string | undefined) => signedRequestId || randomUUID();

/** The digest the database will compute again on the row being written (knotwork_request_digest, step 4). */
export async function digestOf(tx: Tx, r: { id: string; orgId: string; kind: string; proposerId: string; payload: unknown; summary: string }): Promise<string> {
  const [row] = await tx.$queryRaw<{ d: string }[]>`SELECT knotwork_request_digest(${r.id}::uuid, ${r.orgId}::uuid, ${r.kind}, ${r.proposerId}::uuid, ${JSON.stringify(r.payload)}::jsonb, ${r.summary}) AS d`;
  return row!.d;
}

const REFUSED = /knotwork signature: ([^\n"]+)/;

/**
 * Runs a designated action's body. NeedsSignature becomes `{ sign }` (what the browser signs); the trigger's refusal
 * (no signature, a lapsed one, another person's, changed content) becomes `{ error }`. Anything else is rethrown.
 */
export async function signable<R>(body: () => Promise<R>): Promise<R | { sign: SignRequest[] } | { error: string }> {
  try {
    return await body();
  } catch (e) {
    if (e instanceof NeedsSignature) return { sign: e.sign };
    const m = e instanceof Error ? REFUSED.exec(e.message) : null;
    if (m) return { error: `Not done: ${m[1]!.trim()}. Confirm with your passkey and try again.` };
    throw e;
  }
}
