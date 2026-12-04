// Names and limits shared by the app, the operator's scripts and the tests (plan PR #10, section 3). No database
// access here, and nothing in src/ creates, alters or drops a role (tests/knotwork/structure.test.ts).

/** A partner's login: `kwp_` and the user id without dashes (36 bytes; Postgres allows 63). One per person. */
export const partnerRoleName = (userId: string) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) throw new Error('a user id is a uuid');
  return `kwp_${userId.toLowerCase().replaceAll('-', '')}`;
};
export const SIGN_ACTIONS = ['propose', 'approve', 'decline', 'withdraw'] as const;
export type SignAction = (typeof SIGN_ACTIONS)[number];
/** A partner may add this many authenticators (the same password, wrapped once per authenticator). */
export const MAX_AUTHENTICATORS = 8;

/**
 * THE DEMO COUPLES' LOGINS ARE PUBLIC ON PURPOSE (owner decision Q7; plan section 4), as the demo TOTP seed is. Each
 * is a random 256-bit password written here: one per demo partner of the two seeded couples
 * (scripts/knotwork/seed-couple.ts). A demo login's mapping row names its own demo workspace only, so it signs
 * nothing anywhere else; a demo account is shared by every /demo visitor and has no authenticator.
 */
export const DEMO_PARTNER_PASSWORDS: Readonly<Record<string, string>> = {
  'juniper@knotwork.demo.test': 'f4890c3808b565ba60b17af58d30962b739946bd7a035442c1ea38ec3c5a1ad9',
  'rowan@knotwork.demo.test': 'e7074724a12c2961052c4d511d8cb0a672de81bb35649d907034f64e3b2d2b3b',
  'sage@knotwork.demo.test': '8dec370b68674436baad2315925f48640d94550c7c01e8867c259e80a7bff2fb',
  'wren@knotwork.demo.test': '40f8eabcabd1d3db93750c7f24c73cca88ef56e550c46998789d6c7735a76c0b',
};
