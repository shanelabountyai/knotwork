// A partner's signing passkeys, in the database (plan PR #10, step 4: "schema and enrolment, not yet required").
// What the server keeps is ciphertext it cannot open: the database password wrapped under each authenticator's key
// (PartnerCredential) and, until the operator approves, the same password sealed to the operator's public key
// (PartnerEnrolment). It never sees the password, the passkey's PRF value or the fingerprint. Everything runs inside
// the caller's withOrg transaction; both tables belong to the person, not the workspace, so nothing here filters by
// org: every read and write is by `ctx.userId`, and another person's row does not exist to the caller.
//
// The app's login can write both tables, so nothing here is a security boundary: a forged or deleted row locks a
// partner out or fails the operator's fingerprint check; it cannot enrol anyone (tests: partner-logins-db, attack 13).
import { now } from '@/core/clock';
import type { Tx } from '@/core/db/rls';
import { Refused } from '@/core/errors';
import { logChange } from '../changelog';
import { MAX_AUTHENTICATORS } from './roles';

type Ctx = { orgId: string; userId: string };
const B64 = /^[A-Za-z0-9_-]+$/;
/** base64url of exactly `bytes` bytes. */
const sized = (s: string, bytes: number) => B64.test(s) && s.length === Math.ceil((bytes * 4) / 3);
/** iv (12) + the 32-byte password + the AES-GCM tag (16). */
export const isWrappedKey = (s: string) => sized(s, 60);
/** The ephemeral public key (65) + iv (12) + the 32-byte password + the tag (16). */
export const isSealedKey = (s: string) => sized(s, 125);
/** A WebAuthn credential id is at most 1023 bytes. */
export const isCredentialId = (s: string) => B64.test(s) && s.length >= 16 && s.length <= 1366;

export type Signing = {
  enrolment: 'none' | 'pending' | 'approved';
  authenticators: { credentialId: string; wrappedKey: string; label: string; createdAt: Date }[];
};

export async function loadSigning(tx: Tx, userId: string): Promise<Signing> {
  const enrolment = await tx.partnerEnrolment.findUnique({ where: { userId }, select: { state: true } });
  const authenticators = await tx.partnerCredential.findMany({ where: { userId }, select: { credentialId: true, wrappedKey: true, label: true, createdAt: true }, orderBy: { createdAt: 'asc' } });
  return { enrolment: enrolment?.state ?? 'none', authenticators };
}

export type NewAuthenticator = { credentialId: string; wrappedKey: string; label: string };
function check(a: NewAuthenticator) {
  if (!isCredentialId(a.credentialId) || !isWrappedKey(a.wrappedKey)) throw new Refused('That passkey did not come through whole. Try again on this device.');
}
const named = (label: string) => label.trim().slice(0, 80);

/**
 * A partner asks to be enrolled: one passkey, the password wrapped under it, and the password sealed for the operator.
 * Asking again while still waiting replaces the earlier request (a new password, so the earlier passkeys go with it).
 * Once the operator has approved, only the operator's reset starts this over.
 */
export async function requestEnrolment(tx: Tx, ctx: Ctx, input: NewAuthenticator & { sealedKey: string }) {
  check(input);
  if (!isSealedKey(input.sealedKey)) throw new Refused('That passkey did not come through whole. Try again on this device.');
  const had = await tx.partnerEnrolment.findUnique({ where: { userId: ctx.userId }, select: { id: true, state: true } });
  if (had?.state === 'approved') throw new Refused('You are already enrolled. To add another device, use "Add a device"; if every passkey is lost, ask the operator to reset your signing login.');
  await tx.partnerCredential.deleteMany({ where: { userId: ctx.userId } });
  const row = had
    ? await tx.partnerEnrolment.update({ where: { id: had.id }, data: { sealedKey: input.sealedKey, createdAt: now() } })
    : await tx.partnerEnrolment.create({ data: { userId: ctx.userId, sealedKey: input.sealedKey } });
  await tx.partnerCredential.create({ data: { userId: ctx.userId, credentialId: input.credentialId, wrappedKey: input.wrappedKey, label: named(input.label) } });
  await logChange(tx, ctx, 'signing', 'requested', row.id, 'Asked to be enrolled for signing', null, { state: 'pending', authenticator: named(input.label) });
}

/** A further authenticator: the SAME password, wrapped under its key in the partner's browser. No operator step. */
export async function addAuthenticator(tx: Tx, ctx: Ctx, input: NewAuthenticator) {
  check(input);
  const enrolment = await tx.partnerEnrolment.findUnique({ where: { userId: ctx.userId }, select: { id: true } });
  const count = await tx.partnerCredential.count({ where: { userId: ctx.userId } });
  if (!enrolment || count === 0) throw new Refused('Enrol this account first; a second device is added from a device that can already sign.');
  if (count >= MAX_AUTHENTICATORS) throw new Refused(`You have ${MAX_AUTHENTICATORS} signing devices already. Remove one first.`);
  if (await tx.partnerCredential.findUnique({ where: { credentialId: input.credentialId }, select: { id: true } })) throw new Refused('That passkey is already one of your signing devices.');
  const row = await tx.partnerCredential.create({ data: { userId: ctx.userId, credentialId: input.credentialId, wrappedKey: input.wrappedKey, label: named(input.label) } });
  await logChange(tx, ctx, 'signing', 'added', row.id, 'Added a signing device', null, { authenticator: named(input.label) });
}

/** Removes one of the caller's own authenticators. Never the last: that would lose the password for good. */
export async function removeAuthenticator(tx: Tx, ctx: Ctx, credentialId: string): Promise<boolean> {
  const row = await tx.partnerCredential.findFirst({ where: { userId: ctx.userId, credentialId }, select: { id: true, label: true } });
  if (!row) return false;
  if ((await tx.partnerCredential.count({ where: { userId: ctx.userId } })) <= 1) throw new Refused('This is your only signing device. Add another first; if it is lost, ask the operator to reset your signing login.');
  await tx.partnerCredential.delete({ where: { id: row.id } });
  await logChange(tx, ctx, 'signing', 'removed', row.id, 'Removed a signing device', { authenticator: row.label }, null);
  return true;
}
