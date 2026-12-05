import { cache } from 'react';
import type { OrgCtx } from '@/core/authz/guards';
import { withOrg } from '@/core/db/rls';
import { env } from '@/core/env';
import { DEMO_PARTNER_PASSWORDS } from '@/lib/knotwork/signing/roles';
import { signRoute } from '@/lib/knotwork/signing/sign';
import { loadSigning } from '@/lib/knotwork/signing/store';
import { type Signer, SignedFormClient } from './signed-form-client';

/** Once per render, however many signed forms a page has (the approvals page has one per request). */
const signerOf = cache(async (ctx: OrgCtx): Promise<Signer> => {
  const { me, signing } = await withOrg(ctx, async (tx) => ({
    me: await tx.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { email: true, isDemo: true } }),
    signing: await loadSigning(tx, ctx.userId),
  }));
  return {
    slug: ctx.slug,
    userId: ctx.userId,
    orgId: ctx.orgId,
    demoPassword: me.isDemo ? (DEMO_PARTNER_PASSWORDS[me.email] ?? null) : null,
    devices: me.isDemo ? [] : signing.authenticators.map((a) => ({ credentialId: a.credentialId, wrappedKey: a.wrappedKey })),
    route: signRoute(env.DATABASE_URL, process.env, ctx.slug),
  };
});

/** The form for a designated action (CLAUDE.md rule 2): ActionForm, plus the passkey step (signed-form-client.tsx). */
export async function SignedForm({ ctx, action, children }: { ctx: OrgCtx; action: (form: FormData) => Promise<unknown>; children: React.ReactNode }) {
  return <SignedFormClient action={action} signer={await signerOf(ctx)}>{children}</SignedFormClient>;
}
