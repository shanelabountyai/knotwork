# Knotwork: executive brief

**Status: not deployed.** Knotwork is a portfolio build on synthetic data only. Nobody uses it, and it has no users,
customers or results to report. This brief describes `main` at `5344cad` (4 Dec 2026).

## At a glance

- **Who it's for:** an engaged couple who plan together as equals, and the people around them. Helpers (a parent, a
  planner) see only what they are granted. Guests answer through a link, with no account. Vendors get a read-only
  brief.
- **What was decided:**
  - The expensive mistakes need both partners. These are booking a vendor, signing a contract, a spend over
    $500.00, moving the date, changing those rules, removing a guest, and switching modes (D-12, D-14, D-37, D-143).
  - The person who signs up first can act alone, marked "solo", until the second partner first joins. After that, two
    keys for good (D-33, D-34).
  - The only date stored is the wedding date; every other deadline is worked out from it.
- **What was left out:**
  - payments (money is recorded, never charged);
  - a vendor marketplace;
  - a website builder;
  - real email and SMS (captured, never sent);
  - AI photo moderation (a local stub may advise; people decide, D-135);
  - PDF uploads (images only, D-65).
  - Landing a one-workspace person straight in their workspace after sign-in was asked of the template, not built
    (D-201).
- **The complete journey:** plan backwards from the date → decide together → invite in waves → gifts and a live photo
  wall → a calm view after the day → the couple's life-admin home (anniversaries, household tasks, name change,
  thank-yous).
- **Why come back in week three:**
  - The plan keeps itself current. Move the date and every task moves with it, after a preview and the other
    partner's yes.
  - Every wedding page shows what waits for your approval and which vendors need re-confirming (D-203).
  - The RSVP chase shows who still owes an answer against a deadline worked out from the vendors' counts.
- **Design:** its own calm look (plum on linen), built for phones as much as desktops (D-154).
  - Five plain tabs (D-173).
  - Status shown in words and symbols, not colour alone.
  - Large tap targets.

## The idea in one paragraph

Most shared accounts have one owner and some guests. A wedding has two owners who are equals, and the mistakes that
cost money are the ones one of them makes alone. Knotwork makes those actions need both partners, and it logs
everything else with who did it and what changed.

## Why it holds

**Three layers, each tested:**
1. One piece of code is the only one allowed to carry out a two-key action.
2. The database itself refuses a booked vendor, a moved date or an over-threshold spend unless an approved request
   names it. The tests attack it with raw database statements.
3. Every two-key action is attacked as a single partner, and the tests check that nothing changed.

**The changes the threshold rests on:**
- Changing the threshold is itself a two-key action (D-12). Otherwise one partner could raise the threshold and then
  spend alone.
- After independent reviews, the database guards were tightened three times: D-170, D-190 to D-198, D-209.

**One gap is open and stated plainly (D-190):** someone with direct database access could still forge the other
partner's approval. Closing that needs a separate database login per person. Shane has made that a condition before
any real couple uses Knotwork, and the design is planned in PR #10.

## What it would cost

**Nothing has been measured, because nothing runs anywhere.** `docs/COST.md` has the detail.

| Item | Figure | Source |
|---|---|---|
| AI model calls | none: Knotwork makes no model calls | by construction (CLAUDE.md) |
| Hosting | not chosen in detail and not priced; the planned host is Neon | decisions, "Imported from chat" |
| Email and SMS | not priced; no provider key is set | `docs/knotwork/PRODUCTIONIZE.md` |
| CI time per push to `main` | about 14 min for each of the two full test jobs; on `6751ab6` one of them (`ci (off)`) failed once on the template action harness's 180 s timeout and passed on a re-run | GitHub check runs and job logs on `6751ab6`, measured |

## What's next

1. **A database login per person** (PR #10, a plan only). Shane answered its six open questions on 1 Dec 2026. Real
   couples wait for it.
2. **The post-merge review fixes for the design round** (PR #15) are merged; D-211, D-212 and D-214 are open for Shane.
3. **Before any real sends:**
   - delivery receipts and inbound STOP replies (no webhooks; not built);
   - a sending domain;
   - SMS registration;
   - a cron schedule that suits the couples' daytime (`PRODUCTIONIZE.md`).
4. Shane clicks through `docs/DEMO.md`. No stop has been clicked through by him yet.

## Numbers in this brief

Every figure here comes from the repository or from a command run on 2 Dec 2026:
- $500.00 comes from the code (D-14);
- CI durations come from GitHub's check runs.

None of them is a benchmark or a user result.
