import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { addVendor, approveRequest, createWedding, proposeBooking, proposeContract } from '@/app/o/[org]/wedding/actions';
import { now } from '@/core/clock';
import { addDays, todayIn } from '@/lib/knotwork/days';
import { DEMO_PARTNER_PASSWORDS, partnerRoleName } from '@/lib/knotwork/signing/roles';
import { COUPLE, seedCouple } from '../../scripts/knotwork/seed-couple';
import { addMember, makeOrg } from '../helpers/org';
import { TEST_OWNER_URL } from '../helpers/owner';
import { as, db, makeWedding, ok, ownerSql, type Couple } from './db';
import { appShaped, open, urlAs } from './signing';
import { digestFor, ensureLogin, proposed, signAs, signRow, TEST_PARTNER_PASSWORD } from './signing-logins';

// Plan step 5 (D-265), section 7 "Tests": the attacks on ConsentRequest_proven_actor, each by raw SQL after the real
// actions, as a login shaped like app_rw and again like app_sys (own nothing, the app's grants), and each going through
// when the trigger is switched off (D-197's method, the last describe). Then the legitimate paths it must not refuse.
// Migration: prisma/migrations/20261205000000_knotwork_proven_actor.
//
// The plan's other attacks live beside the code they attack: 1 to 4 as the system login in guard-d172 (finding 1);
// 5, 6, 11, 12, 13 in partner-logins-db; 9 in owner-freeze; 10 in guard-search-path and partner-logins-db; 14 in
// runtime-roles.
const TRIGGER = 'ConsentRequest_proven_actor';
const UNSIGNED_APPROVE = /knotwork signature: the decider has not signed this approve/;
const UNPROPOSED = /knotwork signature: the proposer has not signed this request/;
const NOT_ENROLLED = /this login is not enrolled for that workspace/;
const date = () => addDays(todayIn('America/Chicago', now()), 330);
const day = 86_400_000;

let app: Awaited<ReturnType<typeof appShaped>>;
const conns: Record<'rw' | 'sys', pg.Client> = {} as never;
const extra: pg.Client[] = [];
let c: Couple;
let vendorId: string;

/** One statement as an app-shaped login, the way the app writes: a transaction scoped to the workspace. */
async function run(who: pg.Client, orgId: string, q: string): Promise<number> {
  await who.query('BEGIN');
  try {
    await who.query(`SELECT set_config('app.org_id', $1, true)`, [orgId]);
    const r = await who.query(q);
    await who.query('COMMIT');
    return r.rowCount ?? 0;
  } catch (e) {
    await who.query('ROLLBACK');
    throw e;
  }
}
const approveSql = (id: string, deciderId: string) => `UPDATE "ConsentRequest" SET status = 'approved', "deciderId" = '${deciderId}', "decidedAt" = now(), "executedAt" = now() WHERE id = '${id}'`;
const soloSql = (id: string) => `UPDATE "ConsentRequest" SET status = 'approved', solo = true, "decidedAt" = now(), "executedAt" = now() WHERE id = '${id}'`;
const insertSql = (r: { id: string; orgId: string; proposerId: string; summary?: string }) =>
  `INSERT INTO "ConsentRequest" (id, "orgId", kind, payload, summary, "proposerId", "expiresAt") VALUES ('${r.id}', '${r.orgId}', 'book_vendor', '${JSON.stringify({ vendorId })}', '${r.summary ?? 'raw'}', '${r.proposerId}', now() + interval '1 day')`;
const request = (id: string) => db.consentRequest.findUniqueOrThrow({ where: { id } });
const vendor = () => db.vendor.findUniqueOrThrow({ where: { id: vendorId } });

/** Juniper proposes through the real action (signed by her own login); returns the pending request's id. */
async function propose(kind: 'book' | 'contract' = 'book'): Promise<string> {
  await as(c.a);
  await ok(kind === 'book' ? proposeBooking(c.slug, { id: vendorId }) : proposeContract(c.slug, { id: vendorId, total: '8,400.00' }));
  return (await db.consentRequest.findFirstOrThrow({ where: { orgId: c.orgId, status: 'pending', kind: kind === 'book' ? 'book_vendor' : 'sign_contract' } })).id;
}
/** A workspace with one partner, never paired (D-33), and a wedding; its partner's pending request built by SQL, signed. */
async function soloWorkspace(slug: string) {
  const org = await makeOrg(slug);
  const a = (await addMember(org.id, 'owner', `${slug}@example.test`)).id;
  await as(a);
  await ok(createWedding(org.slug, { title: 'Solo', date: date(), timeZone: '' }));
  return { orgId: org.id, a };
}
/** A partner's own login and password, opened directly: no enrolment is added for the workspace attacked. */
async function loginOf(role: string, password: string) {
  const cl = await open(urlAs(role, password));
  extra.push(cl);
  return cl;
}

