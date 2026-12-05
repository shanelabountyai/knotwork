import { execFileSync, execSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';

// Plan PR #10, step 4: a partner's signing passkey, in a real browser (Chromium with a DevTools virtual authenticator;
// no real device). One story: a partner enrols, the operator's script approves by fingerprint, the device is shown to
// be able to sign (through the localhost-only relay, Shane's answer 3), and a second device is added. Then the two
// refusals: an authenticator with no PRF (answer 2), and a helper. And the demo couple's public logins (Q7).
// The owner connection is the migration URL, as in the other specs; here it also stands in for the operator's
// provisioner (SPIKES.md, N1's fallback: the operator's scripts take the owner's URL).
const OWNER_URL = (process.env.TEST_OWNER_URL || process.env.DIRECT_URL || process.env.DATABASE_URL_SYSTEM || process.env.DATABASE_URL)!;
const db = new pg.Pool({ connectionString: OWNER_URL, max: 1 });
const SLUG = 'signing-e2e';
const ORG = `/o/${SLUG}`;
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
const roleOf = (userId: string) => `kwp_${userId.replaceAll('-', '')}`;

let orgId: string;
let pat: Page | undefined;
const people: Record<'pat' | 'sam' | 'hal', { id: string; email: string }> = {
  pat: { id: randomUUID(), email: 'pat@signing.e2e.test' },
  sam: { id: randomUUID(), email: 'sam@signing.e2e.test' },
  hal: { id: randomUUID(), email: 'hal@signing.e2e.test' },
};

/** A signed-in browser for one synthetic, non-demo person (a session row made here; the passkey is not a sign-in). */
async function signedIn(browser: Browser, userId: string): Promise<{ context: BrowserContext; page: Page }> {
  const token = randomBytes(32).toString('hex');
  await db.query(`INSERT INTO "Session" ("hash", "userId", "authAt", "mfaAt", "createdAt", "lastSeenAt", "expiresAt") VALUES ($1, $2, now(), now(), now(), now(), now() + interval '1 hour')`, [sha(token), userId]);
  const context = await browser.newContext();
  // A __Host- cookie must be Secure, so it is set for the https form of the address; Chromium sends Secure cookies to http://localhost.
  await context.addCookies([{ name: '__Host-session', value: token, url: test.info().project.use.baseURL!.replace(/^http:/, 'https:'), httpOnly: true, secure: true, sameSite: 'Lax' }]);
  return { context, page: await context.newPage() };
}
/** A virtual authenticator on this page; returns its id. */
async function authenticator(page: Page, opts: { hasPrf: boolean; transport?: 'internal' | 'usb' }) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: opts.transport ?? 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: opts.hasPrf },
  });
  return { cdp, authenticatorId };
}
const operator = (args: string[]) => {
  try {
    return { code: 0, out: execFileSync('npx', ['tsx', 'scripts/knotwork/operator/enrol.ts', ...args], { env: { ...process.env, KNOTWORK_PROVISIONER_URL: OWNER_URL }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
};
const credentials = async (userId: string) => (await db.query('SELECT label FROM "PartnerCredential" WHERE "userId" = $1 ORDER BY "createdAt"', [userId])).rows.map((r) => r.label as string);
const roleExists = async (userId: string) => (await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [roleOf(userId)])).rowCount === 1;

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  await db.query('DELETE FROM "RateLimit"');
  // A fresh synthetic workspace: Pat and Sam are the two partners, Hal helps. None is a demo account.
  const old = await db.query('SELECT u.id FROM "User" u WHERE u.email = ANY($1)', [Object.values(people).map((p) => p.email)]);
  for (const { id } of old.rows) await db.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleOf(id)}') THEN DROP ROLE "${roleOf(id)}"; END IF; END $$`);
  await db.query(`DELETE FROM knotwork_private.partner_role WHERE user_id = ANY($1::uuid[])`, [old.rows.map((r) => r.id)]);
  await db.query('DELETE FROM "Org" WHERE slug = $1', [SLUG]);
  await db.query('DELETE FROM "User" WHERE email = ANY($1)', [Object.values(people).map((p) => p.email)]);
  orgId = randomUUID();
  await db.query('INSERT INTO "Org" (id, slug, name, "updatedAt") VALUES ($1, $2, $3, now())', [orgId, SLUG, 'Pat & Sam']);
  for (const [key, p] of Object.entries(people)) {
    await db.query('INSERT INTO "User" (id, email, name, "totpEnrolledAt", "updatedAt") VALUES ($1, $2, $3, now(), now())', [p.id, p.email, key]);
    await db.query('INSERT INTO "Membership" ("orgId", "userId", role, "updatedAt") VALUES ($1, $2, $3, now())', [orgId, p.id, key === 'hal' ? 'member' : 'owner']);
  }
  await db.query(`INSERT INTO "Wedding" (id, "orgId", title, date, "createdById", "updatedAt") VALUES ($1, $2, 'Pat & Sam', current_date + 300, $3, now())`, [randomUUID(), orgId, people.pat.id]);
});
test.afterAll(async () => {
  for (const p of Object.values(people)) await db.query(`DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleOf(p.id)}') THEN DROP ROLE "${roleOf(p.id)}"; END IF; END $$`);
  await db.query('DELETE FROM knotwork_private.partner_role WHERE org_id = $1', [orgId]);
  await db.end();
});

