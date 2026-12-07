import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { sealSecret } from '@/core/auth/secret-box';
import { now } from '@/core/clock';
import { db } from '@/core/db'; // importing it is what refuses a cloud database (INV-18)
import { withOrg, type Tx } from '@/core/db/rls';
import { createExpense, takeSnapshot } from '@/lib/knotwork/budget-store';
import { logChange } from '@/lib/knotwork/changelog';
import { NeedsSignature, type SignRequest } from '@/lib/knotwork/consent/signature';
import { decide, propose } from '@/lib/knotwork/consent/store';
import { DEMO_PARTNER_PASSWORDS, partnerRoleName } from '@/lib/knotwork/signing/roles';
import { requireWedding } from '@/lib/knotwork/context';
import { addDays, dbOfDay, todayIn, type Day } from '@/lib/knotwork/days';
import { addFunder, addPledge, allocate, linkFunder, receive } from '@/lib/knotwork/funding/store';
import { addItem, contribute } from '@/lib/knotwork/gifts/store';
import { applyRsvp, importHouseholds, releaseWave, savePlan, setReminderChannel } from '@/lib/knotwork/guests/store';
import { addPhoto, createEvent, moderatePhoto } from '@/lib/knotwork/photos/store';
import { addLink, claim } from '@/lib/knotwork/registry/store';
import { acknowledgeGift, logGift } from '@/lib/knotwork/thanks/store';
import { STARTERS } from '@/lib/knotwork/contingency/schema';
import { createPlan } from '@/lib/knotwork/contingency/store';
import { moveNameChange, startNameChange } from '@/lib/knotwork/namechange/store';
import { processUpload, type Processed } from '@/lib/knotwork/uploads/process';
import { hashToken } from '@/core/tokens';
import { createWedding } from '@/lib/knotwork/schedule/store';
import { addRule, addTable, generateSeating } from '@/lib/knotwork/seating/store';
import { addAttachment } from '@/lib/knotwork/vendors/attachments';
import { makeVendorLink } from '@/lib/knotwork/vendors/link';
import { addPayment, generateBrief, updateVendor } from '@/lib/knotwork/vendors/store';
import { DEMO_TOTP_SECRET } from '../seed-demo';
import { ensureDemoLogins } from './operator/lib';

// `npm run seed:couple` (after db:setup; independent of seed:demo): the Knotwork demo seed (PRD Phase 1 gate).
// ONE SYNTHETIC COUPLE. Every person, vendor, address and amount here is invented; none is a real person or business.
//   Juniper Vale and Rowan Ashby: the two partners (both owners).  Maple Okafor: a helper who can see the budget.
//   Hazel Vale (Phase 4, P1-2): Juniper's mother, a helper linked to the funder "Hazel & Oren Vale"; she sees only what
//   that pledge paid for. Juniper also keeps one spend private until the wedding day (P1-1), and has begun her name
//   change, private to her (P1-4). A rain plan waits, not yet put into action (P1-6). The five guests who are coming
//   are seated at two tables (P1-5), and the caterer has a read-only link to its brief (D-42).
//   The wedding is 330 days from today (America/Chicago), from the default template, so the demo move of six weeks
//   has room. Venue and caterer are booked, each by a real two-key request (Juniper proposes, Rowan approves); the
//   florist is still being considered.
// The three accounts are marked isDemo so /demo can sign them in (D-18): such an account only resolves while
// DEMO_MODE=1. Idempotent: the workspace is deleted and rebuilt. One org at a time through withOrg (INV-32).

export const COUPLE = {
  slug: 'juniper-rowan',
  name: 'Juniper & Rowan',
  timeZone: 'America/Chicago',
  daysOut: 330,
  juniper: { email: 'juniper@knotwork.demo.test', name: 'Juniper Vale' },
  rowan: { email: 'rowan@knotwork.demo.test', name: 'Rowan Ashby' },
  maple: { email: 'maple@knotwork.demo.test', name: 'Maple Okafor' },
  hazel: { email: 'hazel@knotwork.demo.test', name: 'Hazel Vale' },
} as const;

type Ctx = { orgId: string; userId: string; role: 'owner'; email: string };

