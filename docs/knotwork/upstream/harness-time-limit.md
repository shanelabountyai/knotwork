# Request to saas-foundation: let a clone set the action harness's time limit

**Status: drafted for Shane (D-262, confirmed again in D-292). Filed 2026-12-07: https://github.com/shanelabountyai/saas-foundation/issues/32. Nothing in the template was changed.**

## Title

The INV-01/02/03/04/22 action harness has a fixed 180 s limit, and large clones now hit it in CI

## Body

`tests/invariants/inv-01-04-22-actions.test.ts`, "passes INV-01/02/03/04/22", runs every server action a clone has.
The test's limit is fixed in the file, `180_000`. A clone cannot change it without editing a template-owned file,
which `foundation:drift` then fails on.

What one clone saw (Knotwork, on v1.7.0, with 126 server actions). These are GitHub Actions runs, not estimates:

| Where | Harness time | Result |
|---|---|---|
| D-152, CI at 126 actions | 154.5 s | pass |
| `main` at `6751ab6`, `ci (enforce)` | 156.9 s | pass |
| `main` at `6751ab6`, `ci (off)`, first attempt | 180 s | **timed out** |
| `main` at `6751ab6`, `ci (off)`, re-run | 131.9 s | pass |
| PR #15 head `f5d9d6b`, `ci (enforce)`, first attempt | 180 s | **timed out** |
| PR #15, re-run | not recorded | pass |

The time grows with the number of actions, and CI varies by tens of seconds from run to run. So a clone with
about 120 or more actions gets red runs at random, with nothing wrong in its code. The clone's options today are a
re-run, or a `FOUNDATION_PATCHES.md` entry on a template-owned test.

**Asked for** (either works for us):

1. Read the limit from an environment variable, keeping 180 s as the default. For example:
   `Number(process.env.FOUNDATION_ACTION_HARNESS_MS ?? 180_000)`. A clone then sets it in its own CI file.
2. Or scale the limit with the number of discovered actions. For example: a base value plus a per-action allowance,
   with the per-action figure taken from the template's own measured runs.

Either keeps the harness as strict as it is now in what it checks. Only its time budget changes.

**Not asked for:** any change to what the harness asserts.
