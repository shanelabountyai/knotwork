import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { addCategory, addExpense, addVendor, approveRequest, createWedding, proposeBooking, proposeContract, proposeDateMove, proposeSettings } from '@/app/o/[org]/wedding/actions';
import { now } from '@/core/clock';
import { withOrg } from '@/core/db/rls';
import { soloAllowed } from '@/lib/knotwork/consent/machine';
import { syncPairing } from '@/lib/knotwork/context';
import { addDays, dayOfDb, todayIn } from '@/lib/knotwork/days';
import { previewDateMove } from '@/lib/knotwork/schedule/store';
import { resetAuthTables } from '../helpers/auth';
import { addMember, makeOrg } from '../helpers/org';
import { as, db, log, ok, ownerSql, refused, snapshot } from './db';
import { proposed, signRow } from './signing-logins';

// D-33 (owner decision, 2026-11-24): until a second partner has ever been in the workspace, the only partner's
// designated actions execute at once, single-signed and marked solo. Once two partners have been seen, two keys, for
// good. This narrows PRD P0-2's "never execute single-signed" to paired workspaces, on the owner's say-so.
const today = () => todayIn('America/Chicago', now());
let slug: string;
let orgId: string;
let a: string;
let helper: string;
let date: string;
let vendorId: string;
let categoryId: string;

const wedding = () => db.wedding.findUniqueOrThrow({ where: { orgId } });
const requests = () => db.consentRequest.findMany({ where: { orgId }, orderBy: { proposedAt: 'asc' } });
const fp = async (to: string) => (await withOrg({ orgId }, async (tx) => previewDateMove(tx, { orgId }, await wedding(), to))).preview.fingerprint;
const joinPartner = async () => (await addMember(orgId, 'owner', 'rowan@example.test')).id;

beforeEach(async () => {
  await resetAuthTables();
  const org = await makeOrg('solo-juniper');
  [slug, orgId] = [org.slug, org.id];
  a = (await addMember(org.id, 'owner', 'juniper@example.test')).id;
  helper = (await addMember(org.id, 'member', 'maple@example.test')).id;
  date = addDays(today(), 330);
  await as(a);
  await ok(createWedding(slug, { title: 'Juniper', date, timeZone: '' }));
  await ok(addVendor(slug, { name: 'Cedar Hollow Barn', category: 'venue', contactName: '', email: '', phone: '' }));
  vendorId = (await db.vendor.findFirstOrThrow({ where: { orgId } })).id;
  await ok(addCategory(slug, { name: 'Venue', estimate: '9500' }));
  categoryId = (await db.budgetCategory.findFirstOrThrow({ where: { orgId } })).id;
});

describe('soloAllowed (pure)', () => {
  it('one partner, never paired, and the actor is that partner', () => {
    const partner = { userId: 'a', isPartner: true };
    expect(soloAllowed({ partnerCount: 1, everPaired: false }, partner)).toBe(true);
    expect(soloAllowed({ partnerCount: 2, everPaired: false }, partner)).toBe(false);
    expect(soloAllowed({ partnerCount: 1, everPaired: true }, partner)).toBe(false);
    expect(soloAllowed({ partnerCount: 1, everPaired: false }, { userId: 'h', isPartner: false })).toBe(false);
    expect(soloAllowed({ partnerCount: 0, everPaired: false }, partner)).toBe(false);
  });
});

