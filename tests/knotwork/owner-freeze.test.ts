import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { setRole } from '@/app/o/[org]/settings/members/actions';
import { approveRequest, addVendor, createWedding, proposeBooking } from '@/app/o/[org]/wedding/actions';
import { now } from '@/core/clock';
import { addDays, todayIn } from '@/lib/knotwork/days';
import { resetAuthTables } from '../helpers/auth';
import { addMember, makeOrg, roleOf } from '../helpers/org';
import { ownerSql, TEST_OWNER_URL } from '../helpers/owner';
import { as, db, makeWedding, ok, type Couple } from './db';

// D-220 (owner decision Q6 of the per-person-roles plan; plan section 3 "The owner set", section 7 step 3 and attack 9):
// the owner set is frozen at two once paired. Each attack is raw SQL as the owner role, past all application code, and
// sits beside the legitimate path it must not refuse. Migration: 20261203000000_knotwork_owner_freeze. With its trigger
// switched off, each attack goes through (the last describe block).
const MIGRATION = 'prisma/migrations/20261203000000_knotwork_owner_freeze/migration.sql';
const FULL = /already has its two partners; nobody else can become one/;
const MOVED = /a partner's membership cannot be moved to another person or workspace/;
const TWO = /a wedding has at most two partners/;
const sql = ownerSql; // the owner, also where the app's own logins are not (CI's shipped leg, D-246)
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
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${c.orgId}' WHERE "orgId" = '${other.id}' AND "userId" = '${olive}'`)).rejects.toThrow(MOVED);
    // a helper row of another workspace re-pointed here AND promoted in one statement
    const pip = (await addMember(other.id, 'member', 'pip@example.test')).id;
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${c.orgId}', "role" = 'owner' WHERE "orgId" = '${other.id}' AND "userId" = '${pip}'`)).rejects.toThrow(MOVED);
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