test('a partner enrols with a passkey, the operator approves by fingerprint, the device can sign, and a second device is added', async ({ browser }) => {
  const { page } = await signedIn(browser, people.pat.id);
  const laptop = await authenticator(page, { hasPrf: true });
  await page.goto(`${ORG}/wedding/approvals`);
  await page.getByRole('link', { name: 'Signing: set up this device' }).click();
  await expect(page.getByRole('heading', { name: 'Signing', level: 1 })).toBeVisible();
  await expect(page.getByRole('status', { name: 'Enrolment' })).toHaveText('Not enrolled. This account cannot sign yet.');
  await expect(page.getByRole('note')).toContainText('Nothing asks for it yet');

  await page.getByLabel('A name for this device (optional)').fill('Laptop');
  await page.getByRole('button', { name: 'Create a signing passkey' }).click();
  // One passkey prompt per press: confirm until the page has seen the same key twice (once if the authenticator gave its value at creation).
  const confirm = page.getByRole('button', { name: 'Confirm with the new passkey' });
  await confirm.click();
  if (await page.getByRole('status').filter({ hasText: 'Once more' }).count()) await confirm.click();
  const shown = page.getByTestId('fingerprint');
  await expect(shown).toHaveText(/^([0-9a-f]{4} ){3}[0-9a-f]{4}$/);
  const fingerprint = (await shown.textContent())!;
  await expect(page.getByRole('status', { name: 'Enrolment' })).toHaveText(/Asked to be enrolled\. Waiting for the operator/);
  expect(await credentials(people.pat.id)).toEqual(['Laptop']);
  expect(await roleExists(people.pat.id)).toBe(false); // asking creates no login

  // Before the operator acts, the device unlocks the key but the database does not know the login.
  await page.getByRole('button', { name: 'Check that this device can sign' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'This device can sign' })).toContainText('The operator has not approved your enrolment yet.');

  // The operator's script: a wrong fingerprint is refused and creates nothing; the one Pat read out enrols.
  const wrong = operator(['--email', people.pat.email, '--workspace', SLUG, '--fingerprint', '0000 0000 0000 0000', '--dev-key']);
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain('the fingerprint does not match');
  expect(await roleExists(people.pat.id)).toBe(false);
  const right = operator(['--email', people.pat.email, '--workspace', SLUG, '--fingerprint', fingerprint, '--dev-key']);
  expect(right.out).toContain(`Enrolled: ${roleOf(people.pat.id)} created, for account ${people.pat.id} in workspace ${orgId}`);
  expect(right.out).not.toMatch(/[0-9a-f]{64}/); // it never prints the password
  expect(await roleExists(people.pat.id)).toBe(true);

  await page.reload();
  await expect(page.getByRole('status', { name: 'Enrolment' })).toHaveText('Enrolled. A device with one of your signing passkeys can sign.');
  await page.getByRole('button', { name: 'Check that this device can sign' }).click();
  const ok = page.getByRole('status').filter({ hasText: 'This device can sign' });
  await expect(ok).toContainText(`fingerprint ${fingerprint}`);
  await expect(ok).toContainText('The database accepted this login.');

  // A second authenticator (a security key): the same key, wrapped again in the browser; no operator step.
  await page.getByLabel('A name for the new device (optional)').fill('Security key');
  await page.getByRole('button', { name: 'Add a device' }).click(); // unlocks with the laptop's passkey
  await expect(page.getByRole('status').filter({ hasText: 'Unlocked. Now make the new passkey' })).toBeVisible();
  await laptop.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: laptop.authenticatorId }); // the laptop's own authenticator steps aside, as when a person picks the security key
  await authenticator(page, { hasPrf: true, transport: 'usb' });
  await page.getByRole('button', { name: 'Make the new passkey' }).click();
  await confirm.click();
  if (await page.getByRole('status').filter({ hasText: 'Once more' }).count()) await confirm.click();
  await expect(page.getByRole('status').filter({ hasText: 'Added. That device can sign too.' })).toBeVisible();
  const devices = page.getByRole('region', { name: 'Your signing devices' });
  await expect(devices.getByRole('listitem')).toHaveCount(2);
  await expect(devices).toContainText('Security key');
  expect(await credentials(people.pat.id)).toEqual(['Laptop', 'Security key']);
  // Nothing was written that a guard reads: no request, no signature.
  expect((await db.query('SELECT count(*)::int AS n FROM "ConsentRequest" WHERE "orgId" = $1', [orgId])).rows[0].n).toBe(0);
  expect((await db.query('SELECT count(*)::int AS n FROM knotwork_private.consent_signature WHERE org_id = $1', [orgId])).rows[0].n).toBe(0);
  pat = page; // kept open: its security key is the only copy of Pat's passkey, and the step 5 test signs with it
});

