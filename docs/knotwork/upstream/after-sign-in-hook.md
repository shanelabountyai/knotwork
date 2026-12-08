# Request to saas-foundation: let a clone choose where sign-in lands

**Status: drafted for Shane (D-201, PRD DUX-2). Filed 2026-12-07: https://github.com/shanelabountyai/saas-foundation/issues/31. Nothing in the template was changed.**

## Title

An "after sign-in" hook: a clone decides where a signed-in user lands

## Body

In v1.7.0 every sign-in path redirects to the literal `/onboarding` ("Your orgs"):

- `src/app/(public)/login/redeem/route.ts`
- `src/app/(public)/login/sso/callback/route.ts`
- `src/app/(public)/demo/signin/route.ts`
- `src/app/(public)/login/mfa/actions.ts` (TOTP and recovery code)
- `src/app/(public)/login/mfa/page.tsx` (already verified)

In a clone where most people belong to exactly one workspace (Knotwork: one couple and their circle), that list is
an extra stop on every sign-in. These files are template-owned, so a clone cannot change the target without a
`FOUNDATION_PATCHES.md` entry on each.

**Asked for:** one app-owned hook that these paths use for their target, in the same way a clone already supplies
`src/app/export-hooks.ts`. It receives the signed-in user and returns a path. The template's default returns
`/onboarding`, so existing clones see no change. Knotwork would return the one workspace's URL when the user has
exactly one, and `/onboarding` otherwise.

**Constraints we expect you would want:**

- The pending-MFA redirect to `/login/mfa` stays the template's; the hook runs only for a fully signed-in session.
- The hook returns a same-origin path, not a URL.
- Links and redirects that mean "Your orgs" (the layout nav, leaving or deleting a workspace) stay as they are.