// Found by the independent review of this change (D-224), each reproduced there before the fix.
describe('the review\'s findings', () => {
  const url = (TEST_OWNER_URL || process.env.DIRECT_URL || process.env.DATABASE_URL_SYSTEM || process.env.DATABASE_URL)!;
  const opened: pg.Client[] = [];
  const session = async () => {
    const cl = new pg.Client({ connectionString: url });
    await cl.connect();
    opened.push(cl);
    return cl;
  };
  afterAll(async () => {
    for (const cl of opened) await cl.end().catch(() => {});
  });
  const ownerRow = `INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ($1, $2, 'owner', now())`;
  const STALE = /could not serialize access due to concurrent update/;

  it('a REPEATABLE READ transaction whose snapshot is older than the wedding cannot add an owner by it (a row lock alone let it through)', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-stale-a');
    const a = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    const [b, m] = [await newUser('birch@example.test'), await newUser('mallory@example.test')];
    const stale = await session();
    await stale.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await stale.query('SELECT count(*) FROM "Org"'); // the snapshot: one owner, no wedding
    await as(a);
    await ok(createWedding(org.slug, { title: 'Ash', date: date(), timeZone: '' }));
    await insertOwner(org.id, b); // paired
    await expect(stale.query(ownerRow, [org.id, m])).rejects.toThrow(STALE);
    await stale.query('ROLLBACK');
    expect(await owners(org.id)).toEqual([a, b].sort());
  });

  it('nor can a wedding be created from a snapshot older than a third owner', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-stale-b');
    const a = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    await addMember(org.id, 'owner', 'birch@example.test');
    const m = await newUser('mallory@example.test');
    const stale = await session();
    await stale.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await stale.query('SELECT count(*) FROM "Org"'); // the snapshot: two owners, no wedding
    await insertOwner(org.id, m); // allowed: there is no wedding yet
    await expect(stale.query(`INSERT INTO "Wedding" ("id", "orgId", "title", "date", "createdById", "updatedAt") VALUES (gen_random_uuid(), $1, 'stale', current_date + 300, $2, now())`, [org.id, a])).rejects.toThrow(STALE);
    await stale.query('ROLLBACK');
    expect(await db.wedding.findUnique({ where: { orgId: org.id } })).toBeNull();
  });

  it('an owner row never changes workspace, wedding or not: so a second owner cannot arrive past the latch', async () => {
    const s = await solo();
    const other = await makeOrg('freeze-no-wedding-move');
    const olive = (await addMember(other.id, 'owner', 'olive@example.test')).id;
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${s.orgId}' WHERE "orgId" = '${other.id}' AND "userId" = '${olive}'`)).rejects.toThrow(MOVED); // into a never-paired wedding
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${other.id}' WHERE "orgId" = '${s.orgId}' AND "userId" = '${s.a}'`)).rejects.toThrow(MOVED); // out of one
    const third = await makeOrg('freeze-no-wedding-third');
    await expect(sql(`UPDATE "Membership" SET "orgId" = '${third.id}' WHERE "orgId" = '${other.id}' AND "userId" = '${olive}'`)).rejects.toThrow(MOVED); // between two workspaces with no wedding
    await sql(`UPDATE "Membership" SET "orgId" = '${third.id}' WHERE "orgId" = '${s.orgId}' AND "userId" = '${s.helper}'`); // a helper's row is not an owner row
    expect((await wedding(s.orgId)).pairedAt).toBeNull();
    expect(await owners(s.orgId)).toEqual([s.a]);
  });

  it('under row-level security the rule cannot be shown the wrong workspace: the setting flipped inside the statement changes nothing', async () => {
    const c = await makeWedding(date());
    const other = await makeOrg('freeze-rls-other');
    const role = `kwfreeze_${(await db.$queryRaw<{ d: string }[]>`SELECT current_database() AS d`)[0]!.d}`.replace(/[^a-z0-9_]/gi, '_').slice(0, 63);
    const own = await session();
    await own.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE "${role}" NOLOGIN NOBYPASSRLS NOSUPERUSER; END IF; END $$`);
    await own.query(`GRANT "${role}" TO CURRENT_USER; GRANT USAGE ON SCHEMA public TO "${role}"; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"`);
    try {
      await own.query('BEGIN');
      await own.query(`SELECT set_config('app.org_id', $1, true)`, [c.orgId]);
      await own.query(`SET LOCAL ROLE "${role}"`);
      // USING sees this workspace; the SET expression flips the setting before the trigger runs; WITH CHECK then passes for the other.
      await expect(own.query(`UPDATE "Membership" SET "orgId" = $2::uuid, "updatedAt" = now() + (length(set_config('app.org_id', $2::text, true)) * 0) * interval '1 second' WHERE "orgId" = $1::uuid AND "userId" = $3::uuid`, [c.orgId, other.id, c.b])).rejects.toThrow(MOVED);
    } finally {
      await own.query('ROLLBACK');
      await own.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    }
    expect(await owners(c.orgId)).toEqual([c.a, c.b].sort());
  });

  it('D-267, D-289: the latch cannot be blinded under row-level security by a setting flipped in RETURNING (the AFTER trigger runs after it)', async () => {
    const s = await solo('latch-rls');
    const other = await makeOrg('latch-rls-other');
    const b = await newUser('rowan@example.test');
    const role = `kwlatch_${(await db.$queryRaw<{ d: string }[]>`SELECT current_database() AS d`)[0]!.d}`.replace(/[^a-z0-9_]/gi, '_').slice(0, 63);
    const own = await session();
    await own.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN CREATE ROLE "${role}" NOLOGIN NOBYPASSRLS NOSUPERUSER; END IF; END $$`);
    await own.query(`GRANT "${role}" TO CURRENT_USER; GRANT USAGE ON SCHEMA public TO "${role}"; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO "${role}"; GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO "${role}"`);
    try {
      for (const flip of [other.id, '']) {
        await own.query('BEGIN');
        await own.query(`SELECT set_config('app.org_id', $1, true)`, [s.orgId]);
        await own.query(`SET LOCAL ROLE "${role}"`);
        const r = await own.query(`${ownerRow} RETURNING set_config('app.org_id', $3::text, true) AS flipped`, [s.orgId, b, flip]);
        expect(r.rows[0].flipped).toBe(flip);
        expect((await own.query(`SELECT current_setting('app.org_id', true) AS v`)).rows[0].v).toBe(flip); // the caller's setting is left as it set it
        await own.query(`SELECT set_config('app.org_id', $1, true)`, [s.orgId]);
        expect((await own.query(`SELECT "pairedAt" FROM "Wedding" WHERE "orgId" = $1`, [s.orgId])).rows[0].pairedAt).not.toBeNull();
        await own.query('ROLLBACK');
      }
    } finally {
      await own.query('ROLLBACK');
      await own.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    }
    expect(await owners(s.orgId)).toEqual([s.a]);
  });

  it('writing a partner\'s own row again (an upsert) is nobody arriving', async () => {
    const c = await makeWedding(date());
    await sql(`INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ('${c.orgId}', '${c.b}', 'owner', now()) ON CONFLICT ("orgId", "userId") DO UPDATE SET "role" = 'owner', "updatedAt" = now()`);
    await sql(`INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ('${c.orgId}', '${c.b}', 'owner', now()) ON CONFLICT DO NOTHING`);
    // ... and a helper is still not promoted by one
    await expect(sql(`INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ('${c.orgId}', '${c.helper}', 'owner', now()) ON CONFLICT ("orgId", "userId") DO UPDATE SET "role" = 'owner'`)).rejects.toThrow(FULL);
    expect(await owners(c.orgId)).toEqual([c.a, c.b].sort());
  });
});

// Carried unchanged from PR #22 (branch review-fix/pr-18). Its "D-265" is that branch's number; on main the fix is D-275
// (a new migration, 20261206000000_knotwork_owner_freeze_lock), and these three tests fail against the old trigger.
// Found by the second independent review (pre-merge, D-265), each reproduced there on a scratch database before the fix.
// The INSERT branch used to say "this person is already an owner here, so nobody arrives" from a plain read. A plain
// read can see a row that is being deleted, or that was deleted after this transaction's snapshot; the insert then
// went through unjudged. The function now locks that row (FOR UPDATE) before it believes it.
describe('the second review\'s finding: a partner row that is going, or gone, is not "already there"', () => {
  const url = (TEST_OWNER_URL || process.env.DIRECT_URL || process.env.DATABASE_URL_SYSTEM || process.env.DATABASE_URL)!; // as the other block (main's form)
  const opened: pg.Client[] = [];
  const session = async () => {
    const cl = new pg.Client({ connectionString: url });
    await cl.connect();
    opened.push(cl);
    return cl;
  };
  afterAll(async () => {
    for (const cl of opened) await cl.end().catch(() => {});
  });
  const ownerRow = `INSERT INTO "Membership" ("orgId", "userId", "role", "updatedAt") VALUES ($1, $2, 'owner', now())`;
  const STALE = /could not serialize access due to concurrent update/;
  /** Waits until the session with this backend pid is blocked on a lock, so the other side's COMMIT really is a race. */
  async function blocked(pid: number) {
    const watcher = await session(); // as the owner: a login that owns nothing (app_sys, PR #20) is not shown another session's wait
    for (let i = 0; i < 200; i++) {
      const r = (await watcher.query<{ w: string | null }>('SELECT wait_event_type AS w FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0];
      if (r?.w === 'Lock') return;
      await new Promise((res) => setTimeout(res, 25));
    }
    throw new Error('the insert never waited on the other transaction');
  }
  const pidOf = async (cl: pg.Client) => (await cl.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;

  it('a removed partner does not come back through a snapshot older than the removal (REPEATABLE READ)', async () => {
    const c = await makeWedding(date());
    const stale = await session();
    await stale.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await stale.query('SELECT count(*) FROM "Membership"'); // the snapshot: both partners
    await db.membership.delete({ where: { orgId_userId: { orgId: c.orgId, userId: c.b } } }); // removal is allowed, and final
    try {
      await expect(stale.query(ownerRow, [c.orgId, c.b])).rejects.toThrow(STALE);
    } finally {
      await stale.query('ROLLBACK'); // also when the assertion fails: an open transaction would hang the next test's TRUNCATE
    }
    expect(await owners(c.orgId)).toEqual([c.a]);
  });

  it('nor by an insert that races the removal (READ COMMITTED)', async () => {
    const c = await makeWedding(date());
    const [remover, racer] = [await session(), await session()];
    const racerPid = await pidOf(racer);
    await remover.query('BEGIN');
    await remover.query('DELETE FROM "Membership" WHERE "orgId" = $1 AND "userId" = $2', [c.orgId, c.b]); // not yet committed
    const refused = expect(racer.query(ownerRow, [c.orgId, c.b])).rejects.toThrow(FULL);
    try {
      await blocked(racerPid);
    } finally {
      await remover.query('COMMIT');
    }
    await refused;
    expect(await owners(c.orgId)).toEqual([c.a]);
  });

  it('and a third owner does not ride in on a row deleted beside the wedding\'s creation', async () => {
    await resetAuthTables();
    const org = await makeOrg('freeze-race-third');
    const a = (await addMember(org.id, 'owner', 'ash@example.test')).id;
    const b = (await addMember(org.id, 'owner', 'birch@example.test')).id;
    const m = (await addMember(org.id, 'owner', 'mallory@example.test')).id; // three owners, no wedding: the template's
    const [maker, racer] = [await session(), await session()];
    const racerPid = await pidOf(racer);
    await maker.query('BEGIN');
    await maker.query('DELETE FROM "Membership" WHERE "orgId" = $1 AND "userId" = $2', [org.id, m]);
    await maker.query(`INSERT INTO "Wedding" ("id", "orgId", "title", "date", "createdById", "updatedAt") VALUES (gen_random_uuid(), $1, 'race', current_date + 300, $2, now())`, [org.id, a]); // two owners: born paired
    const refused = expect(racer.query(ownerRow, [org.id, m])).rejects.toThrow(FULL);
    try {
      await blocked(racerPid);
    } finally {
      await maker.query('COMMIT');
    }
    await refused;
    expect((await wedding(org.id)).pairedAt).not.toBeNull();
    expect(await owners(org.id)).toEqual([a, b].sort());
  });
});

describe('the triggers are what refuses (D-197\'s method)', () => {
  it('with Membership_owner_freeze_locked off, every membership attack goes through', async () => {
    const c = await makeWedding(date());
    const mallory = await newUser('mallory@example.test');
    const nora = await newUser('nora@example.test');
    // D-276: the trigger on the table since 20261206000000_knotwork_owner_freeze_lock (it replaced Membership_owner_freeze).
    await sql('ALTER TABLE "Membership" DISABLE TRIGGER "Membership_owner_freeze_locked"');
    try {
      await insertOwner(c.orgId, mallory); // a third owner
      await sql(`UPDATE "Membership" SET "role" = 'owner' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.helper}'`); // a fourth, by promotion
      await sql(`UPDATE "Membership" SET "userId" = '${nora}' WHERE "orgId" = '${c.orgId}' AND "userId" = '${c.b}'`); // a partner row re-pointed
      const other = await makeOrg('freeze-off-other');
      const olive = (await addMember(other.id, 'owner', 'olive@example.test')).id;
      await sql(`UPDATE "Membership" SET "orgId" = '${c.orgId}' WHERE "orgId" = '${other.id}' AND "userId" = '${olive}'`); // another workspace's owner row moved in
      await sql(`DELETE FROM "Membership" WHERE "orgId" = '${c.orgId}' AND "userId" = '${olive}'`);
    } finally {
      await sql('ALTER TABLE "Membership" ENABLE TRIGGER "Membership_owner_freeze_locked"');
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
  it('every function pins search_path with pg_temp last, and the two freeze triggers on the tables now are on', async () => {
    // D-276: knotwork_owner_freeze() is still there, unattached; the lock migration adds knotwork_owner_freeze_locked()
    // and moves "Membership" to the trigger "Membership_owner_freeze_locked". The old trigger is gone.
    const fns = await db.$queryRaw<{ proname: string; proconfig: string[] | null; prosecdef: boolean }[]>`SELECT proname, proconfig, prosecdef FROM pg_proc WHERE proname IN ('knotwork_owner_freeze', 'knotwork_owner_freeze_locked', 'knotwork_wedding_owner_freeze') ORDER BY 1`;
    expect(fns).toEqual([
      { proname: 'knotwork_owner_freeze', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
      { proname: 'knotwork_owner_freeze_locked', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
      { proname: 'knotwork_wedding_owner_freeze', proconfig: ['search_path=pg_catalog, public, pg_temp'], prosecdef: false },
    ]);
    const triggers = await db.$queryRaw<{ tgname: string; tgenabled: string; fn: string }[]>`SELECT tgname, tgenabled::text, tgfoid::regproc::text AS fn FROM pg_trigger WHERE tgname IN ('Membership_owner_freeze', 'Membership_owner_freeze_locked', 'Wedding_owner_freeze') ORDER BY 1`;
    expect(triggers).toEqual([
      { tgname: 'Membership_owner_freeze_locked', tgenabled: 'O', fn: 'knotwork_owner_freeze_locked' },
      { tgname: 'Wedding_owner_freeze', tgenabled: 'O', fn: 'knotwork_wedding_owner_freeze' },
    ]);
  });
});

// D-275 (Shane, chat 2026-12-06): the lock as a NEW migration with a NEW function and trigger, the old trigger dropped
// there, and the applied migration and its function untouched (D-196).
describe('the lock migration (D-275, D-196)', () => {
  const LOCK = 'prisma/migrations/20261206000000_knotwork_owner_freeze_lock/migration.sql';
  const strip = (s: string) => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();
  const body = (s: string, fn: string) => {
    const from = s.indexOf(`CREATE FUNCTION ${fn}()`);
    expect(from, fn).toBeGreaterThanOrEqual(0);
    return s.slice(s.indexOf('$$', from) + 2, s.indexOf('$$;', from));
  };
  const old = readFileSync(MIGRATION, 'utf8');
  const lock = readFileSync(LOCK, 'utf8');
  const code = strip(lock);
  it('creates one function and one trigger, drops only the old Membership trigger, and replaces no function', () => {
    expect(code).not.toMatch(/CREATE OR REPLACE|DROP FUNCTION|ALTER FUNCTION|ALTER TABLE/);
    expect(code.match(/CREATE FUNCTION/g)).toHaveLength(1);
    expect(code).toContain('CREATE FUNCTION knotwork_owner_freeze_locked() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$');
    expect(code.match(/CREATE TRIGGER/g)).toHaveLength(1);
    expect(code).toContain('CREATE TRIGGER "Membership_owner_freeze_locked" BEFORE INSERT OR UPDATE ON "Membership" FOR EACH ROW EXECUTE FUNCTION knotwork_owner_freeze_locked();');
    expect(code.match(/DROP /g)).toHaveLength(1);
    expect(code).toContain('DROP TRIGGER "Membership_owner_freeze" ON "Membership";');
    // The new trigger exists before the old one goes: the table is never without one.
    expect(code.indexOf('CREATE TRIGGER')).toBeLessThan(code.indexOf('DROP TRIGGER'));
  });
  it('takes the table lock first (D-286, D-287): no lock upgrade to deadlock on, and nothing runs outside a transaction', () => {
    // First statement of the file. Without it, CREATE TRIGGER then DROP TRIGGER upgraded the lock and an app session that
    // had read "Membership" and then wrote it was aborted (40P01). LOCK TABLE is refused outside a transaction block, so
    // a statement-by-statement run stops here, before anything is created.
    expect(code.startsWith('LOCK TABLE "Membership" IN ACCESS EXCLUSIVE MODE; CREATE FUNCTION knotwork_owner_freeze_locked()')).toBe(true);
    expect(code.match(/LOCK TABLE/g)).toHaveLength(1);
  });
  it('the app\'s login may lock a membership row: FOR UPDATE needs UPDATE as well as INSERT, or no owner could be added (D-278)', async () => {
    const [r] = await db.$queryRaw<{ ok: boolean }[]>`SELECT has_table_privilege(current_user, '"Membership"', 'INSERT') AND has_table_privilege(current_user, '"Membership"', 'UPDATE') AS ok`;
    expect(r!.ok).toBe(true);
  });
  it('the new function is the old one but for the lock: PERFORM ... FOR UPDATE; IF FOUND in place of the EXISTS read', () => {
    const before = strip(body(old, 'knotwork_owner_freeze'));
    const after = strip(body(lock, 'knotwork_owner_freeze_locked'));
    const read = `IF arrives AND EXISTS (SELECT 1 FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."userId" = NEW."userId" AND m."role" = 'owner') THEN RETURN NEW; END IF;`;
    const locked = `IF arrives THEN PERFORM 1 FROM "Membership" m WHERE m."orgId" = NEW."orgId" AND m."userId" = NEW."userId" AND m."role" = 'owner' FOR UPDATE; IF FOUND THEN RETURN NEW; END IF; END IF;`;
    expect(before.split(read)).toHaveLength(2);
    expect(after).toBe(before.replace(read, locked));
  });
});
