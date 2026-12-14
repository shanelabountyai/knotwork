import { notFound } from 'next/navigation';
import { requireOrg } from '@/core/authz/guards';
import { env } from '@/core/env';
import { isPartner } from '@/lib/knotwork/access';
import { showDay, dayOfDb } from '@/lib/knotwork/days';
import { enrolmentKey } from '@/lib/knotwork/signing/operator-key';
import { relayAllowed } from '@/lib/knotwork/signing/relay-guard';
import { loadSigning } from '@/lib/knotwork/signing/store';
import { NoWedding, WeddingNav } from '../bits';
import { view } from '../view';
import { signingDevice } from './actions';
import { SigningPanel } from './panel';

export const metadata = { title: 'Signing' };

// Plan PR #10, step 4: a partner's signing passkey. Enrolment, a second device, and "this device can sign".
// NOT YET REQUIRED: nothing asks for a signature until the guards are switched on (step 5, after the hosting checks).
// Partners only; a helper never proposes or approves, so the page does not exist for them.
export default async function Signing({ params }: { params: Promise<{ org: string }> }) {
  const ctx = await requireOrg((await params).org);
  if (!isPartner(ctx.role)) notFound();
  const data = await view(ctx, 'consent.view', async (tx) => ({
    me: await tx.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { id: true, email: true, name: true, isDemo: true } }),
    signing: await loadSigning(tx, ctx.userId),
  }));
  if (!data) return <NoWedding slug={ctx.slug} />;
  const { v, me, signing } = data;
  const local = relayAllowed(env.DATABASE_URL, process.env);
  const state = me.isDemo ? 'demo' : signing.enrolment;
  const STATE: Record<typeof state, string> = {
    demo: 'Demo account: a public demo login, no passkey.',
    none: 'Not enrolled. This account cannot sign yet.',
    pending: 'Asked to be enrolled. Waiting for the operator, who checks your fingerprint with you.',
    approved: 'Enrolled. A device with one of your signing passkeys can sign.',
  };

  return (
    <main>
      <WeddingNav who={v.who} nav={v.nav} slug={ctx.slug} life={v.wedding.mode === 'life'} />
      <h1>Signing</h1>
      <p className="kw-lede">
        Each partner gets a key that only their own device can unlock, so that an approval can be traced to the person who gave it. It is kept by a passkey on your
        device; this site never sees it.
      </p>
      <p role="note">You need it to ask for or approve a booking, a contract, a large spend or any other designated action: each one is signed. Until the operator has approved your passkey, those requests are refused and nothing is done. Demo accounts sign without one.</p>
      <p role="status" aria-label="Enrolment">{STATE[state]}</p>
      <SigningPanel
        slug={ctx.slug}
        orgId={ctx.orgId}
        me={{ id: me.id, email: me.email, name: me.name ?? '' }}
        enrolment={signing.enrolment}
        devices={signing.authenticators.map((a) => ({ credentialId: a.credentialId, wrappedKey: a.wrappedKey, label: a.label, added: showDay(dayOfDb(a.createdAt)) }))}
        keyMode={enrolmentKey(local).mode}
        relay={local}
        demo={me.isDemo}
        action={signingDevice.bind(null, ctx.slug)}
      />
      <section aria-label="What to know" className="kw-stack">
        <h2>What to know</h2>
        <ul>
          <li>A device whose passkey cannot hold a key is refused. There is no recovery code and no copy of your key on this site.</li>
          <li>If every signing device is lost, the operator resets your signing login and you enrol again.</li>
          <li>You can still sign in, read and edit everything else without it.</li>
        </ul>
      </section>
    </main>
  );
}
