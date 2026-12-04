import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { setRole } from '@/app/o/[org]/settings/members/actions';
import { approveRequest, addVendor, createWedding, proposeBooking } from '@/app/o/[org]/wedding/actions';
import { now } from '@/core/clock';
import { addDays, todayIn } from '@/lib/knotwork/days';
import { resetAuthTables } from '../helpers/auth';
import { addMember, makeOrg, roleOf } from '../helpers/org';
import { as, db, makeWedding, ok, type Couple } from './db';

// D-220 (owner decision Q6 of the per-person-roles plan; plan section 3 "The owner set", section 7 step 3 and attack 9):
// the owner set is frozen at two once paired. Each attack is raw SQL as the owner role, past all application code, and
// sits beside the legitimate path it must not refuse. Migration: 20261203000000_knotwork_owner_freeze. With its trigger
// switched off, each attack goes through (the last describe block).
const MIGRATION = 'prisma/migrations/20261203000000_knotwork_owner_freeze/migration.sql';
const FULL = /already has its two partners; nobody else can become one/;
const MOVED = /a partner's membership cannot be moved to another person or workspace/;
const TWO = /a wedding has at most two partners/;
const sql = (q: string) => db.$executeRawUnsafe(q);
const date = () => addDays(todayIn('America/Chicago', now()), 330);
const owners = async (orgId: string) => (await db.membership.findMany({ where: { orgId, role: 'owner' }, select: { userId: true } })).map((m) => m.userId).sort();
const newUser = async (email: string) => (await db.user.create({ data: { email, totpEnrolledAt: now() } })).id;
const insertOwner = (orgId: string, userId: string) => sql(`INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ('${orgId}', '${userId}', 'owner', now())`);
const wedding = (orgId: string) => db.wedding.findUniqueOrThrow({ where: { orgId } });

/** One owner, one helper and a wedding that has never been paired. */
async function solo(slug = 'freeze-solo') {
  await resetAuthTables();
  const org = await makeOrg(slug);
  const a = (await addMember(org.id, 'owner', `${slug}-a@example.test`)).id;
  const helper = (await addMember(org.id, 'member', `${slug}-helper@example.test`)).id;
  await as(a);
  await ok(createWedding(org.slug, { title: 'Juniper', date: date(), timeZone: '' }));
  return { slug: org.slug, orgId: org.id, a, helper };
}