describe('the only partner of a never-paired workspace', () => {
  it('books, signs, spends over the threshold, moves the date and changes the rules alone; each is marked solo', async () => {
    await ok(proposeBooking(slug, { id: vendorId }));
    await ok(proposeContract(slug, { id: vendorId, total: '9,000' }));
    expect(await ok(addExpense(slug, { categoryId, vendorId, description: 'Venue deposit', amount: '2,000', paidOn: '' }))).toMatch(/budget$/); // recorded, not parked
    const to = addDays(date, 42);
    await ok(proposeDateMove(slug, { to, fingerprint: await fp(to) }));
    await ok(proposeSettings(slug, { spendThreshold: '750', consentExpiryDays: '10', chaseBufferDays: '14' }));

    expect(await db.vendor.findUniqueOrThrow({ where: { id: vendorId } })).toMatchObject({ status: 'booked', contractTotalCents: 900_000 });
    expect(await db.expense.findMany({ where: { orgId } })).toMatchObject([{ amountCents: 200_000 }]);
    const w = await wedding();
    expect(dayOfDb(w.date)).toBe(to);
    expect(w).toMatchObject({ spendThresholdCents: 75_000, consentExpiryDays: 10, pairedAt: null });

    const rs = await requests();
    expect(rs.map((r) => r.kind)).toEqual(['book_vendor', 'sign_contract', 'spend', 'change_date', 'change_settings']);
    for (const r of rs) {
      expect(r).toMatchObject({ status: 'approved', solo: true, proposerId: a, deciderId: null });
      expect(r.executedAt).toEqual(r.decidedAt);
    }
    // The feed says so: each approval entry carries solo.
    const approvals = (await log(orgId)).filter((e) => e.action === 'knotwork.request.approved');
    expect(approvals).toHaveLength(5);
    for (const e of approvals) expect(e.data).toMatchObject({ solo: true, after: { status: 'approved', solo: true } });
    // The date move still raised its flag on the (solo-)booked vendor.
    expect(await db.vendorFlag.count({ where: { orgId, reason: 'date_moved' } })).toBe(1);
  });

  it('a solo date move still needs the preview the proposer saw', async () => {
    await refused(proposeDateMove(slug, { to: addDays(date, 42), fingerprint: 'stale' }), /plan changed since this preview/);
    expect(dayOfDb((await wedding()).date)).toBe(date);
    expect(await requests()).toEqual([]);
  });

  it('if the action cannot go ahead, no approved request is left behind', async () => {
    await ok(proposeBooking(slug, { id: vendorId }));
    const before = await snapshot();
    await refused(proposeBooking(slug, { id: vendorId }), /already booked/);
    expect(await snapshot()).toBe(before);
  });

  it('a helper gets nothing from solo mode', async () => {
    await db.helperGrant.createMany({ data: (['budget_edit', 'vendors_edit'] as const).map((scope) => ({ orgId, userId: helper, scope })) });
    await as(helper);
    await refused(proposeBooking(slug, { id: vendorId }), /do not have access/);
    await refused(addExpense(slug, { categoryId, vendorId: '', description: 'Band', amount: '3000', paidOn: '' }), /one of the partners has to propose it/);
    expect(await requests()).toEqual([]);
  });
});

describe('pairing ends solo mode for good', () => {
  it('with a second partner, the same action waits for them', async () => {
    const b = await joinPartner();
    await ok(proposeBooking(slug, { id: vendorId }));
    expect(await requests()).toMatchObject([{ status: 'pending', solo: false }]);
    expect((await db.vendor.findUniqueOrThrow({ where: { id: vendorId } })).status).toBe('considering');
    expect((await wedding()).pairedAt).not.toBeNull(); // latched when the second partner joined
    await as(b);
    await ok(approveRequest(slug, { id: (await requests())[0]!.id }));
    expect(await requests()).toMatchObject([{ status: 'approved', solo: false, deciderId: b }]);
  });

  it('removing your partner does not bring solo back', async () => {
    const b = await joinPartner();
        await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    await as(a);
    await ok(proposeBooking(slug, { id: vendorId }));
    expect(await requests()).toMatchObject([{ status: 'pending', solo: false }]); // waits for a partner who is not there
    expect((await db.vendor.findUniqueOrThrow({ where: { id: vendorId } })).status).toBe('considering');
  });

  it('the latch is set once and its time never moves', async () => {
    await joinPartner();
    const first = (await withOrg({ orgId }, async (tx) => syncPairing(tx, { orgId }, await wedding()))).wedding.pairedAt!;
    const again = (await withOrg({ orgId }, async (tx) => syncPairing(tx, { orgId }, await wedding()))).wedding.pairedAt!;
    expect(again).toEqual(first);
  });
});