test('an authenticator with no PRF is refused at enrolment: nothing is saved, and the message says what does work (answer 2)', async ({ browser }) => {
  const { page } = await signedIn(browser, people.sam.id);
  await authenticator(page, { hasPrf: false });
  await page.goto(`${ORG}/wedding/signing`);
  await page.getByRole('button', { name: 'Create a signing passkey' }).click();
  await page.getByRole('button', { name: 'Confirm with the new passkey' }).click(); // the passkey is made, but gives no value when asked
  const alert = page.getByRole('alert').filter({ hasText: 'cannot hold a signing key' });
  await expect(alert).toContainText('returned no PRF value');
  await expect(alert).toContainText('a security key works');
  await expect(alert).toContainText('Nothing was saved.');
  await expect(page.getByTestId('fingerprint')).toHaveCount(0);
  expect(await credentials(people.sam.id)).toEqual([]);
  expect((await db.query('SELECT count(*)::int AS n FROM "PartnerEnrolment" WHERE "userId" = $1', [people.sam.id])).rows[0].n).toBe(0);
  await expect(page.getByRole('status', { name: 'Enrolment' })).toHaveText('Not enrolled. This account cannot sign yet.');
  await page.context().close();
});

test('step 5: a designated action is signed with the partner\'s passkey; a partner with no signing device is told so and nothing is done', async ({ browser }) => {
  test.skip(!pat, 'needs the first test\'s enrolled device');
  const page = pat!;
  const count = async (sql: string) => (await db.query(sql, [orgId])).rows[0].n as number;
  const requests = () => count('SELECT count(*)::int AS n FROM "ConsentRequest" WHERE "orgId" = $1');
  const signatures = () => count('SELECT count(*)::int AS n FROM knotwork_private.consent_signature WHERE org_id = $1');
  const { from, to } = (await db.query(`SELECT date::text AS from, (date + 30)::text AS to FROM "Wedding" WHERE "orgId" = $1`, [orgId])).rows[0];

  await page.goto(`${ORG}/wedding/date`);
  await page.getByLabel('New date').fill(to);
  await page.getByRole('button', { name: 'Preview' }).click();
  await page.getByRole('button', { name: 'Propose this move' }).click();
  // The first submit is the prepare: it writes nothing and asks for the passkey.
  await expect(page.getByRole('status').filter({ hasText: 'Nothing is done yet' })).toBeVisible();
  expect(await requests()).toBe(0);
  // The press: passkey → PRF → unwrap → knotwork_sign as Pat's own login (the relay) → the same form again, signed.
  await page.getByRole('button', { name: 'Confirm with your passkey' }).click();
  await expect(page).toHaveURL(new RegExp(`${ORG}/wedding/approvals$`));
  await expect(page.getByRole('region', { name: 'Waiting for your partner' })).toContainText('Move the wedding');
  expect(await requests()).toBe(1);
  const signed = await db.query('SELECT action, user_id, role_name, used_at FROM knotwork_private.consent_signature WHERE org_id = $1', [orgId]);
  expect(signed.rows).toEqual([{ action: 'propose', user_id: people.pat.id, role_name: roleOf(people.pat.id), used_at: expect.any(Date) }]);

  // Sam has no signing device (the PRF-less one was refused): Approve says so, links to set one up, and does nothing.
  const sam = await signedIn(browser, people.sam.id);
  await sam.page.goto(`${ORG}/wedding/approvals`);
  await sam.page.getByRole('article', { name: /^Request: Move the wedding/ }).getByRole('button', { name: 'Approve' }).click();
  const none = sam.page.getByRole('alert').filter({ hasText: 'this account has none' });
  await expect(none.getByRole('link', { name: 'Set one up on the Signing page' })).toHaveAttribute('href', `${ORG}/wedding/signing`);
  await expect(none).toContainText('Nothing was done.');
  expect(await signatures()).toBe(1);
  expect((await db.query(`SELECT status FROM "ConsentRequest" WHERE "orgId" = $1`, [orgId])).rows[0].status).toBe('pending');
  expect((await db.query(`SELECT date::text AS d FROM "Wedding" WHERE "orgId" = $1`, [orgId])).rows[0].d).toBe(from);
  await sam.context.close();
  await page.context().close();
});

