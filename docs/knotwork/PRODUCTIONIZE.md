# Knotwork: turning on real delivery (productionize notes)

Phase 5, slice E (D-134). Knotwork's reminders are ready for the template's two transports, the Resend email transport
(`src/core/email/transport.ts`) and the Twilio SMS transport (`src/modules/notifications/sms.ts`). Neither is changed
by Knotwork, and nothing has been sent: there are no keys in any environment, and outside production every message is
captured as a `CapturedMessage` row instead. Turning sends on means setting the keys below. That step is Shane's.

## What happens today

| Piece | Where | State |
|---|---|---|
| RSVP reminders, by the button | `/wedding/guests/chase`, `sendDueReminders` in `src/lib/knotwork/guests/store.ts` | Ready |
| RSVP reminders, on a schedule | `sendRemindersEverywhere` in `guests/public.ts`, called first in `src/app/cron-jobs.ts` | Ready; per couple, off by default (`GuestPlan.autoReminders`, the checkbox on `/wedding/guests/waves`) |
| A channel per household | `Household.remindVia` (`email`, `sms`, `none`), set on the household page | Ready |
| SMS consent | `Household.smsConsentOn`, a date of fact typed by the couple; the database refuses `sms` without it and a phone | Ready (see the consent notes) |
| Opt-out | `/r/[token]/stop` (page) and `/r/[token]/stop/confirm` (post), on the household's own RSVP token | Ready; one-way (D-139) |
| Length and content guards | `checkMessage` in `guests/delivery.ts`: one-line subject up to 150, email body up to 4,000, a text message up to 3 segments | Ready |
| Quiet hours for scheduled texts | 9:00 to 19:59 in the wedding's time zone (`SMS_HOURS`) | Ready |
| Outbox drain | the template's `drainOutbox` (25 rows a run, 5 attempts with back-off, at-least-once) | Template-owned |
| Delivery status, bounces, replies | none | Stub: see "Still a stub" |

The request each provider would receive is pinned by `tests/knotwork/delivery-db.test.ts`, which drains the outbox
against a stubbed `fetch` with fake keys set in that test only: Resend gets `POST https://api.resend.com/emails` with
`Authorization: Bearer <key>`, `Content-Type: application/json` and `{ from, to, subject, text }`; Twilio gets
`POST https://api.twilio.com/2010-04-01/Accounts/<sid>/Messages.json` with HTTP Basic auth and a form body
`To`, `From`, `Body`. With the keys unset in production nothing is sent, nothing crashes, and each row keeps its error
(`Email provider is not configured`, `SMS provider is not configured`) for the next attempt.

## Environment variables to set

Names only, all from `src/core/env.ts`. Set them in the hosting provider's environment settings, never in a file.

| Name | What for | Notes |
|---|---|---|
| `APP_URL` | the links in every reminder (RSVP and stop) | the public origin, `https://...`; already required |
| `AUTH_SECRET` | seals the stored copy of each RSVP link so a reminder can carry it | already required; rotating it makes saved links unreadable (D-59) |
| `CRON_SECRET` | `/api/cron` refuses without it | at least 16 characters |
| `RESEND_API_KEY` | the email transport | required in production by `parseEnv` |
| `EMAIL_FROM` | the sender, like `Juniper & Rowan <rsvp@mail.example.com>` | an address on the verified domain |
| `EMAIL_SANDBOX_TO` | outside production: really send, but only to this address | for a preview check before launch |
| `EMAIL_ENABLED` | `0` is the kill switch: nothing sent or captured | |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | the SMS transport | |
| `TWILIO_FROM` | the sending number, in international form (`+1...`) | must be registered for the messaging it carries (below) |
| `SMS_SANDBOX_TO` | outside production: really send texts, but only to this number | |
| `SMS_ENABLED` | `0` is the kill switch | |
| `VERCEL_ENV` | set by Vercel; real sends happen only when it is `production` (or with a sandbox address) | do not set by hand |

## The cron to schedule

`vercel.json` calls `GET /api/cron` once a day at 06:00 UTC (`0 6 * * *`), with `CRON_SECRET` as a bearer token.
Each run, in order: Knotwork's scheduled reminders (for couples who turned them on), then the outbox drain (up to 25
messages), then the template's other jobs, then the photo retention purge.

Before real sends, change the schedule:

- **06:00 UTC is midnight to 1 am in the US.** Emails go anyway (they wait in the inbox). Scheduled text messages are
  held by the quiet hours and would never go from a 06:00 UTC run for a US wedding; they still go from the button.
  Run the cron hourly (`0 * * * *`) or at least once in the couples' daytime (for the US, `0 15 * * *`).
