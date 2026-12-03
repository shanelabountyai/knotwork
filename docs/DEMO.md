# Knotwork: demo walkthrough

Knotwork is **not deployed**. It is a portfolio build on **synthetic data only**: every person, household, vendor,
address and amount in it is invented. This walkthrough runs on a laptop against a local database. It describes `main`
at `6751ab6` (2 Dec 2026). Fixes from the post-merge review of PR #12 are **in review (PR #15)**, not on `main`. Where a
stop will change once #15 merges, it says so.

## At a glance

- **Who it's for:** one engaged couple, as two equal owners, plus their circle:
  - **helpers**, such as a parent or a planner, who see only what they are granted;
  - **guests**, who use a link and never need an account;
  - **vendors**, who get a read-only brief.
- **What was decided:** big decisions take both partners. These are booking a vendor, signing a contract, a spend over
  the threshold, moving the date, changing those rules, removing a guest, and switching modes. One partner proposes;
  nothing happens until the other approves (D-12, D-14, D-143).
  - A partner who is alone acts alone, marked "solo", until the second partner first joins (D-33, D-34).
  - The only stored deadline is the wedding date. Every other date is worked out from it each time a page is read
    (CLAUDE.md rule 1).
- **What was left out:**
  - no vendor marketplace;
  - no payment processing (money is recorded, never charged);
  - no website builder;
  - no real email or SMS (messages are captured in the database);
  - no AI photo moderation (a local stub can advise the moderator; it decides nothing, D-135);
  - no PDF attachments: images only (D-65).
  - Sign-in still lands on the template's "Your orgs" page. That change was asked of the template and not built here
    (D-201).
- **The complete journey:** plan from the date backwards → decide together → invite in waves (no guest can tell which
  list they were on) → gifts and a photo wall → after the day, a calm "done and still open" view → a switch, with both
  keys, into life-admin mode (anniversaries, household tasks, name change, thank-yous).
- **Why come back in week three:**
  - The plan has moved under you. Dates are worked out from the anchor every time a page is read.
  - Every wedding page shows how many requests wait for your key and how many vendors need re-confirming (D-203).
  - The RSVP chase page shows who still owes an answer against a deadline worked out from the vendors' counts.
- **Design:** Knotwork's own look, plum on linen (D-154).
  - One stylesheet, no UI library or web font.
  - Status by word, glyph and colour, never colour alone.
  - 44 px tap targets; checked at 390 px wide, in light and dark (`docs/DESIGN_SYSTEM.md`).
  - Five top tabs: Home, Plan, Money, Guests, Approvals (D-173).

## Before you start

```bash
npm ci && npm run db:setup && npm run seed:couple && npm run dev   # db:setup writes DEMO_MODE=1 into .env.local
```

Open `http://localhost:8400/demo` and pick a seeded account. The seed makes two couples. Their dates are relative to
the day you run it.

| Account | Who | Workspace |
|---|---|---|
| `juniper@knotwork.demo.test` | Juniper Vale, partner | Juniper & Rowan (`/o/juniper-rowan`), wedding 330 days out |
| `rowan@knotwork.demo.test` | Rowan Ashby, partner | same |
| `maple@knotwork.demo.test` | Maple Okafor, helper who sees the budget | same |
| `hazel@knotwork.demo.test` | Hazel Vale, helper linked to her own pledge | same |
| `sage@knotwork.demo.test`, `wren@knotwork.demo.test` | Sage Linden, Wren Calder, partners | Sage & Wren (`/o/sage-wren`), married 40 days ago |
| `ivy@knotwork.demo.test` | Ivy Marsh, helper who moderates photos | same |

A seed run on 2 Dec 2026 (this run, against the test database) printed:

- **Juniper & Rowan:** 24 tasks, 3 vendors (2 booked), 3 spends, 4 approved requests, 9 households (15 guests),
  2 registry gifts (1 funded), and 4 photos on one wall (3 approved).
- **Sage & Wren:** married, still in planning mode, one venue booked with its contract page, one thank-you owed.