/**
 * The demo partners' database logins (owner decision Q7; plan PR #10, section 4): public passwords, each login good
 * for its own demo workspace only. Creating a role needs more than the app's login has, so this uses the
 * provisioner's URL when the operator supplies one, else the migration URL (the owner: a laptop's .env.local, CI).
 * With neither (a deployed app's own environment has neither) the seed stops: since the guards are on (plan step 5,
 * D-265) the seed's own two-key rows need these logins to sign, so it cannot complete without them.
 */
async function demoLogins(orgId: string, partners: { id: string; email: string }[]): Promise<string> {
  const url = process.env.KNOTWORK_PROVISIONER_URL || process.env.DIRECT_URL;
  if (!url) throw new Error('seed: the demo partners\' signing logins cannot be made (no KNOTWORK_PROVISIONER_URL or DIRECT_URL): run the seed again with one of them set');
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    // The ids of the workspace and accounts this seed has just made: nothing is looked up by address or email.
    const { roles } = await ensureDemoLogins(c, { orgId, partners: partners.map((p) => ({ userId: p.id, email: p.email })) });
    return `signing logins: ${roles.length} public demo logins, good for this workspace only`;
  } finally {
    await c.end();
  }
}

async function user(p: { email: string; name: string }, mfa: boolean) {
  const data = { isDemo: true, name: p.name, ...(mfa && { totpSecretSealed: sealSecret(DEMO_TOTP_SECRET, 'totp'), totpEnrolledAt: now(), totpLastStep: null }) };
  return db.user.upsert({ where: { email: p.email }, create: { email: p.email, ...data }, update: data });
}

/**
 * A demo partner signs, as their own database login with its public password (Q7): what /demo's page does in the
 * browser. The connection is the app's database host with the partner's login; the signature commits on its own.
 */
async function signAsDemo(who: Ctx, s: SignRequest) {
  const password = DEMO_PARTNER_PASSWORDS[who.email];
  if (!password) throw new Error(`seed: ${who.email} has no public demo login`);
  const url = new URL(process.env.DATABASE_URL!);
  url.username = partnerRoleName(who.userId);
  url.password = password;
  url.search = '';
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    await c.query('SELECT knotwork_sign($1, $2, $3, $4)', [s.action, who.orgId, s.requestId, s.digest]);
  } finally {
    await c.end();
  }
}

/** Prepare, sign, commit (D-265), inside the seed's own transaction: the prepare call writes nothing. */
async function signed<T>(who: Ctx, run: (signedRequestId?: string) => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof NeedsSignature)) throw e;
    for (const s of e.sign) await signAsDemo(who, s);
    return run(e.sign[0]!.requestId);
  }
}

/** Juniper proposes, Rowan approves: the same two functions the actions use, so the seeded rows are real two-key rows. */
async function twoKey(tx: Tx, a: Ctx, b: Ctx, kind: Parameters<typeof propose>[3], payload: Parameters<typeof propose>[4], summary: string) {
  const w = await requireWedding(tx, a);
  const r = await signed(a, (signedRequestId) => propose(tx, a, w, kind, payload, summary, { signedRequestId }));
  const d = await signed(b, (signedRequestId) => decide(tx, b, r.id, 'approve', { signedRequestId }));
  if (!d.ok) throw new Error(`seed: ${summary}: ${d.message}`);
}

