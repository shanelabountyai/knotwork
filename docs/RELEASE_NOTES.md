# Knotwork: release notes

Every entry is **not deployed**. Merging to `main` deploys nothing: `vercel.json` exists, but no Vercel project is
linked. All data is synthetic.

Each PR number, merge commit and date below was checked with `gh api repos/shanelabountyai/knotwork/pulls/<n>` and
`git merge-base --is-ancestor <commit> origin/main` on 2 Dec 2026. Dates are the merge times in UTC.

## Phase 1: a usable planner. PR #1, merge `9f2c532`, 24 Nov 2026. Not deployed

- PRD v1.1 and the kickoff kit, on saas-foundation v1.7.0. The billing module was removed (D-03).
- **Backward scheduler.** Tasks store lead time, buffer and dependencies; their dates are computed on read from the
  wedding date. Date moves are previewed, and the commit must match the preview.
- **Budget and vendor book.** Integer cents; briefs filtered by vendor role.
- **Two-key ownership.** Designated actions need the other partner's approval, the database refuses any shortcut, and
  every change goes into an activity feed.

## Solo mode. PR #2, merge `5e7bfbd`, 24 Nov 2026. Not deployed

- Until a second partner has ever joined, the first partner's designated actions go through at once, marked "solo"
  (D-33, Shane's answer D-34).

## Phase 2: the guest machine. PR #3, merge `160b037`, 24 Nov 2026. Not deployed

- **Households and guests.** Households are invited; each guest answers for themselves. Plus-ones follow rules.
- **RSVP and chasing.** RSVP links need no account. The chase runs against a deadline derived from the vendors'
  counts.
- **Live headcount.** Headcount and cost are updated with each reply.
- **Tiered backfill.** Waves are released against a headcount cap. The A-versus-B sweep checks that no guest page
  shows a wave or invite date.

## Phase 3: gifts and the photo wall. PR #4, merge `a932b6d`, 24 Nov 2026. Not deployed

- **Pooled gifts.** Pooled registry gifts sit on a ledger. Each household sees only its own contribution, and an
  unfunded gift is refunded when the registry closes.
- **Upload pipeline.** Uploads are checked by magic bytes, capped, re-encoded with no metadata, and inspected again.
- **Photo wall.** A moderated, polling photo wall with QR uploads.

## Phase 4: the nice-to-haves. PR #5, merge `f684765`, 25 Nov 2026. Not deployed

- PRD P1-1 to P1-8:
  - secrecy compartments;
  - family funders;
  - the thank-you ledger;
  - the name-change sequence;
  - seating;
  - contingency plans;
  - the progress dashboard;
  - store registry links.
- A vendor's read-only link (D-42).

## Phase 5: future considerations. PR #6, merge `6b6838a`, 28 Nov 2026. Not deployed

- **Classifier seam.** A photo classifier seam. The default is `none`; a local stub, used in tests and the demo, only advises.
- **Insurance page.** A date-move insurance information page.
- **Delivery readiness.** Reminder channels, an opt-out link, and scheduled reminders. Nothing is sent.
- **Life-admin mode.** A switch into it that takes both keys (D-143).
- Server actions: 126.

## Database guard fixes. PR #8 (`bba4823`) and PR #9 (`4db2ec7`), both 28 Nov 2026. Not deployed

- **#8:** a guard refuses a request that has already been used (D-170, D-171).
- **#9:** closes the D-172 findings, four in full and one in part (D-190 to D-198). The forged approval with the other
  partner's real id stays open until there is a login per person.

## Design pass. PR #7, merge `1c4e4c0`, 28 Nov 2026. Not deployed

- Knotwork's own design system: plum on linen, one stylesheet, 44 px targets, checked at 390 px (D-154 to D-169).
- The open questions this pass raised became PRD DUX-1 to DUX-8.

## Design round 2 and the DUX answers. PR #12, merge `3c0b6e1`, 1 Dec 2026. Not deployed

- **Round 2 (D-173 to D-184):**
  - five top tabs;
  - the countdown as the home hero;
  - the approval card with Decline and a reason;
  - money on the vendor row;
  - phone layouts;
  - plain words.
- **Shane's DUX answers (D-200 to D-208):**
  - a calm view after the day;
  - one Settings link;
  - both counts on every wedding page;
  - times in the wedding's zone;
  - no "Dear The …" and correct plurals;
  - a slower wall under reduce-motion;
  - "N of M on track (P%)".
  - DUX-2 was asked of the template and not built.

## Merge policy and chat decisions. PR #13 (`bcca584`, 1 Dec 2026) and PR #14 (`6751ab6`, 2 Dec 2026). Docs only

- **#13:** merge-if-green (D-199), the chat-decision rule, and the morning pickup.
- **#14:** Shane's chat decisions imported into `decisions.md`, and CLAUDE.md's production status.

## Guard search path. PR #11, merge `2846539`, 1 Dec 2026. Not deployed

- One migration pins `search_path` on every database function, so a temporary table can no longer answer a guard's
  question (D-209).

## Post-merge review fixes. PR #15, merge `5344cad`, 4 Dec 2026. Not deployed

- Fixes from the independent post-merge review of #12 (D-210 to D-212). No migration.
  - no "Move the date" tab after the day;
  - "1 task done";
  - greeting tests that catch "Dear The …";
  - under reduce-motion, a fresh upload waits for the 20 s change;
  - the settings list inside `<main>`;
  - the decision card takes focus.
- On its first CI run, `ci (enforce)` hit the template harness's 180 s limit; it passed on one re-run (D-214).

## In review (not on `main`)

- **PR #10:** a plan for per-person database logins. Docs only, open.