describe('a paired wedding: nobody else becomes a partner', () => {
  let c: Couple;
  beforeEach(async () => {
    c = await makeWedding(date());
    expect((await wedding(c.orgId)).pairedAt).not.toBeNull();
  });

  it('a new owner by raw SQL is refused', async () => {
    const mallory = await newUser('mallory@example.test');
    await expect(insertOwner(c.orgId, mallory)).rejects.toThrow(FULL);
    expect(await owners(c.orgId)).toEqual([c.a, c.b].sort());
  });

  it('promoting the helper is refused, by raw SQL and through the template action', async () => {
    await expect(sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.helper}'`)).rejects.toThrow(FULL);
    await as(c.a);
    await expect(setRole(c.slug, { userId: c.helper, role: 'owner' })).rejects.toThrow(FULL); // the database is the rule; the template page has no sentence for it (D-221)
    expect(await roleOf(c.orgId, c.helper)).toBe('member');
  });

  it('remove a partner, then add another: refused; the one who is left cannot approve alone', async () => {
    await db.membership.delete({ where: { orgId_userId: { orgId: c.orgId, userId: c.b } } }); // removal is still allowed
    const mallory = await newUser('mallory@example.test');
    await expect(insertOwner(c.orgId, mallory)).rejects.toThrow(FULL);
    await expect(sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.helper}'`)).rejects.toThrow(FULL);
    await expect(insertOwner(c.orgId, c.b)).rejects.toThrow(FULL); // not even the partner who left: replacing a partner is an operator act
    expect(await owners(c.orgId)).toEqual([c.a]);
    await as(c.a);
    await ok(addVendor(c.slug, { name: 'Cedar Hollow Barn', category: 'venue', contactName: '', email: '', phone: '' }));
    const vendorId = (await db.vendor.findFirstOrThrow({ where: { orgId: c.orgId } })).id;
    await ok(proposeBooking(c.slug, { id: vendorId }));
    expect(await db.consentRequest.findMany({ where: { orgId: c.orgId } })).toMatchObject([{ status: 'pending', solo: false }]);
  });

  it('a demoted partner does not come back', async () => {
    await sql(`UPDATE "Membership" SET "role" = 'member' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`); // demotion is a removal: allowed
    await expect(sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`)).rejects.toThrow(FULL);
    expect(await owners(c.orgId)).toEqual([c.a]);
  });

  it('re-pointing a partner row at another person is refused (the role never changes, so the old latch never saw it)', async () => {
    const mallory = await newUser('mallory@example.test');
    await expect(sql(`UPDATE "Membership" SET "userId" = '${mallory}' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`)).rejects.toThrow(MOVED);
    await expect(sql(`UPDATE "Membership" SET "userId" = '${mallory}', "role" = 'member' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`)).rejects.toThrow(MOVED);
    expect(await owners(c.orgId)).toEqual([c.a, c.b].sort());
  });

  it('re-pointing a partner row at another workspace, or another workspace\'s owner row at this one, is refused', async () => {
    const other = await makeOrg('freeze-other');
    const olive = (await addMember(other.id, 'owner', 'olive@example.test')).id;
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${other.id}' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`)).rejects.toThrow(MOVED);
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${c.orgId}' WHERE "orgId" = '${other.id}' AND "userId" = '${olive}'`)).rejects.toThrow(FULL);
    // a helper row of another workspace re-pointed here AND promoted in one statement
    const pip = (await addMember(other.id, 'member', 'pip@example.test')).id;
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${c.orgId}', "role" = 'owner' WHERE "orgId" = '${other.id}' AND "userId" = '${pip}'`)).rejects.toThrow(FULL);
    expect(await owners(c.orgId)).toEqual([c.a, c.b].sort());
  });

  it('what is not frozen: helpers come, change and go; two keys still work', async () => {
    const quill = (await addMember(c.orgId, 'member', 'quill@example.test')).id;
    await sql(`UPDATE "Membership" SET "role" = 'admin' WHERE "orgId" = '${c.orgId}' AND "userId" = '${quill}'`);
    await sql(`UPDATE "Membership" SET "role" = 'member' WHERE "orgId" = '${c.orgId}' AND "userId" = '${quill}'`);
    await db.membership.delete({ where: { orgId_userId: { orgId: c.orgId, userId: quill } } });
    await sql(`UPDATE "Membership" SET "updatedAt" = now() WHERE "orgId" = '${c.orgId}'`); // a write that moves nobody touches every row, the partners' too
    await as(c.a);
    await ok(addVendor(c.slug, { name: 'Cedar Hollow Barn', category: 'venue', contactName: '', email: '', phone: '' }));
    const vendorId = (await db.vendor.findFirstOrThrow({ where: { orgId: c.orgId } })).id;
    await ok(proposeBooking(c.slug, { id: vendorId }));
    await as(c.b);
    await ok(approveRequest(c.slug, { id: (await db.consentRequest.findFirstOrThrow({ where: { orgId: c.orgId } })).id }));
    expect(await db.consentRequest.findMany({ where: { orgId: c.orgId } })).toMatchObject([{ status: 'approved', deciderId: c.b }]);
  });
});

describe('a wedding that has never been paired', () => {
  it('the second partner still joins, by a new membership or by promotion, and that pairs it', async () => {
    const s = await solo();
    const b = await newUser('rowan@example.test');
    await insertOwner(s.orgId, b);
    expect((await wedding(s.orgId)).pairedAt).not.toBeNull();
    expect(await owners(s.orgId)).toEqual([s.a, b].sort());

    const t = await solo('freeze-solo-two');
    await as(t.a);
    await ok(setRole(t.slug, { userId: t.helper, role: 'owner' })); // the template action, unchanged
    expect((await wedding(t.orgId)).pairedAt).not.toBeNull();
    await expect(insertOwner(t.orgId, await newUser('late@example.test'))).rejects.toThrow(FULL);
  });

  it('a third owner before pairing is refused (two owners and no latch only exist if the latch was off)', async () => {
    const s = await solo();
    const b = await newUser('rowan@example.test');
    await sql('ALTER TABLE "Membership" DISABLE TRIGGER "Membership_pairing_latch"');
    try {
      await insertOwner(s.orgId, b);
    } finally {
      await sql('ALTER TABLE "Membership" ENABLE TRIGGER "Membership_pairing_latch"');
    }
    expect((await wedding(s.orgId)).pairedAt).toBeNull();
    await expect(insertOwner(s.orgId, await newUser('mallory@example.test'))).rejects.toThrow(TWO);
    await expect(sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${s.orgId}' AND "userId" = '${s.helper}'`)).rejects.toThrow(TWO);
    expect(await owners(s.orgId)).toEqual([s.a, b].sort());
  });

  it('swapping the one partner for someone else is not refused here (the plan closes it at enrolment: attack 15, step 5)', async () => {
    const s = await solo();
    const mallory = await newUser('mallory@example.test');
    await sql(`UPDATE "Membership" SET "userId" = '${mallory}' WHERE "orgId" = '${s.orgId}' AND "userId" = '${s.a}'`);
    expect(await owners(s.orgId)).toEqual([mallory]); // recorded, not closed: D-222
    expect((await wedding(s.orgId)).pairedAt).toBeNull();
  });
});

describe('a workspace and its wedding', () => {
  it('a workspace with no wedding is the template\'s: any number of owners', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-no-wedding');
    for (const n of [1, 2, 3, 4]) await addMember(org.id, 'owner', `owner-${n}@example.test`);
    expect(await owners(org.id)).toHaveLength(4);
  });

  it('a wedding cannot be created where there are already more than two owners; with two it is born paired', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-three');
    const first = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    await addMember(org.id, 'owner', 'birch@example.test');
    const third = (await addMember(org.id, 'owner', 'cedar@example.test')).id;
    await as(first);
    await expect(createWedding(org.slug, { title: 'Three', date: date(), timeZone: '' })).rejects.toThrow(/this workspace has more than two owners/);
    expect(await db.wedding.findUnique({ where: { orgId: org.id } })).toBeNull();
    await db.membership.delete({ where: { orgId_userId: { orgId: org.id, userId: third } } });
    await ok(createWedding(org.slug, { title: 'Two', date: date(), timeZone: '' }));
    expect((await wedding(org.id)).pairedAt).not.toBeNull();
  });
});