/** Each attack: its setup (real actions and genuine signatures), then the one forged statement, and what refuses it. */
type Attack = { name: string; setup: () => Promise<{ orgId: string; q: string; check?: () => Promise<void> }>; refusal: RegExp };
const attacks: Attack[] = [
  {
    name: '1. approve naming the real other partner, with no signature',
    setup: async () => ({ orgId: c.orgId, q: approveSql(await propose(), c.b) }),
    refusal: UNSIGNED_APPROVE,
  },
  {
    name: '2. approve with the forger\'s own genuine signature (Juniper signs approve on her own request, names Rowan)',
    setup: async () => {
      const id = await propose();
      await signRow(c.a, 'approve', id);
      return { orgId: c.orgId, q: approveSql(id, c.b) };
    },
    refusal: UNSIGNED_APPROVE,
  },
  {
    name: '3a. insert a request with a made-up proposer',
    setup: async () => ({ orgId: c.orgId, q: insertSql({ id: crypto.randomUUID(), orgId: c.orgId, proposerId: '00000000-0000-4000-8000-000000000002' }) }),
    refusal: /knotwork signature: only a partner of this workspace can ask/,
  },
  {
    name: '3b. insert a request with the other partner as proposer, signed by the forger\'s own login',
    setup: async () => {
      const id = crypto.randomUUID();
      const digest = await digestFor({ id, orgId: c.orgId, kind: 'book_vendor', proposerId: c.b, payload: { vendorId }, summary: 'raw' });
      expect(await signAs(c.a, c.orgId, { requestId: id, action: 'propose', digest })).toBeNull();
      return { orgId: c.orgId, q: insertSql({ id, orgId: c.orgId, proposerId: c.b }) };
    },
    refusal: UNPROPOSED,
  },
  {
    name: '7a. reuse a consumed signature',
    setup: async () => {
      const id = await propose();
      await signRow(c.b, 'approve', id);
      await ownerSql(`UPDATE knotwork_private.consent_signature SET used_at = now() WHERE request_id = '${id}' AND action = 'approve'`); // as if a write had consumed it
      return { orgId: c.orgId, q: approveSql(id, c.b) };
    },
    refusal: UNSIGNED_APPROVE,
  },
  {
    name: '7b. use request X\'s signature for request Y',
    setup: async () => {
      const x = await propose('book');
      const y = await propose('contract');
      await signRow(c.b, 'approve', x);
      return { orgId: c.orgId, q: approveSql(y, c.b) };
    },
    refusal: UNSIGNED_APPROVE,
  },
  {
    name: '7c. use an 11-minute-old signature',
    setup: async () => {
      const id = await propose();
      await signRow(c.b, 'approve', id);
      await ownerSql(`UPDATE knotwork_private.consent_signature SET signed_at = signed_at - interval '11 minutes' WHERE request_id = '${id}' AND action = 'approve'`);
      return { orgId: c.orgId, q: approveSql(id, c.b) };
    },
    refusal: UNSIGNED_APPROVE,
  },
  {
    name: '7d. change the summary after signing',
    setup: async () => ({ orgId: c.orgId, q: `UPDATE "ConsentRequest" SET summary = 'Book the cheaper caterer' WHERE id = '${await propose()}'` }),
    refusal: /knotwork signature: what was proposed cannot be edited/,
  },
  {
    name: '7e. insert content other than what was signed',
    setup: async () => {
      const id = crypto.randomUUID();
      const digest = await digestFor({ id, orgId: c.orgId, kind: 'book_vendor', proposerId: c.a, payload: { vendorId }, summary: 'what Juniper read' });
      expect(await signAs(c.a, c.orgId, { requestId: id, action: 'propose', digest })).toBeNull();
      return { orgId: c.orgId, q: insertSql({ id, orgId: c.orgId, proposerId: c.a, summary: 'something else' }) };
    },
    refusal: UNPROPOSED,
  },
  {
    name: '8. solo: a solo approval with no propose signature (a request made while the trigger was not there)',
    setup: async () => {
      const s = await soloWorkspace('proven-solo');
      const r = await db.consentRequest.create({ data: await proposed({ orgId: s.orgId, kind: 'book_vendor', payload: { vendorId: crypto.randomUUID() }, summary: 'raw', proposerId: s.a, expiresAt: new Date(now().getTime() + day) }) });
      await ownerSql(`DELETE FROM knotwork_private.consent_signature WHERE request_id = '${r.id}'`);
      return { orgId: s.orgId, q: soloSql(r.id) };
    },
    refusal: UNPROPOSED,
  },
  {
    name: '15a. a never-paired workspace\'s one partner swapped for a demo user, who proposes with the public login',
    setup: async () => {
      await seedCouple();
      const juniper = await db.user.findUniqueOrThrow({ where: { email: COUPLE.juniper.email } });
      const demoOrg = await db.org.findUniqueOrThrow({ where: { slug: COUPLE.slug } });
      const s = await soloWorkspace('proven-swap-demo');
      await db.membership.update({ where: { orgId_userId: { orgId: s.orgId, userId: s.a } }, data: { userId: juniper.id } }); // not refused by owner-freeze (D-222)
      const me = await loginOf(partnerRoleName(juniper.id), DEMO_PARTNER_PASSWORDS[COUPLE.juniper.email]!);
      const id = crypto.randomUUID();
      const digest = await digestFor({ id, orgId: s.orgId, kind: 'book_vendor', proposerId: juniper.id, payload: { vendorId }, summary: 'raw' });
      await expect(me.query('SELECT knotwork_sign($1, $2, $3, $4)', ['propose', s.orgId, id, digest])).rejects.toThrow(NOT_ENROLLED);
      await me.query('SELECT knotwork_sign($1, $2, $3, $4)', ['propose', demoOrg.id, id, digest]); // genuine, for the workspace it is enrolled for
      return { orgId: s.orgId, q: insertSql({ id, orgId: s.orgId, proposerId: juniper.id }) };
    },
    refusal: UNPROPOSED,
  },
  {
    name: '15b. a never-paired workspace\'s one partner swapped for an enrolled partner of another workspace',
    setup: async () => {
      const home = await makeOrg('proven-stranger-home');
      const stranger = (await addMember(home.id, 'owner', 'stranger@example.test')).id;
      const role = await ensureLogin(stranger, home.id);
      const s = await soloWorkspace('proven-swap-stranger');
      await db.membership.update({ where: { orgId_userId: { orgId: s.orgId, userId: s.a } }, data: { userId: stranger } });
      const me = await loginOf(role, TEST_PARTNER_PASSWORD);
      const id = crypto.randomUUID();
      const digest = await digestFor({ id, orgId: s.orgId, kind: 'book_vendor', proposerId: stranger, payload: { vendorId }, summary: 'raw' });
      await expect(me.query('SELECT knotwork_sign($1, $2, $3, $4)', ['propose', s.orgId, id, digest])).rejects.toThrow(NOT_ENROLLED);
      await me.query('SELECT knotwork_sign($1, $2, $3, $4)', ['propose', home.id, id, digest]);
      return { orgId: s.orgId, q: insertSql({ id, orgId: s.orgId, proposerId: stranger }) };
    },
    refusal: UNPROPOSED,
  },
  {
    name: 'decline naming the other partner, with no signature',
    setup: async () => ({ orgId: c.orgId, q: `UPDATE "ConsentRequest" SET status = 'declined', "deciderId" = '${c.b}', "decidedAt" = now() WHERE id = '${await propose()}'` }),
    refusal: /knotwork signature: the decider has not signed this decline/,
  },
  {
    name: 'withdraw the other partner\'s request, with no signature',
    setup: async () => ({ orgId: c.orgId, q: `UPDATE "ConsentRequest" SET status = 'withdrawn' WHERE id = '${await propose()}'` }),
    refusal: /knotwork signature: the proposer has not signed this withdraw/,
  },
];

