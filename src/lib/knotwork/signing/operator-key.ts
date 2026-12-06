// The operator's enrolment key (plan PR #10, section 3, enrolment step 3; Shane's answer 1: the operator approves each
// enrolment by hand). A partner's browser seals their new database password to this PUBLIC key; only the operator's
// private key, which is never in the repository, the app or CI, opens it.
//
// A constant in the repository, not something the server chooses at run time: whoever controls the server's
// environment or database cannot swap it.

/**
 * THE REAL KEY. `null` until Shane makes one:
 *   the operator's keygen script (keygen.ts, in the operator folder under scripts/knotwork), run with tsx and
 *   given a file outside the repository,
 * and pastes the line it prints here, in a commit of its own. While this is `null`, enrolment is CLOSED everywhere
 * except local development and CI (below): the enrolment action refuses, and the page says so.
 */
export const OPERATOR_PUBLIC_KEY: string | null = null;

/**
 * The DEVELOPMENT key. PUBLIC ON PURPOSE: its private half is derived from a sentence in the
 * operator folder's dev-key.ts (under scripts/knotwork), so anyone can open what is sealed to it. It is used only where the
 * localhost-only relay is allowed (the database host is literally localhost or 127.0.0.1 and VERCEL is unset:
 * relay-guard.ts), which is where the only logins are synthetic ones. tests/knotwork/signing-pure.test.ts holds
 * that this constant is that derivation.
 */
export const DEV_OPERATOR_PUBLIC_KEY = 'BKXPw3bwgD_lj3gstG17XixWjGfw3Binfe12p_FFeZ8ciZVDWJejGacoP5E5XdnaRC_X7F-5SxEleKYg2x1TsMw';

export type EnrolmentKey = { mode: 'operator' | 'dev'; publicKey: string } | { mode: 'closed' };

/** Which key a new enrolment is sealed to. `local` is relayAllowed(...): the dev key is never offered anywhere else. */
export function enrolmentKey(local: boolean, real: string | null = OPERATOR_PUBLIC_KEY): EnrolmentKey {
  if (local) return { mode: 'dev', publicKey: DEV_OPERATOR_PUBLIC_KEY };
  return real ? { mode: 'operator', publicKey: real } : { mode: 'closed' };
}