export async function seedCouple(opts: { today?: Day } = {}): Promise<string[]> {
  const today = opts.today ?? todayIn(COUPLE.timeZone, now());
  const date = addDays(today, COUPLE.daysOut);
  const old = await db.org.findUnique({ where: { slug: COUPLE.slug }, select: { id: true } });
  if (old) await withOrg({ orgId: old.id }, (tx) => tx.org.delete({ where: { id: old.id } }));

  const [juniper, rowan, maple, hazel] = [await user(COUPLE.juniper, true), await user(COUPLE.rowan, true), await user(COUPLE.maple, false), await user(COUPLE.hazel, false)];
  const orgId = crypto.randomUUID();
  await withOrg({ orgId }, async (tx) => {
    await tx.org.create({ data: { id: orgId, slug: COUPLE.slug, name: COUPLE.name } });
    await tx.membership.createMany({ data: [{ orgId, userId: juniper.id, role: 'owner' }, { orgId, userId: rowan.id, role: 'owner' }, { orgId, userId: maple.id, role: 'member' }, { orgId, userId: hazel.id, role: 'member' }] });
  });
  const a: Ctx = { orgId, userId: juniper.id, role: 'owner', email: juniper.email };
  const b: Ctx = { orgId, userId: rowan.id, role: 'owner', email: rowan.email };
  const logins = await demoLogins(orgId, [juniper, rowan]); // before the first two-key row: each one is signed

  await withOrg({ orgId }, (tx) => createWedding(tx, a, { title: COUPLE.name, date, timeZone: COUPLE.timeZone }));

  // Budget: five categories, in integer cents.
  const categories = new Map<string, string>();
  await withOrg({ orgId }, async (tx) => {
    for (const [name, estimateCents] of [['Venue', 950_000], ['Catering', 1_200_000], ['Flowers', 300_000], ['Music', 250_000], ['Attire', 400_000]] as const) {
      const c = await tx.budgetCategory.create({ data: { orgId, name, estimateCents } });
      categories.set(name, c.id);
      await logChange(tx, a, 'category', 'created', c.id, name, null, { name, estimateCents });
    }
  });

  // Vendors: created and scoped by Juniper; venue and caterer booked with both keys; the florist only considered.
  const vendors = new Map<string, string>();
  for (const v of [
    { name: 'Cedar Hollow Barn', category: 'venue', contactName: 'Imogen Tate', email: 'events@cedarhollow.example', phone: '918-555-0111', deliverables: 'Barn and lawn from noon to midnight, tables and chairs for the estimate, parking attendants', arriveMin: 720, departMin: 1439, countEstimate: 120, countDueDaysBefore: 21, onSite: false },
    { name: 'Fennel & Fig Catering', category: 'caterer', contactName: 'Sam Halloran', email: 'sam@fennelfig.example', phone: '918-555-0142', deliverables: 'Plated dinner for the estimate, two servers, cake cutting', arriveMin: 900, departMin: 1320, countEstimate: 120, countDueDaysBefore: 14, onSite: true },
    { name: 'Wild Rye Flowers', category: 'florist', contactName: 'Petra Novak', email: 'hello@wildrye.example', phone: '918-555-0167', deliverables: 'Ceremony arch, twelve table arrangements, two bouquets', arriveMin: 600, departMin: 780, countEstimate: null, countDueDaysBefore: null, onSite: false },
  ] as const) {
    await withOrg({ orgId }, async (tx) => {
      const { name, category, ...rest } = v;
      const row = await tx.vendor.create({ data: { orgId, name, category } });
      vendors.set(name, row.id);
      await logChange(tx, a, 'vendor', 'created', row.id, name, null, { name, category, status: 'considering' });
      await updateVendor(tx, a, row.id, rest);
    });
  }
  for (const name of ['Cedar Hollow Barn', 'Fennel & Fig Catering']) {
    await withOrg({ orgId }, (tx) => twoKey(tx, a, b, 'book_vendor', { vendorId: vendors.get(name)! }, `Book ${name}`));
  }
  await withOrg({ orgId }, (tx) => twoKey(tx, b, a, 'sign_contract', { vendorId: vendors.get('Cedar Hollow Barn')!, totalCents: 900_000 }, 'Sign the contract with Cedar Hollow Barn for $9,000.00'));

  // Payments are scheduled tasks. The venue deposit is over the threshold, so paying it took both partners.
  await withOrg({ orgId }, async (tx) => {
    const deposit = await addPayment(tx, a, vendors.get('Cedar Hollow Barn')!, { label: 'Deposit', amountCents: 200_000, dueDaysBefore: 300 });
    await addPayment(tx, a, vendors.get('Cedar Hollow Barn')!, { label: 'Balance', amountCents: 700_000, dueDaysBefore: 30 });
    await addPayment(tx, a, vendors.get('Fennel & Fig Catering')!, { label: 'Deposit', amountCents: 150_000, dueDaysBefore: 240 });
    await twoKey(tx, a, b, 'spend', { categoryId: categories.get('Venue')!, vendorId: vendors.get('Cedar Hollow Barn')!, description: 'Cedar Hollow Barn: Deposit', amountCents: 200_000, paidOn: today, paymentId: deposit.id }, 'Spend $2,000.00: Cedar Hollow Barn: Deposit');
    // A small spend one partner records alone.
    await createExpense(tx, b, await requireWedding(tx, b), { categoryId: categories.get('Catering')!, vendorId: vendors.get('Fennel & Fig Catering')!, description: 'Tasting fee', amountCents: 15_000, paidOn: today, paymentId: null }, null);
  });

  // A few template tasks are already done, one is assigned to each of the three.
  await withOrg({ orgId }, async (tx) => {
    for (const key of ['set-budget', 'book-venue', 'book-caterer']) {
      const t = await tx.task.findUniqueOrThrow({ where: { orgId_key: { orgId, key } } });
      await tx.task.update({ where: { id: t.id }, data: { status: 'done', completedOn: dbOfDay(today) } });
      await logChange(tx, a, 'task', 'updated', t.id, t.title, { status: 'todo' }, { status: 'done' });
    }
    for (const [key, who] of [['choose-attire', juniper.id], ['book-music', rowan.id], ['seating-chart', maple.id]] as const) {
      const t = await tx.task.findUniqueOrThrow({ where: { orgId_key: { orgId, key } } });
      await tx.task.update({ where: { id: t.id }, data: { assigneeId: who } });
      await logChange(tx, a, 'task', 'updated', t.id, t.title, { assigneeId: null }, { assigneeId: who });
    }
    const g = await tx.helperGrant.create({ data: { orgId, userId: maple.id, scope: 'budget_view', grantedById: juniper.id } });
    await logChange(tx, a, 'grant', 'granted', g.id, `${COUPLE.maple.email}: See the budget`, null, { userId: maple.id, scope: 'budget_view' });
    await takeSnapshot(tx, a, 'After the venue deposit');
  });

  // Phase 4, P1-1: Juniper's surprise for Rowan, a spend private to her until the wedding day. Rowan and the helpers
  // see a "Private spend" line; its $180.00 is in every total.
  await withOrg({ orgId }, async (tx) => {
    await createExpense(tx, a, await requireWedding(tx, a), { categoryId: categories.get('Attire')!, vendorId: null, description: 'Engraved cufflinks for Rowan', amountCents: 18_000, paidOn: today, paymentId: null, secret: { privateToId: juniper.id, revealDays: 0 } }, null);
  });

  // Phase 4, P1-2: two families help pay. Juniper's parents pledged $5,000.00 toward the venue, sent $3,000.00 in two
  // parts, and $2,000.00 of it paid the venue deposit; Rowan's aunt pledged $1,500.00 toward catering, nothing sent yet.
  // Hazel's own account is linked to her funder, so she sees that part only.
  await withOrg({ orgId }, async (tx) => {
    const vales = await addFunder(tx, a, 'Hazel & Oren Vale', 'Juniper\'s parents');
    const wren = await addFunder(tx, b, 'Aunt Wren Ashby', 'Rowan\'s aunt');
    const venue = await addPledge(tx, a, vales.id, categories.get('Venue')!, 500_000);
    await addPledge(tx, b, wren.id, categories.get('Catering')!, 150_000);
    await receive(tx, a, venue.id, 200_000, addDays(today, -1), 'first cheque');
    await receive(tx, a, venue.id, 100_000, today, 'second cheque');
    const deposit = await tx.expense.findFirstOrThrow({ where: { orgId, description: 'Cedar Hollow Barn: Deposit' }, select: { id: true } });
    await allocate(tx, a, venue.id, deposit.id, 200_000);
    await linkFunder(tx, a, vales.id, hazel.id, COUPLE.hazel.email);
  });

  // Phase 2: the guest list. Cap 12. The A list fills it exactly (12 seats, two of them plus-ones still open); the B
  // list waits. The Lindqvists and the Ashbys have said yes; everyone else has not answered.
  const adult = (name: string, partnerStatus: 'none' | 'married' | 'engaged' = 'married', inWeddingParty = false) => ({ name, ageGroup: 'adult' as const, partnerStatus, inWeddingParty });
  const hh = (name: string, list: 'A' | 'B', priority: number, email: string, phone: string, guests: ReturnType<typeof adult>[] | { name: string; ageGroup: 'adult' | 'child' | 'infant'; partnerStatus: 'none' | 'married' | 'engaged'; inWeddingParty: boolean }[]) =>
    ({ name, list, priority, email, phone, address1: '', city: 'Tulsa', region: 'OK', postal: '', guests });
  await withOrg({ orgId }, async (tx) => {
    await savePlan(tx, a, { cap: 12, venueMin: 8, venueMax: 14, perHeadCents: 8_700, kidsMealCents: 3_500, vendorMealCents: 4_000, lockoutDays: 42, minBatchSeats: 2, mealOptions: ['Chicken', 'Fish', 'Vegetarian'], autoReminders: true });
    await importHouseholds(tx, a, [
      hh('The Lindqvists', 'A', 1, 'linda@lindqvist.example', '918-555-0121', [adult('Linda Lindqvist'), adult('Omar Lindqvist'), { name: 'Wren Lindqvist', ageGroup: 'child', partnerStatus: 'none', inWeddingParty: false }]),
      hh('The Ashbys', 'A', 2, 'hal@ashby.example', '918-555-0122', [adult('Hal Ashby'), adult('Io Ashby')]),
      hh('The Vales', 'A', 3, 'ben@vale.example', '918-555-0123', [adult('Ben Vale'), adult('Cy Vale')]),
      hh('Priya Rao', 'A', 4, 'priya@rao.example', '918-555-0124', [adult('Priya Rao', 'engaged')]),
      hh('Dana Kim', 'A', 5, '', '918-555-0125', [adult('Dana Kim', 'none', true)]),
      hh('Ruth Stern', 'A', 6, 'ruth@stern.example', '+19185550126', [adult('Ruth Stern', 'none')]),
      hh('The Okoros', 'B', 10, 'chidi@okoro.example', '918-555-0131', [adult('Chidi Okoro'), adult('Ngozi Okoro')]),
      hh('The Trans', 'B', 11, 'mai@tran.example', '918-555-0132', [adult('Mai Tran'), adult('Huy Tran')]),
      hh('Sam Webb', 'B', 12, 'sam@webb.example', '918-555-0133', [adult('Sam Webb', 'none')]),
    ]);
    await releaseWave(tx, a, 'A');
    // Phase 5: Ruth asked for reminders by text message (an invented number and consent date; nothing is ever sent).
    await setReminderChannel(tx, a, (await tx.household.findFirstOrThrow({ where: { orgId, name: 'Ruth Stern' }, select: { id: true } })).id, { channel: 'sms', smsConsentOn: addDays(today, -10) });
    const yes = async (household: string, answers: Record<string, { meal: string | null; dietary?: string[]; accessibility?: string[]; song?: string }>) => {
      const h = await tx.household.findFirstOrThrow({ where: { orgId, name: household }, include: { guests: true } });
      await applyRsvp(tx, { orgId, userId: null }, h.id, { ok: true, plusOneName: null, responses: h.guests.map((g) => ({ guestId: g.id, attending: true, meal: answers[g.name]!.meal, dietary: answers[g.name]!.dietary ?? [], accessibility: answers[g.name]!.accessibility ?? [], songRequest: answers[g.name]!.song ?? '' })) });
    };
    await yes('The Lindqvists', { 'Linda Lindqvist': { meal: 'Fish', dietary: ['gluten_free'], song: 'September' }, 'Omar Lindqvist': { meal: 'Chicken' }, 'Wren Lindqvist': { meal: null, dietary: ['nut_allergy'] } });
    await yes('The Ashbys', { 'Hal Ashby': { meal: 'Chicken', accessibility: ['step_free'] }, 'Io Ashby': { meal: 'Vegetarian', dietary: ['vegetarian'], song: 'Dancing Queen' } });
    const song = await tx.doNotPlay.create({ data: { orgId, title: 'Macarena', addedById: juniper.id } });
    await logChange(tx, a, 'song', 'created', song.id, 'Do not play: Macarena', null, { title: 'Macarena', artist: '' });
  });

  await withOrg({ orgId }, async (tx) => {
    for (const id of vendors.values()) await generateBrief(tx, a, id);
  });

  // Phase 3: the registry. Two pooled gifts (mock money: nothing is charged). The canoe trip is partly funded by two
  // households; the record player is funded, the last offer having been more than was needed (the excess went back),
  // so two thank-yous are owed. Every household and amount is invented.
  await withOrg({ orgId }, async (tx) => {
    const canoe = await addItem(tx, a, { title: 'Honeymoon canoe trip', note: 'Two days on the Buffalo River', targetCents: 60_000 });
    const player = await addItem(tx, b, { title: 'Record player', note: '', targetCents: 20_000 });
    const gives = async (household: string, itemId: string, cents: number) => {
      const h = await tx.household.findFirstOrThrow({ where: { orgId, name: household }, select: { id: true } });
      const r = await contribute(tx, orgId, h.id, itemId, cents);
      if (!r?.ok) throw new Error(`seed: ${household} could not give`);
    };
    await gives('The Lindqvists', canoe.id, 15_000);
    await gives('The Ashbys', canoe.id, 10_000);
    await gives('The Vales', player.id, 12_000);
    await gives('Priya Rao', player.id, 10_000);
  });

  // Phase 4, P1-8: two things to buy from a store (invented store names on example domains; nothing is fetched). The
  // Ashbys marked one of the two skillets as bought. P1-3: three gifts logged by hand: a quilt from Great-aunt Odile
  // five weeks ago and copper mugs from the Lindqvists three and a half weeks ago, neither thanked yet (so the ledger
  // reads "2 unthanked > 3 weeks"), and a framed print from Uncle Bram, thanked.
  await withOrg({ orgId }, async (tx) => {
    const skillet = await addLink(tx, a, { title: 'Cast-iron skillet', store: 'Example Kitchen Co.', url: 'https://www.example.com/skillet', priceCents: 4_500, quantityWanted: 2 });
    // The gifts page lists links by "createdAt", then id (registry/store.ts, loadLinks). "createdAt" is stamped to the
    // millisecond and the id is random, so two links made in the same millisecond come out in either order. The seed
    // waits a few milliseconds so the skillet is always first (D-280; the review of PR #26).
    await new Promise((done) => setTimeout(done, 5));
    await addLink(tx, b, { title: 'Linen napkins', store: 'Example Linens', url: 'https://shop.example.net/napkins', priceCents: null, quantityWanted: 1 });
    const household = async (name: string) => (await tx.household.findFirstOrThrow({ where: { orgId, name }, select: { id: true } })).id;
    const bought = await claim(tx, orgId, await household('The Ashbys'), skillet.id, 1);
    if (!bought?.ok) throw new Error('seed: the Ashbys could not mark the skillet as bought');
    await logGift(tx, a, { householdId: null, giverName: 'Great-aunt Odile', what: 'a hand-stitched quilt', receivedOn: addDays(today, -35) });
    await logGift(tx, b, { householdId: await household('The Lindqvists'), giverName: '', what: 'a set of copper mugs', receivedOn: addDays(today, -24) });
    const print = await logGift(tx, a, { householdId: null, giverName: 'Uncle Bram', what: 'a framed print of the river', receivedOn: addDays(today, -40) });
    await acknowledgeGift(tx, b, print.id);
  });

  // Phase 4, P1-6: a rain plan from the starter, not put into action (the demo runs it). P1-4: Juniper has begun her
  // name change. Tulsa is in a state Knotwork has no file for, so it follows the generic fallback; private to her.
  await withOrg({ orgId }, async (tx) => {
    await createPlan(tx, a, 'Rain plan', STARTERS.rain.tree);
    await startNameChange(tx, a, 'generic');
    await moveNameChange(tx, a, { op: 'hold', key: 'proof-of-identity' });
  });

  // Phase 4, P1-5: two tables of four for the five guests who are coming, a wish that Wren sits with Io (her
  // godmother), and a first seating (arrangement 1). D-42: the caterer has a read-only link to its brief (counts only).
  await withOrg({ orgId }, async (tx) => {
    await addTable(tx, a, { name: 'Table 1', capacity: 4 });
    await addTable(tx, a, { name: 'Table 2', capacity: 4 });
    const guest = async (name: string) => (await tx.guest.findFirstOrThrow({ where: { orgId, name }, select: { id: true } })).id;
    await addRule(tx, a, { a: await guest('Wren Lindqvist'), b: await guest('Io Ashby'), kind: 'together', hard: false });
    await generateSeating(tx, a, 1);
    await makeVendorLink(tx, a, vendors.get('Fennel & Fig Catering')!);
  });

  // Phase 3: the photo wall. One event, "Reception", where each photo waits for approval (the demo story: a guest's
  // photo reaches the moderated wall once approved). Four SYNTHETIC pictures: flat colours drawn here, no photograph
  // of anything or anyone, each put through the real upload pipeline. Three are approved; one is still waiting.
  const pictures = [
    { colour: { r: 176, g: 196, b: 222 }, name: 'Linda', caption: 'The arch at golden hour', approve: true },
    { colour: { r: 222, g: 184, b: 135 }, name: 'Hal', caption: 'First dance', approve: true },
    { colour: { r: 143, g: 188, b: 143 }, name: '', caption: '', approve: true },
    { colour: { r: 219, g: 112, b: 147 }, name: 'Ben', caption: 'The cake, before', approve: false },
  ];
  const processed: ((typeof pictures)[number] & { image: Processed })[] = [];
  for (const p of pictures) {
    const r = await processUpload(await sharp({ create: { width: 1200, height: 800, channels: 3, background: p.colour } }).jpeg().toBuffer());
    if (!r.ok) throw new Error(`seed: a synthetic picture was refused (${r.code})`);
    processed.push({ ...p, image: r.image });
  }
  await withOrg({ orgId }, async (tx) => {
    const event = await createEvent(tx, a, { name: 'Reception', mode: 'pre', uploadDays: 7, retentionDays: 365, classifier: 'stub' }); // D-135: the local stub, for the demo
    for (const [i, p] of processed.entries()) {
      // Two invented devices: no cookie exists for either, so neither can ever be presented by a browser.
      const stored = await addPhoto(tx, orgId, event.id, hashToken(`seed-device-${(i % 2) + 1}`), { name: p.name, caption: p.caption }, p.image);
      if (!stored?.ok) throw new Error('seed: a photo could not be stored');
      if (p.approve) await moderatePhoto(tx, i % 2 ? b : a, stored.id, 'approve');
    }
  });

  const counts = await withOrg({ orgId }, async (tx) => ({
    tasks: await tx.task.count({ where: { orgId } }),
    vendors: await tx.vendor.count({ where: { orgId } }),
    booked: await tx.vendor.count({ where: { orgId, status: 'booked' } }),
    requests: await tx.consentRequest.count({ where: { orgId } }),
    expenses: await tx.expense.count({ where: { orgId } }),
    households: await tx.household.count({ where: { orgId } }),
    guests: await tx.guest.count({ where: { orgId } }),
    gifts: await tx.registryItem.count({ where: { orgId } }),
    funded: await tx.registryItem.count({ where: { orgId, state: 'funded' } }),
    photos: await tx.photo.count({ where: { orgId } }),
    photosLive: await tx.photo.count({ where: { orgId, status: 'live' } }),
  }));
  return [
    `${COUPLE.name} (/o/${COUPLE.slug}): wedding on ${date}, ${counts.tasks} tasks, ${counts.vendors} vendors (${counts.booked} booked), ${counts.expenses} spends, ${counts.requests} approved requests, ${counts.households} households (${counts.guests} guests), ${counts.gifts} registry gifts (${counts.funded} funded), ${counts.photos} photos on one wall (${counts.photosLive} approved)`,
    `${COUPLE.juniper.email}  owner (partner)  (TOTP)`,
    `${COUPLE.rowan.email}  owner (partner)  (TOTP)`,
    `${COUPLE.maple.email}  member (helper: sees the budget)`,
    `${COUPLE.hazel.email}  member (helper: a funder, sees only her own pledge)`,
    logins,
  ];
}