// seed:couple makes the demo logins only with the provisioner's or the owner's URL (seed-couple.ts); on CI's shipped
// leg the test hands it the owner's, as the operator would (the same as partner-logins-db).
const provisionerBefore = process.env.KNOTWORK_PROVISIONER_URL;
beforeAll(async () => {
  if (TEST_OWNER_URL && !provisionerBefore) process.env.KNOTWORK_PROVISIONER_URL = TEST_OWNER_URL;
  app = await appShaped();
  conns.rw = await open(urlAs(app.rw, app.password));
  conns.sys = await open(urlAs(app.sys, app.password));
});
afterAll(async () => {
  if (provisionerBefore === undefined) delete process.env.KNOTWORK_PROVISIONER_URL;
  for (const cl of Object.values(conns)) await cl.end().catch(() => {});
  await app.drop();
});
beforeEach(async () => {
  c = await makeWedding(date());
  await ok(addVendor(c.slug, { name: 'Fennel & Fig Catering', category: 'caterer', contactName: '', email: '', phone: '' }));
  vendorId = (await db.vendor.findFirstOrThrow({ where: { orgId: c.orgId } })).id;
});
afterEach(async () => {
  for (const cl of extra.splice(0)) await cl.end().catch(() => {});
  await ownerSql(`ALTER TABLE "ConsentRequest" ENABLE TRIGGER "${TRIGGER}"`);
});

