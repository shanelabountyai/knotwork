'use server';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { notRef, orgAction } from '@/core/authz/action';
import { withOrg } from '@/core/db/rls';
import { env } from '@/core/env';
import { Refused } from '@/core/errors';
import { loadWho, need } from '@/lib/knotwork/context';
import { enrolmentKey } from '@/lib/knotwork/signing/operator-key';
import { relayAllowed } from '@/lib/knotwork/signing/relay-guard';
import { addAuthenticator, removeAuthenticator, requestEnrolment } from '@/lib/knotwork/signing/store';

// A partner's signing passkeys (plan PR #10, step 4). One action with a discriminated input (the template's action
// harness has a fixed time budget, D-133). Partners only: whoever can propose a designated action. The passkey
// ceremony, the password and the fingerprint stay in the browser; what arrives here is ciphertext and a credential
// id (a WebAuthn id, not a row id). Not a designated action: enrolling changes nothing a guard reads, and the
// operator approves it by hand (Shane's answer 1).
const text = (max: number) => z.string().max(max);
export const signingDevice = orgAction(
  null,
  // One flat object with an `op`, as life/actions.ts does: the harness builds its inputs from the schema.
  z.object({
    op: z.enum(['enrol', 'add', 'remove']),
    credentialId: notRef(text(1400)),
    wrappedKey: text(400).default(''), // enrol, add
    sealedKey: text(800).default(''), // enrol
    label: text(200).default(''), // enrol, add
  }),
  async (ctx, i) => {
    await withOrg(ctx, async (tx) => {
      need(await loadWho(tx, ctx), 'consent.propose');
      const me = await tx.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { isDemo: true } });
      if (me.isDemo) throw new Refused('Demo accounts sign with public demo logins. There is nothing to enrol.');
      if (i.op === 'enrol') {
        // The key the browser sealed to is a constant in the build; this only refuses when there is none to seal to.
        if (enrolmentKey(relayAllowed(env.DATABASE_URL, process.env)).mode === 'closed') throw new Refused('Enrolment is not open yet: the operator has not published an enrolment key.');
        await requestEnrolment(tx, ctx, i);
      } else if (i.op === 'add') await addAuthenticator(tx, ctx, i);
      else if (!(await removeAuthenticator(tx, ctx, i.credentialId))) throw new Refused('That is not one of your signing devices.');
    });
    revalidatePath(`/o/${ctx.slug}/wedding/signing`);
    return { ok: true as const };
  },
);