- **The drain sends 25 messages a run.** One daily run can fall behind a large guest list on a reminder day. Hourly
  runs clear 600 a day. Reminders are idempotent (one per household per cadence step, recorded in `ChaseEvent` in the
  same transaction as the outbox row, under the wedding lock), so more frequent runs never send a step twice.
- Hobby plans allow one cron a day; hourly needs a paid plan, or an external scheduler calling `/api/cron` with the
  bearer token.

`vercel.json` is not changed by Knotwork; the schedule is a deploy decision.

## Email: sender and DNS verification (Resend)

1. In Resend, add the sending domain (a subdomain such as `mail.example.com` keeps the main domain's reputation apart).
2. Add the DNS records Resend shows for it, at the DNS host: the SPF record (TXT, or the MX + TXT pair on the
   subdomain Resend uses for bounces) and the DKIM record(s). Wait until Resend shows the domain as verified.
3. Add a DMARC record for the domain (TXT at `_dmarc`), starting with `p=none` and a reporting address, then
   tightening once reports are clean.
4. Set `EMAIL_FROM` to an address on that domain, and `RESEND_API_KEY` to a key scoped to sending.
5. On a preview deployment, set `EMAIL_SANDBOX_TO` to your own address, queue a reminder, run the cron, and read the
   message: the RSVP link and the stop link must both open on the deployed origin.
6. The template transport sends `from`, `to`, `subject` and `text` only, so no `List-Unsubscribe` header is set. The
   stop link is in every body. A `List-Unsubscribe` header (with the one-click post, RFC 8058) would need a change to
   the template-owned transport: a `FOUNDATION_PATCHES.md` entry and a decisions row, or an upstream change.

## Text messages: Twilio, registration and consent

1. Get a sending number (or a Messaging Service) in Twilio. For US recipients, application-to-person texts from a
   10-digit number need A2P 10DLC registration (a brand and a campaign describing these reminders, with sample
   messages and the opt-in wording); a toll-free number needs toll-free verification instead. Texts from an
   unregistered number are filtered or refused by the carriers.
2. Set `TWILIO_FROM` to that number in international form, then `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN`.
3. On a preview, set `SMS_SANDBOX_TO` to your own phone and check one reminder end to end.

Consent notes:

- A household is reminded by text only when the couple has recorded **the day the household agreed** to texts
  (`smsConsentOn`, a date of fact) and a phone number in international form. The database refuses `sms` without both,
  and the phone cannot be cleared while texts are the channel.
- Knotwork records the date, not the evidence. Keep how the household said yes (a message, a form) outside the app,
  and record the date only after an explicit yes for reminder texts; an RSVP card or a phone number on file is not
  consent.
- Every text names the wedding, carries the RSVP link and a "Stop reminders" link on the same token. The stop is
  immediate and the couple cannot undo it (D-139).
- Replying STOP to the number is handled by Twilio's opt-out handling, not by Knotwork: Twilio blocks further texts
  to that phone, but the household is not marked as stopped here, and each later text to it fails at the provider and
  is retried by the drain up to five times. Until an inbound webhook exists (below), ask couples to use "No
  reminders" for anyone who texts STOP.
- Scheduled texts go only between 9:00 and 19:59 in the wedding's time zone.
- Texts carry no household name, and no list, wave or invite date (rule 3; the A-vs-B sweep covers every body).

## The database on Neon: which URL goes where (plan PR #10, section 6)

**Not verified on Neon** (spike N2 in `docs/knotwork/SPIKES.md` asks whether Neon lets the owner make a `BYPASSRLS`
login in SQL). Verified here on Postgres 17 only, where CI's `shipped` leg runs the whole app this way.

The rule (Shane's Q2): **the database owner's URL is not in the running app.** A table's owner can switch off its own
triggers, so an app that holds the owner's URL can undo every guard. The app gets two logins that own nothing:

| Login | Made by | What it is | Goes in the host's settings as |
|---|---|---|---|
| `app_rw` | `app-roles.ts`, as the owner | `LOGIN NOBYPASSRLS`; row-level security binds it | `DATABASE_URL` (through the pooler, the `-pooler` host) |
| `app_sys` | `app-roles.ts`, as the owner | `LOGIN BYPASSRLS`, **owns nothing**: it crosses workspaces for the closed list of paths in `src/core/db/cross-org.ts`, and every trigger binds it | `DATABASE_URL_SYSTEM` (through the pooler) |
| the owner (the role the Neon console made) | Neon | migrates; owns every table | **Nowhere in the host's settings.** Your password manager only |

Also set `RLS_MODE=enforce`. **Do not set `DIRECT_URL` in the host's settings at all**: nothing at run time reads it
(a test holds that), and the build does not migrate.

### Once per database, from your own machine

```sh
# 1. migrate, as the owner (the direct host, not the pooler)
ALLOW_CLOUD_DB=1 DIRECT_URL='<owner url, direct>' DATABASE_URL='<owner url, direct>' npx prisma migrate deploy
# 2. make the two logins and their grants, as the owner
ALLOW_CLOUD_DB=1 KNOTWORK_OWNER_URL='<owner url, direct>' \
  KNOTWORK_APP_RW_PASSWORD='<32+ characters you chose>' KNOTWORK_APP_SYS_PASSWORD='<another 32+>' \
  npx tsx scripts/knotwork/operator/app-roles.ts
# 3. at any time: are the two logins still fit to run as? (changes nothing, needs no passwords)
ALLOW_CLOUD_DB=1 KNOTWORK_OWNER_URL='<owner url, direct>' npx tsx scripts/knotwork/operator/app-roles.ts --check
```

Step 2 refuses, and says why, if either login is a superuser, can create roles or databases, owns a table,
function, type, schema or the database, is a member of another role, may create objects, holds TRUNCATE, TRIGGER
or REFERENCES on a table, may set a server parameter, or may write the migration history; `--check` looks for the
same things. It is a list of the ways found so far, not a proof that there is no other. It also refuses if the host will not create `app_sys` with `BYPASSRLS` (that is spike N2 failing: the system URL
cannot leave the owner on that host, and that decision comes back to Shane). Run step 2 again after a later
migration; `--rotate` changes both passwords. Never make these two logins in the Neon console or with the Neon API:
roles made there join `neon_superuser`.

This replaces, for Knotwork, the SQL block and the "`DATABASE_URL_SYSTEM` = the owner" line in `README.md`'s
"Row-level security on Neon" (that section is the template's and is not edited here).

### Later migrations

As step 1, from your machine, with the owner's URL from your password manager. When there is a deployment, a
manually started workflow that holds the owner's URL as a secret of a protected environment, and does nothing
else, is the plan's other option; it is not built. Either way it is never part of the app's build.

### Locally

Nothing changes: `npm run db:setup` (the template's) still writes the owner as `DATABASE_URL_SYSTEM` in
`.env.local`, on a laptop database with synthetic data. The shipped shape is what CI's `shipped` leg runs.

## Still a stub, or not built

- **No delivery status.** A message counts as sent when the provider accepts it. Bounces, complaints, carrier
  failures and STOP replies are not received (no webhook routes for Resend or Twilio). Building them means two new
  public routes with signature checks, which is its own decision.
- **The classifier is a local stub** (D-135): `photos/classify.ts` holds `none` and a statistics-based `stub` for
  tests and the demo. A real model plugs into the `PhotoClassifier` interface in `photos/classifier.ts`. The structure
  test forbids network calls, model calls and environment keys in the classifier files; a hosted model would be a
  deliberate change to that test, with a decisions row, a data-processing agreement, and the same rule that advice
  never removes or publishes a photo.
- **Outbox rows keep the address and the body**, which carries the household's RSVP link (a credential), until the
  template's sweep deletes sent rows after 7 days. Anyone with database access can read them in that window.
- **Delivery is at least once** (the template's drain): a crash after the provider accepts a message sends it again
  when the lease runs out.
- **Captured messages** (outside production) are kept in `CapturedMessage` with their bodies; the demo inbox reads
  them.
- Only RSVP reminders use the outbox. Nothing else in Knotwork sends a message.

## A database login per partner (the operator's runbook; plan PR #10, step 4)

**Required once step 5 ("guards on", D-265 to D-272) is merged; not verified on Neon.** From then, every designated
action (CLAUDE.md rule 2) needs a signature from the acting partner's own database login: the database refuses an
unsigned proposal or answer (trigger `ConsentRequest_proven_actor`). A partner with no enrolled signing device can see
requests but cannot propose, approve, decline or withdraw one; the form says so and links to Signing. The demo couples
sign with their public demo logins. Knotwork is not deployed; the browser-to-Neon signing route has been run only in
the spikes (D-256), not through the app.

What exists: each partner can make a signing passkey on the **Signing** page (linked from Approvals). Their browser
makes a random database password, keeps it wrapped under the passkey, and seals a copy to the operator's public key.
The operator (Shane) checks a fingerprint with the partner out of band and runs a script that creates that partner's
Postgres login. The app never holds a partner's password, the provisioner's, or the operator's private key.

### Once per deployment

1. **Choose the permanent domain first** (Shane's answer 5). A passkey, and every password wrapped under it, works
   only on the host name it was made on. Moving the app to another domain orphans every wrapping: each partner is
   reset and enrols again.
2. **Make the operator's enrolment key**, on your own machine, and commit only its public half:
   ```sh
   npx tsx scripts/knotwork/operator/keygen.ts ~/somewhere-outside-the-repo/knotwork-operator-key.json
   ```
   Paste the line it prints into `src/lib/knotwork/signing/operator-key.ts` (`OPERATOR_PUBLIC_KEY`), in a commit of
   its own. Until that is deployed, enrolment is closed: the page says so and the action refuses. Keep the private
   file in your password manager. It never goes in the repository, the host's settings or CI.
3. **Make the provisioner**, as the database owner, after `prisma migrate deploy`:
   ```sh
   ALLOW_CLOUD_DB=1 KNOTWORK_OWNER_URL='<owner url>' KNOTWORK_PROVISIONER_PASSWORD='<32+ characters you chose>' \
     npx tsx scripts/knotwork/operator/roles.ts
   ```
   `knotwork_provisioner` can create and drop partner logins and nothing else of note (it reads no wedding table).
   Its URL lives in your password manager and your shell. **Never in the app's environment, never in CI.** If the host
   refuses `CREATEROLE` on a SQL-made role (spike N1), skip this step and use the owner's URL wherever a command
   below says `KNOTWORK_PROVISIONER_URL`.
   Never make a partner login in the Neon console or with the Neon API: roles made there join `neon_superuser`.

### For each partner

1. They open **Signing** from the Approvals page **of the wedding they are a partner of**, create a signing passkey,
   and read you the 16-character fingerprint **themselves**, by phone or in person. Not in a message from the app.
   The fingerprint covers the person, that wedding and the new password.
2. You run, with what they read out:
   ```sh
   ALLOW_CLOUD_DB=1 KNOTWORK_PROVISIONER_URL='<provisioner url>' KNOTWORK_OPERATOR_KEY_FILE=~/…/knotwork-operator-key.json \
     npx tsx scripts/knotwork/operator/enrol.ts --email <their email> --workspace <slug> --fingerprint "<what they read>"
   ```
   It refuses unless the fingerprint matches that person, that workspace and what was sealed, and the person is an
   owner of the workspace; it then prints the account and workspace ids it enrolled. **If it says the fingerprint
   does not match, do not retry with another value: have them start again.** A mismatch is what a forged enrolment,
   or an email or workspace address re-pointed in the database, looks like.
3. A further device needs no operator step: the partner adds it from a device that can already sign.
4. A partner of a second wedding cannot be enrolled for it yet: one login, one workspace (D-242). Not built.

### When something goes wrong

| Situation | What to do |
|---|---|
| A partner lost every signing device | `reset.ts --email <their email>` first changes nothing and names the account, login and workspace that email leads to; if that is the person, run it again with `--confirm <that login>`. Then they enrol again from step 1 (a new passkey, a new fingerprint). Nothing the app or the other partner holds can do this |
| A workspace or an account was deleted | Its login still exists and still counts toward the host's role limit. `sweep.ts` lists such logins; `sweep.ts --apply` removes them |
| The enrol script warns about the number of roles | It warns from 400 and refuses at 490 (Neon allows 500 a branch). Nobody enrolled is affected. Getting past it is your decision (PR #10, section 8, question 4) |
| A device says its passkey "cannot hold a signing key" | That authenticator gives no PRF value. It is refused; there is no recovery code and no server-held copy (your answer 2). A phone's built-in passkey or a security key works |
| The provisioner's password may have leaked | `roles.ts --rotate` with a new `KNOTWORK_PROVISIONER_PASSWORD`. Never drop and re-create the role: that loses its rights over every partner login |

### Do not

- Put `KNOTWORK_OWNER_URL`, `KNOTWORK_PROVISIONER_URL` or the operator key file anywhere the app or CI can read.
- Create a preview or development branch from a Neon branch that holds real partners: a child branch is understood
  to copy its parent's roles and passwords (not verified; PR #10, "Not verified").
- Seed the demo couples on a database that holds real couples: demo logins have public passwords. The seed makes
  them only for the workspace and accounts it has just created, and the scripts refuse to give a public password
  to a login not marked as a demo one where the app cannot write; but the seed itself turns whichever account
  holds a demo email address into a demo account, and anyone who learns the host can connect as a demo login and
  read the system catalogs.

### What stays open (see the plan's "What is closed, and what is not")

Before step 5: everything D-190 recorded. With it: the operator and the host can become any partner; a server that
is fully controlled, or a script injected into the Signing or Approvals page, can misuse a partner's passkey while
that partner is using it; the demo couples are public by design.