// ---- Phase 5: a second synthetic couple, married 40 days ago, for life-admin mode ----------------------------------
// Sage Linden and Wren Calder (both owners) and Ivy Marsh (a helper who moderates the photos). Their wedding is 40
// days in the past, so the switch into life-admin mode is offered; the workspace is still in PLANNING mode, so the
// e2e story (e2e/lifeadmin.spec.ts) makes the switch itself with two keys. One venue booked with both keys and its
// contract page attached, a gift still to thank, a reception album. Juniper and Rowan stay in planning mode.
export const LIFE_COUPLE = {
  slug: 'sage-wren',
  name: 'Sage & Wren',
  timeZone: 'America/Chicago',
  daysAgo: 40,
  sage: { email: 'sage@knotwork.demo.test', name: 'Sage Linden' },
  wren: { email: 'wren@knotwork.demo.test', name: 'Wren Calder' },
  ivy: { email: 'ivy@knotwork.demo.test', name: 'Ivy Marsh' },
} as const;

export async function seedLifeCouple(opts: { today?: Day } = {}): Promise<string[]> {
  const today = opts.today ?? todayIn(LIFE_COUPLE.timeZone, now());
  const date = addDays(today, -LIFE_COUPLE.daysAgo);
  const old = await db.org.findUnique({ where: { slug: LIFE_COUPLE.slug }, select: { id: true } });
  if (old) await withOrg({ orgId: old.id }, (tx) => tx.org.delete({ where: { id: old.id } }));
  const [sage, wren, ivy] = [await user(LIFE_COUPLE.sage, true), await user(LIFE_COUPLE.wren, true), await user(LIFE_COUPLE.ivy, false)];
  const orgId = crypto.randomUUID();
  await withOrg({ orgId }, async (tx) => {
    await tx.org.create({ data: { id: orgId, slug: LIFE_COUPLE.slug, name: LIFE_COUPLE.name } });
    await tx.membership.createMany({ data: [{ orgId, userId: sage.id, role: 'owner' }, { orgId, userId: wren.id, role: 'owner' }, { orgId, userId: ivy.id, role: 'member' }] });
  });
  const a: Ctx = { orgId, userId: sage.id, role: 'owner', email: sage.email };
  const b: Ctx = { orgId, userId: wren.id, role: 'owner', email: wren.email };
  const logins = await demoLogins(orgId, [sage, wren]); // before the first two-key row: each one is signed
  await withOrg({ orgId }, (tx) => createWedding(tx, a, { title: LIFE_COUPLE.name, date, timeZone: LIFE_COUPLE.timeZone }));
  await withOrg({ orgId }, async (tx) => {
    const row = await tx.vendor.create({ data: { orgId, name: 'Old Mill Hall', category: 'venue' } });
    await logChange(tx, a, 'vendor', 'created', row.id, row.name, null, { name: row.name, category: 'venue', status: 'considering' });
    await twoKey(tx, a, b, 'book_vendor', { vendorId: row.id }, `Book ${row.name}`);
    const page = await processUpload(await sharp({ create: { width: 900, height: 1200, channels: 3, background: '#f4f1ea' } }).jpeg().toBuffer());
    if (!page.ok) throw new Error(`seed: the contract page did not process (${page.code})`);
    const added = await addAttachment(tx, a, row.id, 'Old Mill Hall contract, page 1', page.image);
    if (!added.ok) throw new Error(`seed: ${added.code}`);
    await logGift(tx, a, { householdId: null, giverName: 'Aunt Fern Calder', what: 'a cast-iron skillet', receivedOn: addDays(date, 3) });
    await createEvent(tx, a, { name: 'Reception', mode: 'post', uploadDays: 7, retentionDays: 365, classifier: 'none' });
    const g = await tx.helperGrant.create({ data: { orgId, userId: ivy.id, scope: 'photos_moderate', grantedById: sage.id } });
    await logChange(tx, a, 'grant', 'granted', g.id, `${LIFE_COUPLE.ivy.email}: See and moderate the photo wall`, null, { userId: ivy.id, scope: 'photos_moderate' });
  });
  return [
    `${LIFE_COUPLE.name} (/o/${LIFE_COUPLE.slug}): married on ${date}, in planning mode (life-admin mode is offered), one venue booked with its contract page, one thank-you owed`,
    `${LIFE_COUPLE.sage.email}  owner (partner)  (TOTP)`,
    `${LIFE_COUPLE.wren.email}  owner (partner)  (TOTP)`,
    `${LIFE_COUPLE.ivy.email}  member (helper: moderates the photos)`,
    logins,
  ];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const lines = [...(await seedCouple()), ...(await seedLifeCouple())];
  console.log(['Seeded the Knotwork couples (synthetic). Sign in at /demo with DEMO_MODE=1.', ...lines].join('\n'));
  await db.$disconnect();
}