test('the page and the relay are not there for a helper', async ({ browser }) => {
  const { page } = await signedIn(browser, people.hal.id);
  expect((await page.goto(`${ORG}/wedding/signing`))!.status()).toBe(404);
  const res = await page.request.post(`${ORG}/wedding/signing/relay`, { data: { op: 'check', password: 'a'.repeat(64) }, headers: { origin: test.info().project.use.baseURL! } });
  expect(res.status()).toBe(404);
  await page.context().close();
});

test('the demo couple sign with public demo logins, no passkey, and cannot enrol (Q7)', async ({ browser }) => {
  // The seed makes the demo logins only with the provisioner's or the owner's URL; where the app's logins are not the
  // owner (CI's shipped leg, DIRECT_URL empty) this test hands it the owner's, as the operator would (D-264).
  const operator = process.env.TEST_OWNER_URL && !process.env.KNOTWORK_PROVISIONER_URL ? { KNOTWORK_PROVISIONER_URL: process.env.TEST_OWNER_URL } : {};
  execSync('npm run seed:couple:test', { env: { ...process.env, ...operator } });
  const page = await (await browser.newContext()).newPage();
  await page.goto('/demo');
  await page.getByRole('button', { name: 'juniper@knotwork.demo.test' }).click();
  await expect(page.getByRole('heading', { name: 'Your orgs' })).toBeVisible();
  await page.goto('/o/juniper-rowan/wedding/signing');
  await expect(page.getByRole('status', { name: 'Enrolment' })).toHaveText('Demo account: a public demo login, no passkey.');
  await expect(page.getByRole('button', { name: 'Create a signing passkey' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Check the demo login' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'This is a demo account' })).toContainText('The database accepted this login.');
  await page.context().close();
});