describe('the database checks the solo mark (raw SQL as the owner role)', () => {
  const sql = (q: string) => db.$executeRawUnsafe(q);
  const pendingRow = async () => db.consentRequest.create({ data: await proposed({ orgId, kind: 'book_vendor', payload: { vendorId }, summary: 'raw', proposerId: a, expiresAt: new Date(now().getTime() + 86_400_000) }) });
  const goSolo = (id: string) => sql(`UPDATE "ConsentRequest" SET status = 'approved', solo = true, "decidedAt" = now(), "executedAt" = now() WHERE id = '${id}'`);

  it('accepts it only for one partner, the proposer, in a never-paired workspace', async () => {
    await expect(goSolo((await pendingRow()).id)).resolves.toBe(1);
    // Two partners: refused.
    const b = await joinPartner();
    await expect(goSolo((await pendingRow()).id)).rejects.toThrow(/solo is only for a workspace with one partner/);
    // One partner again, but the wedding was paired: refused.
    expect((await wedding()).pairedAt).not.toBeNull(); // the database latched it when the second partner joined (D-56)
    await expect(sql(`UPDATE "Wedding" SET "pairedAt" = now() WHERE "orgId" = '${orgId}'`)).rejects.toThrow(/a paired wedding stays paired/); // nor can its time move
    await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    await expect(goSolo((await pendingRow()).id)).rejects.toThrow(/solo is only for a workspace with one partner/);
    await expect(sql(`UPDATE "Wedding" SET "pairedAt" = NULL WHERE "orgId" = '${orgId}'`)).rejects.toThrow(/a paired wedding stays paired/);
  });

  it('refuses solo for a request someone else proposed, a solo request with a decider, and a request born decided', async () => {
    // A helper cannot even ask any more (D-265): the request is refused at birth.
    await expect(db.consentRequest.create({ data: { orgId, kind: 'book_vendor', payload: { vendorId }, summary: 'raw', proposerId: helper, expiresAt: new Date(now().getTime() + 86_400_000) } })).rejects.toThrow(/only a partner of this workspace can ask/);
    // Someone else's request that exists anyway: asked by a partner who has since gone, the latch off so the workspace
    // stays never-paired and only the proposer check can refuse.
    await ownerSql('ALTER TABLE "Membership" DISABLE TRIGGER "Membership_pairing_latch"');
    let other: { id: string };
    try {
      const b = await joinPartner();
      other = await db.consentRequest.create({ data: await proposed({ orgId, kind: 'book_vendor', payload: { vendorId }, summary: 'raw', proposerId: b, expiresAt: new Date(now().getTime() + 86_400_000) }) });
      await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    } finally {
      await ownerSql('ALTER TABLE "Membership" ENABLE TRIGGER "Membership_pairing_latch"');
    }
    expect((await wedding()).pairedAt).toBeNull();
    await expect(goSolo(other.id)).rejects.toThrow(/solo is only for a workspace with one partner/);
    const mine = await pendingRow();
    await expect(sql(`UPDATE "ConsentRequest" SET status = 'approved', solo = true, "deciderId" = '${helper}', "decidedAt" = now(), "executedAt" = now() WHERE id = '${mine.id}'`)).rejects.toThrow(/ConsentRequest_solo_check/);
    await expect(sql(`UPDATE "ConsentRequest" SET solo = true WHERE id = '${mine.id}'`)).rejects.toThrow(/ConsentRequest_solo_check/);
    await expect(sql(`INSERT INTO "ConsentRequest" (id, "orgId", kind, status, solo, payload, summary, "proposerId", "expiresAt", "decidedAt", "executedAt") VALUES (gen_random_uuid(), '${orgId}', 'spend', 'approved', true, '{}', 'x', '${a}', now(), now(), now())`)).rejects.toThrow(/a request starts pending/);
  });
});

