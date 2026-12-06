# Knotwork — the per-person database login spikes (N1 to N4, P1)

Plan: `docs/knotwork/PER-PERSON-DB-ROLES-PLAN.md` (PR #10), section 7, step 2. **These are Shane's hand steps**
(his answer 6, D-216): they need a Neon project, and no unattended run may create or call one. Knotwork is not
deployed and holds synthetic data only; a spike never touches a real role or a real table.

**Run on Neon by Shane, by hand, on 2026-12-04** (a throwaway project, Postgres 18.7; D-256): N1, N2, N3 in two
browsers, N4 warm, and P1 on one Mac. What he saw is in "Record" below. **Still owed:** N4 cold, N2's second half
(#20's role script on a Neon branch) and three P1 rows (D-259). No unattended run has called Neon. Where a script
could also run against a local Postgres, it was, and that result is in "Local results": a local pass says the SQL is
right on stock Postgres 17 and nothing about Neon. (Until the pre-merge review, D-273, this paragraph still said
"Nothing below has been run on Neon", which the record below had made untrue.)

## Before you start (once, about ten minutes)

1. In the Neon console, create a project (Postgres 17) and, in it, a branch named `spikes`. A scratch branch: the
   spikes create and drop roles on it.
2. Copy that branch's **owner** connection string, the **direct** one (host without `-pooler`). Keep it in your
   shell only:
   ```sh
   export SPIKE_OWNER_URL='postgresql://<owner>:<password>@<endpoint>.<region>.aws.neon.tech/neondb?sslmode=require'
   ```
   `SPIKE_OWNER_URL` is read only by `scripts/knotwork/spikes/`. Do not put it in `.env.local`.
3. In the repository: `npm ci`, then, for N3 and N4 only, the Neon driver, which is **not** a dependency of the app:
   ```sh
   npm i --no-save @neondatabase/serverless@1.2.2
   ```
   (`--no-save` leaves `package.json` and the lockfile alone, and a later `npm ci` removes the driver again. 1.2.2
   is the version whose `index.mjs` was read when the scripts were written.)

Every role, schema, table and function a spike makes is named `kwspike…`, and each script drops all of them when it
starts and when it ends (if one is killed part-way, the next run of any spike drops what is left). Each prints one
line per check: `PASS`, `FAIL` or `NOTE`, then a total; the exit code is 0 only when every check passed, and a run
in which no check ran is a failure. No script prints a connection string or a password; each does print the
database host name. **This repository is public: do not paste a host name, a network capture or a
`Neon-Connection-String` header into the record below.**

How a check is judged: "refused" means the database itself said no (an error with an SQLSTATE: permission denied, a
wrong password, a guard's check). A request that never arrived (blocked, timed out, a network error) is reported as
`error` and fails the check, whichever answer was expected. A spike refuses to run on a database that holds an app
schema **unless that database is on `localhost` or `127.0.0.1`** (a local development database is accepted: every
statement touches `kwspike…` objects only), and says so if the URL is a pooled (`-pooler`) one. One refusal on Neon
has no SQLSTATE and is scored `error`: N3.15, a wrong password over HTTP (D-257); a run on Neon therefore ends
with exit code 1 until that check is changed.

**Any `FAIL` or `error` that has no row in a spike's table below is not decided: send the line back before building
on that spike.** The times in the headings are guesses, not measurements.

## The spikes, in order

Run N1, N2, N3 first: they decide what gets built. N4 and P1 measure.

### N1 — may a SQL-created role hold `CREATEROLE`? (about a minute)

```sh
node scripts/knotwork/spikes/n1-createrole.mjs
```

It makes a stand-in provisioner (`LOGIN CREATEROLE`), grants it the partner group `WITH ADMIN OPTION`, and as that
provisioner creates, alters, resets and drops a partner login; then it checks what the provisioner and the partner
must not be able to do (28 checks).

| Result | Meaning | What the build does |
|---|---|---|
| 28 of 28 pass | Neon accepts the plan's `knotwork_provisioner` | Nothing changes: the operator scripts in step 4 use `knotwork_provisioner` |
| **N1.1 fails** (Neon refuses `CREATEROLE` on a SQL role) | There is no provisioner on Neon | **The plan's fallback (section 3):** the operator scripts run as the owner role. Step 4's scripts take whichever URL you give them; set the owner URL where they ask for the provisioner's. Who holds the power does not change (you hold both) |
| N1.1 passes, N1.4 fails | The provisioner cannot add members to the group | Same fallback: the owner creates partner roles |
| N1.9 or N1.23 fails | The provisioner cannot reset or drop a login it made | Same fallback |
| N1.3a, N1.3b, N1.21 or N1.22 fails | The host gave the provisioner or a partner login more than was asked for (an attribute, or membership of a group of the host's own) | **Stop.** Send the line back |
| N1.10 or N1.11 fails on the first try | The host may cache a role's password for a while after it changes | Run N1 once more after a minute. If it then passes, write down the delay: it is how long an operator reset takes to bite, which the plan assumed is "immediately". Not a design failure |
| Any of N1.12 to N1.20 fails | A provisioner or a partner reaches something it must not on Neon | **Stop.** Send the failing lines back; the role design needs another look before step 5 |

### N2 — may the owner create a `BYPASSRLS` login that owns nothing? (about a minute)

```sh
node scripts/knotwork/spikes/n2-bypassrls.mjs
```

It makes a stand-in `app_sys` (`LOGIN BYPASSRLS`), a table with forced row-level security and a guard trigger, and
checks that the login crosses the policy, owns nothing, and is still refused by the trigger (14 checks).

| Result | Meaning | What the build does |
|---|---|---|
| 14 of 14 pass | `app_sys` exists on Neon as section 6 describes | Step 6 ships as built |
| **N2.1 fails** | Neon will not give `BYPASSRLS` to a SQL-created login | The plan names no fallback for this one. Step 6 cannot take the owner URL out of the running app on Neon, and Q2's second half is not met. **It comes back to you.** Step 3 and step 4 do not depend on it |
| N2.6 fails | The login was put in another role (for example `neon_superuser`) | **Stop**: it would not be bound by the guards. Send the line back |
| Any of N2.7 to N2.13 fails | A non-owner `BYPASSRLS` login can get round a trigger on Neon | **Stop.** Section 6's claim does not hold there |

**N2, second half (the plan: "the enforce suite passes with it as the system URL").** This is not in the script: it
runs Knotwork's own test suite against a Neon branch with the real `app_rw` and `app_sys`, which needs step 6's role
setup script. The commands are in step 6's pull request. On CI the same suite runs against Postgres 17 with `app_sys`
as the system URL; that is not Neon either.

### N3 — a browser signs as its own database login (about ten minutes; the one that can stop the design)

```sh
node scripts/knotwork/spikes/n3-browser/serve.mjs
```

Then open **http://127.0.0.1:8410** in the browser under test, open the developer tools on the Network tab, press
"Run N3 from this browser", and read both the page and the terminal. Press Ctrl-C in the terminal when done; that
drops everything the spike made.

What happens: the script makes a login with no grants except two spike functions and hands its URL to the page. The
page (not the local server) connects to Neon with Neon's serverless driver over HTTPS and calls a `SECURITY DEFINER`
function that returns `session_user`. The owner then looks at the signature table from its own side.

The terminal's total counts every line the page reports, for every run; press Ctrl-C only after the last browser.

| Result | Meaning | What the build does |
|---|---|---|
| N3.1, N3.2, N3.4 and N3.16 pass | A browser reaches Neon as a SQL-created login, and the database itself names that login | **Step 5 can be built** as the plan describes |
| **N3.1 fails** (the request is blocked: CORS, an auth error, the endpoint refuses the role) | The chosen route does not exist on Neon | **Stop. The design comes back to you** (your answer 6). Nothing in steps 3, 4 or 6 has to be undone, but step 5 is not built |
| N3.1 passes, N3.2 fails (`session_user` is some pooled or proxy role) | The database cannot tell who is asking over HTTP | **Stop**, as above. Write down what `session_user` was |
| Any of N3.5 to N3.11 fails | A no-grant login reaches more on Neon than on stock Postgres | **Stop**; send the lines back |

Write down (privately, not in this file), from the Network tab, for the request the page makes to Neon: which host
it went to, whether an `OPTIONS` preflight was sent before it, and the value of `access-control-allow-origin` on
the response. **The host may not be your endpoint's own:** the driver's `index.mjs` (1.2.2) builds its address by
replacing the first label of the host with `api.`, so the request is expected to go to a regional `api.…` host
shared by other Neon projects, with the connection string in a request header. If that is what you see, say so
when you report N3: step 5's `connect-src` rule would have to name that shared host. That is the
"CORS behaviour" the plan asks for; it decides the `connect-src` rule step 5 adds. Then run it once more in each
browser a partner is likely to use (Safari and Chrome at least). N3.12 to N3.14 are notes: what the login can see.

### N4 — connections and round-trip time (about fifteen minutes, mostly waiting)

```sh
node scripts/knotwork/spikes/n4-connections.mjs            # warm; ends by watching for up to 10 minutes
# later, once the Neon console shows the compute as suspended (idle for its scale-to-zero time):
node scripts/knotwork/spikes/n4-connections.mjs --cold
```

It prints numbers; it has no pass or fail. Copy the `N4.` lines into the record below.

| Line | What it tells the build |
|---|---|
| N4.1, N4.2 round trips | The cost of one signature when the compute is awake |
| N4.3 connections open after a query, and N4.5 how long they linger | Whether idle per-partner connections pile up against `max_connections` (the plan's open question) |
| N4.4 six at once with `CONNECTION LIMIT 2` | Whether the limit refuses the extra statements or queues them over HTTP. Step 5 decides from this whether its page has to retry |
| N4.cold | What a partner waits when the branch had scaled to zero |

Nothing here stops the build. If N4.5 shows connections staying open for many minutes, say so: the cap on enrolled
partners may need to be lower than the role limit suggests.

### P1 — passkey PRF on the devices you and a second person use (about twenty minutes)

```sh
node scripts/knotwork/spikes/p1-prf/serve.mjs      # then open http://localhost:8411 on this machine
```

The page creates a throwaway passkey with the PRF extension, uses it, and shows a 16-character fingerprint of the
PRF value (never the value). `http://localhost` works on this machine only. **For a phone, and for one synced
passkey on two devices, the two files in `scripts/knotwork/spikes/p1-prf/` (`index.html`, `prf.js`) have to be
served over HTTPS on one host name that both devices can open.** They are static and send nothing anywhere. Where
you put them is your call; a passkey made on one host name does not exist on another.

Checklist, one row per device and browser in the record below:

1. Press 1. Note what `P1.a` says: was a PRF value returned at creation, or only later?
2. Press 2 twice. `P1.b` must say a value came back, and the second press must say **the same value as last time**.
   `P1.c` must say the wrapped secret unwraps.
3. **One synced passkey, two devices** (for example a Mac and an iPhone on one iCloud account): make the passkey on
   the first (press 1), wait for it to sync, open the page on the second, press 3, pick that passkey. Compare the
   two fingerprints by eye. Same or different: write it down. The build does not rely on "same" (every further
   device is added as a further authenticator), so "different" is a finding, not a stop.
4. **One cross-device run**: the phone needs a passkey for this host name first (make one on the phone with
   press 1, and note its fingerprint from press 2). Then on a laptop, press 3 and choose "use a phone" (the QR
   flow). Note whether a value came back **and whether its fingerprint is the one the phone showed directly**; the
   plan's own table records wrong values in this flow on some phone versions.
5. Repeat 1 and 2 on the second person's main device.
6. Delete the throwaway passkeys from each password manager.

| Result | Meaning | What the build does |
|---|---|---|
| A value at creation or on first use, the same twice, and it unwraps | That device can enrol | Nothing changes |
| No PRF value on a device (`FAIL  P1.b NO PRF value`) | That device is refused (your answer 2: no recovery code, no server-held password) | Nothing changes in the build. If it is a device one of you relies on, that is for you to weigh before a real couple enrols |
| A different value on the second press with the same passkey | That authenticator cannot hold a wrapped password at all | Send the line back with the device and browser; the enrolment page's test (wrap, then unwrap) refuses it |

## Record (filled in by hand; Neon rows are Shane's runs of 2026-12-04, D-256)

| Spike | Date | Where (Neon region, browser, device) | Result | Notes |
|---|---|---|---|---|
| N1 | 2026-12-04 | Neon us-east-2, Postgres 18.7, from Node on Shane's Mac | **PASS 28/28** | Every refusal by the database with an SQLSTATE (`42501`, `28P01`). A reset password bit at once (N1.10, N1.11 on the first try: no caching delay). D-256 |
| N2 | 2026-12-04 | same | **PASS 14/14** | `app_sys` stand-in: BYPASSRLS and nothing more, owns 0, member of nothing (not `neon_superuser`); the guard trigger refused it (`23514`); `session_replication_role` refused |
| N2 second half | | | not run | Needs #20's role setup script on a Neon branch; its commands are in #20 |
| N3 (first browser) | 2026-12-04 | Chrome 157, macOS | **PASS** on N3.1, N3.2, N3.4, N3.16; N3.15 FAIL (D-257) | `session_user=kwspike_browser`, `current_user=neondb_owner`; N3.5 to N3.11 refused (`42501`). Request went to the shared regional `api.<region>.aws.neon.tech` host, not the project's endpoint; `access-control-allow-origin: *`; preflight: required by the custom header, not seen separately in the filtered list. Round trips 45 to 49 ms. N3.15: Neon answered the wrong password with HTTP 400, "password authentication failed", no SQLSTATE: a real refusal the script scores as `error` (D-257) |
| N3 (second browser) | 2026-12-04 | Safari 26.5, macOS | **PASS**, the same as Chrome; N3.15 the same | Round trips 46 to 48 ms. Terminal over 4 runs: 48 of 52, the 4 failures all N3.15 |
| N4 warm | 2026-12-04 | from Node | measured | N4.1 268 ms; N4.2 median 48 ms (46 to 132, n=20); N4.3 1 idle connection after a query; **N4.4 six `pg_sleep(3)` at once under `CONNECTION LIMIT 2`: 6 worked, 0 refused, 18.4 s, at most 1 connection: queued one at a time on one connection** (so the limit of 2 was never reached over HTTP **by one client**; two devices at once, or a direct connection holding a slot, were not observed: D-274); N4.5 the idle connection closed after about 304 s |
| N4 cold (timed from Node as the owner, not from a browser) | 2026-12-04 | from Node, as the owner | measured | **N4.cold first query after suspension 926 ms**; the next five median 44 ms (43 to 46). A partner whose signature wakes the branch waits about a second. Run after the console showed the compute idle |
| P1 (device 1) | 2026-12-04 | Mac, Chrome 157, platform passkey (iCloud Keychain) | **PASS** | PRF value at creation; the same fingerprint at creation and on use; the wrapped secret unwrapped |
| P1 (device 2) | 2026-12-04 | the same Mac, Safari 26.5, platform passkey | **PASS** | PRF value at creation; the same fingerprint on use; unwrapped. (A second person's device: owed, D-259) |
| P1 (one synced passkey, two devices) | | | owed before a real couple enrols (D-259) | Needs the two files over HTTPS on one host name |
| P1 (cross-device, QR) | | | owed before a real couple enrols (D-259) | as above |

## Local results (2026-12-03, a cloud sandbox; **local Postgres only, not Neon**)

Postgres 17.12 (the `@embedded-postgres/linux-x64` binaries, as D-05), a real superuser standing in for the owner,
password (SCRAM) authentication on host connections. Commands as above with `SPIKE_OWNER_URL` pointing at a scratch
local database.

| Spike | Command | Result here | What that does and does not show |
|---|---|---|---|
| N1 | `n1-createrole.mjs` | 28 of 28 checks passed, exit 0 | Stock Postgres 17 accepts the provisioner design, including the admin-option rule of Postgres 16+. Says nothing about whether Neon accepts `CREATEROLE` |
| N2 | `n2-bypassrls.mjs` | 14 of 14 checks passed, exit 0 | A non-owner `BYPASSRLS` login is bound by a trigger on stock Postgres. Here the owner is a superuser; on Neon it is not |
| N3 | `n3-browser/serve.mjs --direct` | 12 of 12 checks passed, exit 0 (`session_user=kwspike_browser`, `current_user=postgres` inside the function) | The SQL only, over an ordinary connection. **The browser route was not exercised**: a local Postgres has no HTTPS SQL endpoint |
| N3 page | `serve.mjs`, the page opened in headless Chromium | the page loaded the driver and ran; all 15 checks were reported `FAIL` as `error` ("Failed to fetch"), none as a pass; the terminal counted them (0 of 16, exit 1); a cross-origin post to the local server got 403 | Only that the page and the local server work end to end. Not N3 |
| N4 | `n4-connections.mjs --direct` | with two connections open a third was refused: `too many connections for role "kwspike_n4"`; after closing, a new one connected | `CONNECTION LIMIT` on direct connections. Nothing about Neon's HTTP endpoint, its pooler, lingering or timing |
| P1 | the page in Playwright's Chromium with a DevTools virtual authenticator | `hasPrf: true`: a value at creation, the same fingerprint on three uses, the wrapped secret unwrapped. `hasPrf: false`: `prf.enabled` false, no value, the refusal line shown | The page's logic. **No real authenticator, device or password manager was used** |
