import { now } from '@/core/clock';
import { dbSystem as db } from '@/core/db/system';
import { signNew } from '../knotwork/signing-logins';

// CLONE-OWNED. The INV-01..04 harness seeds these rows in both fixture orgs, so it can drive
// actions whose inputs use ref('<model>') for the clone's own tables. Return { model: id } for
// one row of each model, owned by `org.orgId`. INV-29 (RLS enforce) calls it too, so every org-owned clone table has rows to scope.
// Knotwork: one row in each of the thirteen Phase 1 tables and the seven Phase 2 tables, the three gifting tables, the five photo and attachment tables, the four Phase 4 funding tables, the three for the thank-you ledger and store items, the six for name changes and contingency plans, and the three for the seating chart. Fixed ids: the harness re-seeds before every call, and a
// ref minted once must still resolve. The wedding is far in the future so nothing in the harness plan is late.
const id = (key: 'a' | 'b', n: number) => `00000000-0000-4000-8000-${String((key === 'a' ? 7000 : 7500) + n).padStart(12, '0')}`;

export async function seedApp(org: { orgId: string; userId: string }, key: 'a' | 'b'): Promise<Record<string, string>> {
  const orgId = org.orgId;
  const wedding = await db.wedding.create({ data: { id: id(key, 1), orgId, title: `harness wedding ${key}`, date: new Date('2031-06-14T00:00:00Z'), createdById: org.userId } });
  const task = await db.task.create({ data: { id: id(key, 2), orgId, title: `harness task ${key}`, leadDays: 10, bufferDays: 30 } });
  const second = await db.task.create({ data: { id: id(key, 3), orgId, title: `harness second task ${key}`, leadDays: 5, bufferDays: 0 } });
  const dependency = await db.taskDependency.create({ data: { id: id(key, 4), orgId, taskId: second.id, dependsOnId: task.id } });
  const baseline = await db.scheduleBaseline.create({ data: { id: id(key, 5), orgId, kind: 'initial', toDate: wedding.date, snapshot: {}, fingerprint: 'initial' } });
  const category = await db.budgetCategory.create({ data: { id: id(key, 6), orgId, name: `harness category ${key}`, estimateCents: 100_000 } });
  const expense = await db.expense.create({ data: { id: id(key, 7), orgId, categoryId: category.id, description: 'harness expense', amountCents: 100, paidOn: new Date('2026-11-01T00:00:00Z') } });
  const snapshot = await db.budgetSnapshot.create({ data: { id: id(key, 8), orgId, totals: {} } });
  const vendor = await db.vendor.create({ data: { id: id(key, 9), orgId, name: `harness vendor ${key}`, category: 'caterer', deliverables: 'harness', countEstimate: 10 } });
  const payTask = await db.task.create({ data: { id: id(key, 10), orgId, title: 'harness payment task', kind: 'payment', leadDays: 0, bufferDays: 30, vendorId: vendor.id } });
  const payment = await db.vendorPayment.create({ data: { id: id(key, 11), orgId, vendorId: vendor.id, label: 'Deposit', amountCents: 100, dueDaysBefore: 30, taskId: payTask.id } });
  const flag = await db.vendorFlag.create({ data: { id: id(key, 12), orgId, vendorId: vendor.id, reason: 'scope_changed', detail: { changes: [] } } });
  const brief = await db.vendorBrief.create({ data: { id: id(key, 13), orgId, vendorId: vendor.id, version: 1, body: 'harness brief', inputsHash: '0000000000000000' } });
  // A pending request from someone other than the harness actor, so the actor holds the second key: the org's other
  // owner where there is one (the action harness seeds two), else the actor. Its proposer signs it first, as their own
  // database login (step 5, D-265): the database refuses a request nobody signed.
  const other = await db.membership.findFirst({ where: { orgId, role: 'owner', NOT: { userId: org.userId } }, select: { userId: true } });
  const ask = { id: id(key, 14), orgId, kind: 'book_vendor' as const, payload: { vendorId: vendor.id }, summary: `Book harness vendor ${key}`, proposerId: other?.userId ?? org.userId };
  await signNew(ask);
  const request = await db.consentRequest.create({ data: { ...ask, proposedAt: now(), expiresAt: new Date(now().getTime() + 86_400_000) } });
  const grant = await db.helperGrant.create({ data: { id: id(key, 15), orgId, userId: org.userId, scope: 'budget_view' } });
  // Phase 2: one row in each of the seven guest tables. The household is queued (never invited), so the harness can
  // drive every guest action without a cap or an RSVP link in the way.
  const guestPlan = await db.guestPlan.create({ data: { id: id(key, 16), orgId, cap: 50, mealOptions: ['Chicken'] } });
  const wave = await db.inviteWave.create({ data: { id: id(key, 17), orgId, number: 1, list: 'A', householdCount: 0, seatCount: 0 } });
  const household = await db.household.create({ data: { id: id(key, 18), orgId, name: `harness household ${key}`, email: `household-${key}@example.test` } });
  const guest = await db.guest.create({ data: { id: id(key, 19), orgId, householdId: household.id, name: `harness guest ${key}`, dietary: [], accessibility: [] } });
  const delta = await db.headcountDelta.create({ data: { id: id(key, 20), orgId, label: 'harness', deltaSeats: 0, deltaCents: 0, attendingAfter: 0, costAfterCents: 0 } });
  const chase = await db.chaseEvent.create({ data: { id: id(key, 21), orgId, householdId: household.id, kind: 'reminder', step: 21 } });
  const song = await db.doNotPlay.create({ data: { id: id(key, 22), orgId, title: `harness song ${key}` } });
  // Phase 3, gifting: an open item with one contribution toward it, and a thank-you nobody has acknowledged.
  const registryItem = await db.registryItem.create({ data: { id: id(key, 23), orgId, title: `harness gift ${key}`, targetCents: 10_000 } });
  const giftEntry = await db.giftEntry.create({ data: { id: id(key, 24), orgId, itemId: registryItem.id, householdId: household.id, kind: 'contribution', amountCents: 2_500 } });
  const thankYou = await db.thankYou.create({ data: { id: id(key, 25), orgId, itemId: registryItem.id, householdId: household.id } });
  // Phase 3, photos and attachments: an event (pre-moderated, link open), a device, a live photo with one tiny blob,
  // and one attachment. The bytes are the shortest thing the database's rule-4 check lets in: a JPEG start and end marker.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const photoEvent = await db.photoEvent.create({ data: { id: id(key, 26), orgId, name: `harness event ${key}`, mode: 'pre', uploadTokenHash: `harness-photo-link-${key}`, uploadTokenSealed: 'harness' } });
  const photoDevice = await db.photoDevice.create({ data: { id: id(key, 27), orgId, eventId: photoEvent.id, tokenHash: `harness-device-${key}` } });
  const photo = await db.photo.create({ data: { id: id(key, 28), orgId, eventId: photoEvent.id, deviceId: photoDevice.id, status: 'live', mime: 'image/jpeg', width: 1, height: 1 } });
  const photoBlob = await db.photoBlob.create({ data: { id: id(key, 29), orgId, photoId: photo.id, kind: 'thumb', bytes: jpeg, size: jpeg.length, width: 1, height: 1 } });
  const vendorAttachment = await db.vendorAttachment.create({ data: { id: id(key, 30), orgId, vendorId: vendor.id, label: 'harness contract', mime: 'image/jpeg', size: jpeg.length, width: 1, height: 1, bytes: jpeg } });
  // Phase 4 (P1-2): a funder with one pledge toward the harness category, money received, and the harness expense paid
  // from it (the sums the database checks at commit hold: 100 pledged ≥ 100 received ≥ 100 spent ≤ the expense's 100).
  const funder = await db.funder.create({ data: { id: id(key, 31), orgId, name: `harness funder ${key}` } });
  const pledge = await db.funderPledge.create({ data: { id: id(key, 32), orgId, funderId: funder.id, categoryId: category.id, amountCents: 100 } });
  const receipt = await db.funderReceipt.create({ data: { id: id(key, 33), orgId, pledgeId: pledge.id, amountCents: 100, receivedOn: new Date('2026-11-01T00:00:00Z') } });
  const allocation = await db.funderAllocation.create({ data: { id: id(key, 34), orgId, pledgeId: pledge.id, expenseId: expense.id, amountCents: 100 } });
  // Phase 4 (P1-3, P1-8): a gift logged by hand, a store item wanting two, and the harness household's claim of one.
  const giftLog = await db.giftLog.create({ data: { id: id(key, 35), orgId, householdId: household.id, what: `harness gift log ${key}`, receivedOn: new Date('2026-11-01T00:00:00Z') } });
  const registryLink = await db.registryLink.create({ data: { id: id(key, 36), orgId, title: `harness store item ${key}`, store: 'Example Store', url: 'https://www.example.com/item', quantityWanted: 2 } });
  const registryClaim = await db.registryClaim.create({ data: { id: id(key, 37), orgId, linkId: registryLink.id, householdId: household.id, quantity: 1, claimedOn: new Date('2026-11-01T00:00:00Z') } });
  // Phase 4 (P1-4): the harness owner's name change (generic rules), its first step started with both documents it
  // needs held. (P1-6): a two-outcome plan that already ran once, with one checklist line.
  const nameChange = await db.nameChange.create({ data: { id: id(key, 38), orgId, userId: org.userId, jurisdiction: 'generic' } });
  const nameChangeStep = await db.nameChangeStep.create({ data: { id: id(key, 39), orgId, nameChangeId: nameChange.id, step: 'ssa', status: 'started' } });
  const nameChangeArtifact = await db.nameChangeArtifact.create({ data: { id: id(key, 40), orgId, nameChangeId: nameChange.id, artifact: 'marriage-certificate' } });
  await db.nameChangeArtifact.create({ data: { id: id(key, 44), orgId, nameChangeId: nameChange.id, artifact: 'proof-of-identity' } });
  const tree = { root: 'q', nodes: { q: { type: 'question', text: 'Rain?', branches: [{ label: 'Yes', next: 'wet' }, { label: 'No', next: 'dry' }] }, wet: { type: 'leaf', title: 'Move inside', checklist: ['Move the chairs'], notify: [], tasks: [], spends: [] }, dry: { type: 'leaf', title: 'Nothing changes', checklist: [], notify: [], tasks: [], spends: [] } } };
  const contingencyPlan = await db.contingencyPlan.create({ data: { id: id(key, 41), orgId, title: `harness plan ${key}`, tree } });
  const contingencyRun = await db.contingencyRun.create({ data: { id: id(key, 42), orgId, planId: contingencyPlan.id, path: [0], leaf: 'wet', fingerprint: '0000000000000000', result: { tasks: [], expenses: [], requests: [] } } });
  const contingencyItem = await db.contingencyItem.create({ data: { id: id(key, 43), orgId, runId: contingencyRun.id, position: 0, kind: 'check', text: 'Move the chairs' } });
  // Phase 4 (P1-5): a table of eight, a second guest in the harness household, a keep-apart rule between the two
  // (smaller id first, as the database requires) and the first guest's seat.
  const seatingTable = await db.seatingTable.create({ data: { id: id(key, 45), orgId, name: `harness table ${key}`, capacity: 8 } });
  const secondGuest = await db.guest.create({ data: { id: id(key, 48), orgId, householdId: household.id, name: `harness second guest ${key}`, dietary: [], accessibility: [] } });
  const seatingRule = await db.seatingRule.create({ data: { id: id(key, 46), orgId, kind: 'apart', hard: true, guestAId: guest.id, guestBId: secondGuest.id } });
  const seat = await db.seat.create({ data: { id: id(key, 47), orgId, guestId: guest.id, tableId: seatingTable.id } });
  // Phase 5 (life-admin mode): a household task every two weeks and one day it was done.
  const recurringTask = await db.recurringTask.create({ data: { id: id(key, 49), orgId, title: `harness household task ${key}`, unit: 'week', every: 2 } });
  const recurringDone = await db.recurringDone.create({ data: { id: id(key, 50), orgId, taskId: recurringTask.id, doneOn: new Date('2026-11-01T00:00:00Z') } });
  return {
    wedding: wedding.id, task: task.id, taskDependency: dependency.id, scheduleBaseline: baseline.id, budgetCategory: category.id, expense: expense.id, budgetSnapshot: snapshot.id,
    vendor: vendor.id, vendorPayment: payment.id, vendorFlag: flag.id, vendorBrief: brief.id, consentRequest: request.id, helperGrant: grant.id,
    guestPlan: guestPlan.id, inviteWave: wave.id, household: household.id, guest: guest.id, headcountDelta: delta.id, chaseEvent: chase.id, doNotPlay: song.id,
    registryItem: registryItem.id, giftEntry: giftEntry.id, thankYou: thankYou.id,
    photoEvent: photoEvent.id, photoDevice: photoDevice.id, photo: photo.id, photoBlob: photoBlob.id, vendorAttachment: vendorAttachment.id,
    funder: funder.id, funderPledge: pledge.id, funderReceipt: receipt.id, funderAllocation: allocation.id,
    giftLog: giftLog.id, registryLink: registryLink.id, registryClaim: registryClaim.id,
    nameChange: nameChange.id, nameChangeStep: nameChangeStep.id, nameChangeArtifact: nameChangeArtifact.id,
    contingencyPlan: contingencyPlan.id, contingencyRun: contingencyRun.id, contingencyItem: contingencyItem.id,
    seatingTable: seatingTable.id, seatingRule: seatingRule.id, seat: seat.id,
    recurringTask: recurringTask.id, recurringDone: recurringDone.id,
  };
}

// CLONE-OWNED. The clone's models with no orgId column, i.e. outside tenancy and RLS on purpose (INV-42, v1.7.0). Name
// each one with a comment saying why; a model without orgId that is not here (or in core's list) fails INV-42.
export const GLOBAL_MODELS: readonly string[] = [
  // Knotwork, a Postgres login per partner (plan PR #10, step 4; D-235). Both belong to a PERSON, like the template's
  // RecoveryCode: one login per person however many weddings they are a partner of, so neither can carry an orgId.
  // Both hold ciphertext only, are read and written by `ctx.userId`, and go with the account (ON DELETE CASCADE).
  'PartnerCredential', // a partner's database password wrapped under one of their passkeys
  'PartnerEnrolment', // the same password sealed to the operator's public key, until the operator approves
];