// Review 2026-11-24 (M1): the solo migration added `pairedAt` as NULL on every existing wedding, so a couple who were
// already two partners before it ran could remove one another and act alone. The backfill marks them paired.
describe('workspaces that already had two partners before solo mode existed', () => {
  // The state the solo migration left behind: two partners and no latch. The latch triggers came later (D-56), so
  // they are switched off while that state is built.
  const beforeTheLatch = async <T>(fn: () => Promise<T>): Promise<T> => {
    await ownerSql('ALTER TABLE "Membership" DISABLE TRIGGER "Membership_pairing_latch"');
    try {
      return await fn();
    } finally {
      await ownerSql('ALTER TABLE "Membership" ENABLE TRIGGER "Membership_pairing_latch"');
    }
  };
  const backfill = () => db.$executeRawUnsafe(readFileSync('prisma/migrations/20261124000003_knotwork_pairing_backfill/migration.sql', 'utf8'));
  const raw = (id: string, deciderId: string) =>
    db.$executeRawUnsafe(`UPDATE "ConsentRequest" SET status = 'declined', "deciderId" = '${deciderId}', "decidedAt" = now() WHERE id = '${id}'`);

  it('two partners today: paired by the migration, so removing one does not bring solo back', async () => {
    const b = await beforeTheLatch(joinPartner);
    expect((await wedding()).pairedAt).toBeNull();
    await backfill();
    expect((await wedding()).pairedAt).not.toBeNull();
    await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    await as(a);
    await ok(proposeBooking(slug, { id: vendorId }));
    expect(await requests()).toMatchObject([{ status: 'pending', solo: false }]);
  });

  it('one partner today, but a second partner once decided a request: paired by the migration', async () => {
    const b = await beforeTheLatch(joinPartner);
    const r = await db.consentRequest.create({ data: await proposed({ orgId, kind: 'book_vendor', payload: { vendorId }, summary: 'raw', proposerId: a, expiresAt: new Date(now().getTime() + 86_400_000) }) });
    await signRow(b, 'decline', r.id);
    await raw(r.id, b);
    await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    expect((await wedding()).pairedAt).toBeNull();
    await backfill();
    expect((await wedding()).pairedAt).not.toBeNull();
  });

  it('a workspace that never had two partners is left solo', async () => {
    await backfill();
    expect((await wedding()).pairedAt).toBeNull();
    await ok(proposeBooking(slug, { id: vendorId }));
    expect(await requests()).toMatchObject([{ status: 'approved', solo: true }]);
  });
});

// Review 2026-11-24 (S1): the latch used to be set by the next page load or proposal, so a second partner who had
// joined but not yet opened a wedding page (she must enrol a second factor first) could be removed and solo came back.
describe('pairing is latched when the second partner joins, not when someone next looks', () => {
  it('join, then removal before any page load: still two keys', async () => {
    const b = await joinPartner();
    await db.membership.delete({ where: { orgId_userId: { orgId, userId: b } } });
    await as(a);
    await ok(proposeBooking(slug, { id: vendorId }));
    expect(await requests()).toMatchObject([{ status: 'pending', solo: false }]);
    expect((await db.vendor.findUniqueOrThrow({ where: { id: vendorId } })).status).toBe('considering');
  });

  it('a member promoted to partner latches it too, and the feed says when', async () => {
    await db.membership.update({ where: { orgId_userId: { orgId, userId: helper } }, data: { role: 'owner' } });
    expect((await wedding()).pairedAt).not.toBeNull();
    expect((await log(orgId)).filter((e) => e.action === 'knotwork.wedding.paired')).toMatchObject([{ actorUserId: null, targetType: 'wedding', data: { before: { paired: false }, after: { paired: true } } }]);
  });

  it('a wedding created when there are already two partners is born paired', async () => {
    const org = await makeOrg('solo-late-wedding');
    const first = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    await addMember(org.id, 'owner', 'birch@example.test');
    await as(first);
    await ok(createWedding(org.slug, { title: 'Ash', date, timeZone: '' }));
    expect((await db.wedding.findUniqueOrThrow({ where: { orgId: org.id } })).pairedAt).not.toBeNull();
  });
});

// Review 2026-11-24 (S4): the append-only log said `twoKey: true` for an action one partner took alone.
describe('what the log says about a solo action', () => {
  it('a solo booking, contract, spend and rule change are logged as solo, not as two keys', async () => {
    await ok(proposeBooking(slug, { id: vendorId }));
    await ok(proposeContract(slug, { id: vendorId, total: '9,000' }));
    await ok(addExpense(slug, { categoryId, vendorId, description: 'Venue deposit', amount: '2,000', paidOn: '' }));
    await ok(proposeSettings(slug, { spendThreshold: '750', consentExpiryDays: '10', chaseBufferDays: '14' }));
    const entries = (await log(orgId)).filter((e) => ['knotwork.vendor.updated', 'knotwork.expense.created', 'knotwork.wedding.updated'].includes(e.action));
    expect(entries).toHaveLength(4);
    const flat = entries.map((e) => ({ ...(e.data as { after: object }).after, ...(e.data as object) }));
    for (const f of flat) expect(f).toMatchObject({ twoKey: false, solo: true });
  });
});
