// What every Knotwork page loads first, in one org-scoped read: who is looking, the wedding, today, and the people.
import { notFound } from 'next/navigation';
import { inOrg, type OrgCtx } from '@/core/authz/guards';
import { withOrg, type Tx } from '@/core/db/rls';
import { allows, isPartner, type Capability, type Who } from '@/lib/knotwork/access';
import { waitingFor } from '@/lib/knotwork/lifeadmin/store';
import { loadWedding, loadWho, syncPairing, todayOf, weddingDay, type WeddingRow } from '@/lib/knotwork/context';
import type { Day } from '@/lib/knotwork/days';

/** `nav`: the two counts the wedding tabs show on every page (PRD DUX-4, D-203): requests waiting for this partner's key, and
 * open vendor re-confirmations for a viewer who may see vendors. A helper gets 0 for what their grants do not reach.
 * `past`: the wedding day has passed, so the tabs offer no date move (DUX-1, D-200; D-210). */
export type View = { who: Who; wedding: WeddingRow; today: Day; date: Day; people: Map<string, string>; partners: string[]; nav: { approvals: number; flags: number; past: boolean } };

/**
 * Runs `fn` inside the org's scope with the page's basics. A page the viewer may not see is notFound, like a page
 * that does not exist; a workspace with no wedding yet sends every wedding page to the home page's create form.
 */
export async function view<T>(ctx: OrgCtx, cap: Capability, fn: (tx: Tx, v: View) => Promise<T>): Promise<(T & { v: View }) | null> {
  return withOrg(ctx, async (tx) => {
    const who = await loadWho(tx, ctx);
    if (!allows(who, cap)) notFound();
    const found = await loadWedding(tx, ctx);
    if (!found) return null;
    const { wedding } = await syncPairing(tx, ctx, found); // D-33: two partners seen once ends solo mode for good
    const members = await tx.membership.findMany({ where: inOrg(ctx), select: { userId: true, role: true, user: { select: { email: true, name: true } } }, orderBy: { createdAt: 'asc' } });
    const today = todayOf(wedding);
    const date = weddingDay(wedding);
    const v: View = {
      who, wedding, today, date,
      people: new Map(members.map((m) => [m.userId, m.user.name || m.user.email])),
      partners: members.filter((m) => m.role === 'owner').map((m) => m.userId),
      // One at a time: these share the transaction's single connection.
      nav: {
        approvals: isPartner(ctx.role) ? await waitingFor(tx, ctx) : 0,
        // No tab shows re-confirmations in life-admin mode, so the count is not read there (D-289).
        flags: wedding.mode !== 'life' && allows(who, 'vendors.view') ? await tx.vendorFlag.count({ where: { ...inOrg(ctx), ackAt: null } }) : 0,
        past: today > date, // the same test as the schedule page's (ISO days compare as strings)
      },
    };
    return { ...(await fn(tx, v)), v };
  });
}

export const nameOf = (v: View, userId: string | null | undefined) => (userId ? (v.people.get(userId) ?? 'someone who has left') : 'the app');
/** The other partner's name, for the keys' words; "your partner" while there is none. */
export const partnerName = (v: View, me: string) => {
  const other = v.partners.find((id) => id !== me);
  return other ? nameOf(v, other) : 'your partner';
};