describe.each(['rw', 'sys'] as const)('the attacks, as an app_%s-shaped login: refused by the database', (which) => {
  it.each(attacks.map((a) => [a.name, a] as const))('%s', async (_, attack) => {
    const { orgId, q } = await attack.setup();
    const before = await db.consentRequest.findMany({ where: { orgId }, orderBy: { id: 'asc' } });
    await expect(run(conns[which], orgId, q)).rejects.toThrow(attack.refusal);
    expect(await db.consentRequest.findMany({ where: { orgId }, orderBy: { id: 'asc' } })).toEqual(before);
  });
});

describe('the trigger is what refuses (D-197\'s method)', () => {
  it.each(attacks.map((a) => [a.name, a] as const))('with %s, and the trigger off: it goes through', async (_, attack) => {
    const { orgId, q } = await attack.setup();
    await ownerSql(`ALTER TABLE "ConsentRequest" DISABLE TRIGGER "${TRIGGER}"`);
    expect(await run(conns.rw, orgId, q)).toBe(1);
  });
});

describe.each(['rw', 'sys'] as const)('what it must not refuse, as an app_%s-shaped login', (which) => {
  it('two keys by SQL with both genuine signatures; a signed decline; a signed withdrawal; expiry with none', async () => {
    const approved = await propose('book');
    await signRow(c.b, 'approve', approved);
    expect(await run(conns[which], c.orgId, approveSql(approved, c.b))).toBe(1);

    const declined = await propose('contract');
    await signRow(c.b, 'decline', declined);
    expect(await run(conns[which], c.orgId, `UPDATE "ConsentRequest" SET status = 'declined', "deciderId" = '${c.b}', "decidedAt" = now() WHERE id = '${declined}'`)).toBe(1);

    const withdrawn = await propose('contract');
    await signRow(c.a, 'withdraw', withdrawn);
    expect(await run(conns[which], c.orgId, `UPDATE "ConsentRequest" SET status = 'withdrawn' WHERE id = '${withdrawn}'`)).toBe(1);

    const expired = await propose('contract');
    expect(await run(conns[which], c.orgId, `UPDATE "ConsentRequest" SET status = 'expired' WHERE id = '${expired}'`)).toBe(1);
    expect((await Promise.all([approved, declined, withdrawn, expired].map(request))).map((r) => r.status)).toEqual(['approved', 'declined', 'withdrawn', 'expired']);
  });

  it('a write that rolls back gives the signature back: the same signature approves inside its window', async () => {
    const id = await propose();
    await signRow(c.b, 'approve', id);
    const cl = conns[which];
    await cl.query('BEGIN');
    await cl.query(`SELECT set_config('app.org_id', $1, true)`, [c.orgId]);
    await cl.query(approveSql(id, c.b));
    await cl.query('ROLLBACK'); // the execution was refused after the approval
    expect((await request(id)).status).toBe('pending');
    expect(await run(cl, c.orgId, approveSql(id, c.b))).toBe(1);
    // Once used, the same signature does nothing more: a second request with it is still refused.
    const other = await propose('contract');
    await expect(run(cl, c.orgId, approveSql(other, c.b))).rejects.toThrow(UNSIGNED_APPROVE);
  });
});

describe('through the real actions', () => {
  it('attack 16: Juniper signs approve on her own request before Rowan does; Rowan\'s approval still goes through', async () => {
    const id = await propose();
    await signRow(c.a, 'approve', id);
    await as(c.b);
    await ok(approveRequest(c.slug, { id }));
    expect(await request(id)).toMatchObject({ status: 'approved', deciderId: c.b });
    expect(await vendor()).toMatchObject({ status: 'booked', bookedRequestId: id });
  });

  it('the proposer is checked at insert only: Rowan approves after Juniper has left the workspace', async () => {
    const id = await propose();
    await db.membership.delete({ where: { orgId_userId: { orgId: c.orgId, userId: c.a } } });
    await as(c.b);
    await ok(approveRequest(c.slug, { id }));
    expect(await request(id)).toMatchObject({ status: 'approved', deciderId: c.b, proposerId: c.a });
  });

  it('the unsigned first answer writes nothing: no request exists until Juniper has signed it', async () => {
    await as(c.a);
    const real = await vi.importActual<typeof import('@/app/o/[org]/wedding/actions')>('@/app/o/[org]/wedding/actions');
    const first = (await real.proposeBooking(c.slug, { id: vendorId })) as { sign: { requestId: string; action: string; digest: string }[] };
    expect(first.sign.map((s) => s.action)).toEqual(['propose']);
    expect(await db.consentRequest.count({ where: { orgId: c.orgId } })).toBe(0);
  });
});