Each "verified by" names a Playwright test in `e2e/`. Those tests ran green in this run's sandbox on PR #15's branch (58
passed, production build), and on CI for `main` (58 passed on both legs, after one re-run of `ci (off)` for a unit-test
timeout in the template's action harness). **None of these stops has been clicked through by Shane yet.**

## Stops

1. **Home and the countdown.** `/o/juniper-rowan`, as Juniper.
   - The countdown to the day is the page's hero.
   - The "At a glance" tiles show open tasks, late tasks, requests waiting for your approval, vendors to re-confirm,
     guests and seats.
   - Verified by `design.spec.ts`: "round 2: the hero countdown, money on the vendor row, an unowned task flagged, and
     Decline with its reason" (the countdown). The tiles are checked in part by `knotwork.spec.ts` (vendors to
     re-confirm) and `guests.spec.ts` (guests attending).

2. **Move the date six weeks, preview first.** `/o/juniper-rowan/wedding/date`, as Juniper.
   - Pick a date 42 days later and press Preview. It shows "20 open tasks shift by 42 days", and how many would then be
     late or could no longer fit.
   - Press "Propose this move". You land on Approvals. Nothing has moved, and Juniper cannot approve her own request.
   - Verified by `knotwork.spec.ts`: "the date moves six weeks: preview, propose, and it commits only when the partner
     approves".

3. **The second key.** `/o/juniper-rowan/wedding/approvals`, as Rowan in another browser.
   - The Approvals tab shows a count on every wedding page.
   - Rowan sees the request with its expiry in the wedding's time zone. He approves, and the whole plan moves in the same
     transaction.
   - Verified by:
     - `knotwork.spec.ts` (same test as stop 2);
     - `design.spec.ts`: "Approvals shows the keys: one turned by the proposer, the second waiting";
     - `design.spec.ts`: "DUX answers: …" (the badge on Budget, the time without "UTC").

4. **A spend over the threshold.** `/o/juniper-rowan/wedding/budget`, as Juniper then Rowan.
   - An expense over $500.00 becomes a request (D-14, D-37). It reaches the budget only when Rowan approves.
   - Verified by `knotwork.spec.ts`: "a spend over the threshold needs the partner before it reaches the budget".

5. **A vendor re-confirmation flag.** `/o/juniper-rowan/wedding/vendors`, then `/wedding/flags`.
   - Changing a booked vendor's scope raises a flag. It shows on the dashboard until someone acknowledges it (D-41).
   - Verified by `knotwork.spec.ts`: "a vendor-scope change raises a re-confirmation flag, on the dashboard too, until
     acknowledged".

6. **The activity feed.** `/o/juniper-rowan/wedding/activity`.
   - Everything above, with who did it and the before and after values (D-15).
   - Verified by `knotwork.spec.ts`: "the activity feed has all of it, with who and before/after".

7. **A guest declines.** As Juniper, open a household on `/wedding/guests` and press "Show the RSVP link". Open that
   `/r/<token>` link in a private window, with no account.
   - The page greets the household by name ("The Ashbys, please reply by …").
   - Decline both guests. Back on the guest list, "Hal declined: −$87.00" appears and the seats come free.
   - Verified by `guests.spec.ts`: "a guest declines through their own link; the cost delta is named and seats come
     free".

8. **The B list, released as a batch.** `/o/juniper-rowan/wedding/guests/waves`.
   - The freed seats release a B-list batch, exactly up to the cap.
   - Verified by `guests.spec.ts`: "the freed seats release a B-list batch, exactly to the cap and no further".
   - An A-list household and a B-list household get the same RSVP page. Verified by `guests.spec.ts`: "rule 3: an
     A-list household and a B-list household are served the same RSVP page".

