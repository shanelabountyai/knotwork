# Knotwork: cost

**Knotwork is not deployed.** No host, database service, email provider or SMS provider is set up for it, so it has
no running cost to measure. This file keeps three kinds of figure apart:
- **measured:** a command or a GitHub record, with its source;
- **limits:** caps written in the code;
- **not measured:** everything else.

It describes `main` at `5344cad` (4 Dec 2026). The CI figures are from `6751ab6`, the head of `main` when they were
measured on 2 Dec 2026.

## Measured

| What | Figure | Source |
|---|---|---|
| CI for one push to `main`: `ci (enforce)` | 14 min 4 s | GitHub check run on `6751ab6`, 19:23:44 to 19:37:48 UTC, 2 Dec 2026 |
| CI: `ci (off)` | 14 min 38 s (attempt 2) | same commit, 19:39:08 to 19:53:46 UTC; attempt 1 failed at 19:32:09 on the harness timeout |
| CI: `modules-removed` | 2 min 7 s | same commit |
| CI: `oracles` | 1 min 13 s | same commit |
| The template's action harness in CI, against its fixed 180 s limit | on `6751ab6`: 156.9 s (`ci (enforce)`) and 131.9 s (`ci (off)`, re-run). **The first `ci (off)` attempt timed out at 180 s and failed**; earlier: 149.5 s at 123 actions, 158.5 s at 124, 154.5 s at 126 | job logs of Actions run 46951317584 (attempts 1 and 2); D-133, D-152 |
| Playwright, the whole suite, in this run's cloud sandbox | 58 passed in 2.0 min (production build) | `npm run test:e2e`, 2 Dec 2026, branch `fix/dux-review` (PR #15) |

The sandbox is not CI hardware; treat its timing as one observation.

## AI model calls

**None.** Knotwork calls no model. The photo classifier is a local, deterministic stub (D-135), and a structure test
forbids network and model calls in the classifier files. Model cost is zero by construction, not by measurement.

## Limits (caps in the code, not usage)

| Limit | Value | Where |
|---|---|---|
| Upload size | 10 MB, checked while reading | `src/lib/knotwork/uploads/caps.ts` (`MAX_BYTES`) |
| Image size | 50 megapixels, from the header before decoding | same file (`MAX_PIXELS`) |
| Photo uploads per device | 30 per 10 minutes | `rules/photo-limits.json` |
| Photo uploads per address | 300 per 10 minutes | same |
| Photo uploads per event | 1,500 per hour; at most 5,000 photos per event | same |
| Outbox drain | 25 messages per cron run (the template's) | `docs/knotwork/PRODUCTIONIZE.md` |
| Message length | subject 150 characters; email body 4,000; a text message 3 segments | `checkMessage` in `guests/delivery.ts` |
| Spend that needs both partners | strictly over $500.00, by default; each couple can change it with both keys | D-12, D-14, D-37 |
| Couples per database branch, under the per-person login plan | about 245, computed in PR #10's plan from Neon's documented 500 roles per branch; Shane chose to stop enrolling there and decide then (1 Dec 2026) | PR #10 (open), decisions "Imported from chat"; Neon's figure **not re-checked** here |

## Not measured

- **Hosting:** Neon is the planned host. No plan was chosen and no price is quoted here.
- **Email (Resend) and SMS (Twilio):** no key is set. No volume or price was estimated.
- **Cron frequency:** `vercel.json` asks for one run a day. `PRODUCTIONIZE.md` explains why real sends would need more.
  No Vercel project is linked.
- **Per-couple running cost:** not measured, and not estimated.