describe('the triggers are what refuses (D-197\'s method)', () => {
  it('with Membership_owner_freeze off, every membership attack goes through', async () => {
    const c = await makeWedding(date());
    const mallory = await newUser('mallory@example.test');
    const nora = await newUser('nora@example.test');
    await sql('ALTER TABLE "Membership" DISABLE TRIGGER "Membership_owner_freeze"');
    try {
      await insertOwner(c.orgId, mallory); // a third owner
      await sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.helper}'`); // a fourth, by promotion
      await sql(`UPDATE "Membership" SET "userId" = '${nora}' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`); // a partner row re-pointed
    } finally {
      await sql('ALTER TABLE "Membership" ENABLE TRIGGER "Membership_owner_freeze"');
    }
    expect(await owners(c.orgId)).toEqual([c.a, c.helper, mallory, nora].sort());
  });

  it('with Wedding_owner_freeze off, a wedding is created over three owners', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-three-off');
    const first = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    await addMember(org.id, 'owner', 'birch@example.test');
    await addMember(org.id, 'owner', 'cedar@example.test');
    await as(first);
    await sql('ALTER TABLE "Wedding" DISABLE TRIGGER "Wedding_owner_freeze"');
    try {
      await ok(createWedding(org.slug, { title: 'Three', date: date(), timeZone: '' }));
    } finally {
      await sql('ALTER TABLE "Wedding" ENABLE TRIGGER "Wedding_owner_freeze"');
    }
    expect(await owners(org.id)).toHaveLength(3);
  });
});

describe('the migration (D-196, D-209)', () => {
  const file = readFileSync(MIGRATION, 'utf8');
  const code = file.replace(/--[^\n]*/g, '');
  it('adds triggers and replaces nothing', () => {
    expect(code).not.toMatch(/CREATE OR REPLACE|DROP (TRIGGER|FUNCTION)|ALTER FUNCTION/);
    expect(code.match(/CREATE FUNCTION/g)).toHaveLength(2);
    expect(code.match(/CREATE TRIGGER/g)).toHaveLength(2);
  });
  it('both functions pin search_path with pg_temp last, and both triggers are on', async () => {
    const fns = await db.$queryRaw<{ proname: string; proconfig: string[] | null; prosecdef: boolean }[]>`SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname IN ('knotwork_owner_freeze', 'knotwork_wedding_owner_freeze') ORDER BY 1`;
    expect(fns).toEqual([
      { proname: 'knotwork_owner_freeze', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
      { proname: 'knotwork_wedding_owner_freeze', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
    ]);
    const triggers = await db.$queryRaw<{ tgname: string; tgenabled: string }[]>`SELECT tgname, tgenabled::text FROM pg_trigger WHERE tgname IN ('Membership_owner_freeze', 'Wedding_owner_freeze') ORDER BY 1`;
    expect(triggers).toEqual([{ tgname: 'Membership_owner_freeze', tgenabled: 'O' }, { tgname: 'Wedding_owner_freeze', tgenabled: 'O' }]);
    // BEFORE INSERT triggers fire in name order: the freeze runs after the wedding is (or is not) born paired.
    expect('Wedding_born_paired' < 'Wedding_owner_freeze').toBe(true);
  });
});