9. **The caterer's brief: counts, never names.** The vendor page's read-only link, `/v/<token>`.
   - Shows headcount, meal counts and dietary rollups.
   - Verified by:
     - `guests.spec.ts`: "the caterer's brief carries counts and dietary rollups, never a guest's name" (the brief on
       the vendor's page in the app, where the meal and dietary rollups are checked);
     - `seating-dashboard.spec.ts`: "the caterer's read-only link: counts and no names, no-store and no-referrer;
       replaced, the old one is a 404" (the `/v/` link: counts, no names).

10. **Group gifts.** `/r/<token>/gifts` for a household, and `/o/juniper-rowan/wedding/gifts` for the couple.
    - A household sees only its own contribution.
    - The couple sees who gave, never how much.
    - Verified by `gifts.spec.ts`: "a household gives through the link on its invitation, and sees only its own
      contribution" and "the couple sees each gift's progress and who gave, and no household's amount".

11. **The photo wall.** `/o/juniper-rowan/wedding/photos`, Reception, then Wall. Uploads come through the event's
    `/p/<token>` link.
    - The Reception wall is pre-moderated. A guest's upload appears after approval.
    - Location data is stripped on the way in; only JPEG, PNG and WebP are accepted, up to 10 MB.
    - The wall can be paused.
    - With "reduce motion" on, it changes photo every 20 s instead of 6 (D-206). On `main` a fresh upload can still
      change it sooner. That is fixed in review (PR #15).
    - Verified by:
      - `photos.spec.ts`: "DEMO STORY: a guest opens the upload link, uploads a photo, and it appears on the moderated
        wall after approval";
      - `design.spec.ts`: "review fixes: the current tab is in view on a phone, the wall pauses, and a dead link says so
        without data" (Pause);
      - `design.spec.ts`: "DUX answers: …" (`data-slide-ms` = 20000).

12. **Helpers see only their grants.** Sign in as Maple, then as Hazel.
    - Maple sees the schedule and the budget, and no approvals.
    - Hazel sees her own pledge and what it paid for.
    - Verified by:
      - `knotwork.spec.ts`: "a helper sees the schedule and the budget they were granted, and no approvals";
      - `secrecy.spec.ts`: "a helper linked to a funder sees that pledge and what it paid for, and nothing else of the
        budget".

13. **A private spend.** As Rowan, `/o/juniper-rowan/wedding/budget`.
    - Juniper's private spend is a masked line that still counts in the total.
    - Verified by `secrecy.spec.ts`: "a private spend is a masked line for the other partner, and still counts in the
      total".

14. **Progress dashboard.** `/o/juniper-rowan/wedding/dashboard`.
    - Shows "Tasks: N of M on track (P%)" (D-207), the headcount against the cap, seating, budget, thank-yous and
      contingency plans.
    - Verified by `seating-dashboard.spec.ts`: "the dashboard: every figure in one place, a private spend counted and
      never named, a helper's grants respected".

15. **After the day.** `/o/sage-wren`, as Sage.
    - The home tile reads "N tasks done, M still open", with no lateness, and the life-admin card comes first (D-200).
    - On `main`, the Plan row still shows a "Move the date" tab. It is removed in review (PR #15).
    - Verified by `design.spec.ts`: "DUX answers: a past wedding is calm, …".

16. **Into life-admin mode, with both keys.** `/o/sage-wren`, Sage proposes and Wren approves.
    - The home page becomes the couple's dashboard: the next anniversary, household tasks, the name change and
      thank-yous.
    - The plan becomes a read-only archive.
    - Verified by `lifeadmin.spec.ts`:
      - "the switch takes both keys; then the home page is the couple's dashboard";
      - "a household task recurs by its rule: due now, then three months after it was done";
      - "the archive is read-only, and a helper keeps only the album".

17. **Settings behind one link.** The top bar's Settings link.
    - The bar holds Home, Wedding, Members, Settings and Account. The template's settings pages are listed on
      `/o/<org>/settings` (D-202).
    - Verified by:
      - `design.spec.ts`: "DUX answers: …";
      - `security-pages.spec.ts`: "settings pages render for the … demo owner" (on the template's demo orgs, not the
        couple).

## Not in this walkthrough

- The rain plan and the name change: `contingency-namechange.spec.ts`.
- Seating: `seating-dashboard.spec.ts`.
- The store registry and the thank-you ledger: `thanks.spec.ts`.
- The date-move insurance page, the reminder opt-out and the classifier stub: `productionize.spec.ts`.
- **Not verified:** real phones and screen readers.
