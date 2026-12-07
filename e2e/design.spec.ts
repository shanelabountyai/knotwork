import { execSync } from 'node:child_process';
import { expect, test, type Browser, type Page } from '@playwright/test';
import pg from 'pg';

// The design pass (docs/DESIGN_SYSTEM.md, docs/design/HANDOFF.md): the current tab is marked, the skip link reaches the
// page, nothing scrolls sideways at 390 px in either scheme, and the two-key state reads in words on Approvals.
const ORG = '/o/juniper-rowan';
const db = new pg.Pool({ connectionString: process.env.TEST_OWNER_URL || (process.env.DATABASE_URL_SYSTEM ?? process.env.DATABASE_URL), max: 1 });

async function signIn(browser: Browser, email: string, opts: Parameters<Browser['newContext']>[0] = {}): Promise<Page> {
  const page = await (await browser.newContext(opts)).newPage();
  await page.goto('/demo');
  await page.getByRole('button', { name: email }).click();
  await expect(page.getByRole('heading', { name: 'Your orgs' })).toBeVisible();
  return page;
}
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe.configure({ mode: 'serial' });
test.beforeAll(async () => {
  await db.query('DELETE FROM "RateLimit"'); // the server sees every local run as one IP
  execSync('npm run seed:couple:test');
});
test.afterAll(() => db.end());

test('the current tab is marked, and the skip link lands on the page', async ({ browser }) => {
  const juniper = await signIn(browser, 'juniper@knotwork.demo.test');
  await juniper.goto(`${ORG}/wedding/schedule`);
  const wedding = juniper.getByRole('navigation', { name: 'Wedding' });
  await expect(wedding.getByRole('link', { name: 'Schedule' })).toHaveAttribute('aria-current', 'page');
  // Round 2 (D-173): Schedule is a page of the Plan tab; Plan is the current section, Money is not.
  await expect(wedding.getByRole('link', { name: 'Plan', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(wedding.getByRole('link', { name: 'Money', exact: true })).not.toHaveAttribute('aria-current', /./);
  await juniper.keyboard.press('Tab');
  await expect(juniper.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await juniper.keyboard.press('Enter');
  await expect(juniper.locator('#content')).toBeFocused();
});

test('at 390 px nothing scrolls sideways, in light and in dark', async ({ browser }) => {
  for (const colorScheme of ['light', 'dark'] as const) {
    const page = await signIn(browser, 'juniper@knotwork.demo.test', { viewport: { width: 390, height: 844 }, colorScheme });
    for (const path of ['', '/wedding/dashboard', '/wedding/schedule', '/wedding/budget', '/wedding/vendors', '/wedding/guests', '/wedding/guests/chase', '/wedding/guests/seating', '/wedding/approvals', '/wedding/gifts', '/wedding/photos']) {
      await page.goto(`${ORG}${path}`);
      expect(await sideways(page), `${colorScheme} ${path || '/'}`).toBe(0);
    }
  }
});

test('Approvals shows the keys: one turned by the proposer, the second waiting', async ({ browser }) => {
  const juniper = await signIn(browser, 'juniper@knotwork.demo.test');
  await juniper.goto(`${ORG}/wedding/date?to=2027-12-03`);
  await juniper.getByRole('button', { name: 'Propose this move' }).click();
  await expect(juniper).toHaveURL(new RegExp(`${ORG}/wedding/approvals$`)); // the proposal redirects here once it is stored
  await expect(juniper.getByRole('article', { name: /^Your request: Move the wedding/ })).toContainText("Your key is turned; Rowan Ashby's is the second."); // round 2: the keys name the partner (D-176)
  const rowan = await signIn(browser, 'rowan@knotwork.demo.test', { viewport: { width: 390, height: 844 } });
  await rowan.goto(`${ORG}/wedding/approvals`);
  const request = rowan.getByRole('article', { name: /^Request: Move the wedding/ });
  await expect(request).toContainText("Juniper Vale's key is turned; yours is the second");
  await expect(request.getByRole('button', { name: 'Approve' })).toBeVisible();
  expect(await sideways(rowan)).toBe(0);
  await juniper.getByRole('article', { name: /^Your request: Move the wedding/ }).getByRole('button', { name: 'Withdraw' }).click();
  await expect(juniper.getByRole('article', { name: /^Your request: Move the wedding/ })).toHaveCount(0);
});

test('review fixes: the current tab is in view on a phone, the wall pauses, and a dead link says so without data', async ({ browser }) => {
  const phone = await signIn(browser, 'juniper@knotwork.demo.test', { viewport: { width: 390, height: 844 } });
  await phone.goto(`${ORG}/wedding/approvals`);
  const tab = phone.getByRole('navigation', { name: 'Wedding' }).getByRole('link', { name: 'Approvals' });
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(tab).toBeInViewport();

  await phone.goto(`${ORG}/wedding/photos`);
  await phone.getByRole('link', { name: 'Reception' }).first().click();
  await phone.getByRole('navigation', { name: 'Photos' }).getByRole('link', { name: 'Wall' }).click();
  await phone.getByRole('button', { name: 'Pause' }).click();
  await expect(phone.getByRole('button', { name: 'Play' })).toBeVisible();

  const stranger = await (await browser.newContext()).newPage();
  const res = await stranger.goto(`/r/${'x'.repeat(43)}`);
  expect(res!.status()).toBe(404);
  await expect(stranger.getByRole('heading', { level: 1 })).toHaveText('This page isn’t here');
  expect(await stranger.locator('main').innerText()).not.toContain('Juniper');
});

test('round 2: the hero countdown, money on the vendor row, an unowned task flagged, and Decline with its reason', async ({ browser }) => {
  const phone = await signIn(browser, 'juniper@knotwork.demo.test', { viewport: { width: 390, height: 844 } });
  await phone.goto(ORG);
  await expect(phone.locator('.kw-countdown')).toHaveText(/^\d+ days to go$/);
  await expect(phone.getByRole('navigation', { name: 'Wedding' }).getByRole('link', { name: 'Home', exact: true })).toHaveAttribute('aria-current', 'page');

  await phone.goto(`${ORG}/wedding/vendors`);
  const barn = phone.getByRole('row', { name: 'Vendor Cedar Hollow Barn' });
  await expect(barn).toContainText('$2,000.00'); // the deposit, paid
  await expect(barn.getByRole('link', { name: /2027/ })).toHaveAttribute('href', /\/wedding\/vendors\/[^/]+#payments$/); // next due
  expect(await sideways(phone)).toBe(0);

  await phone.goto(`${ORG}/wedding/schedule`);
  await expect(phone.getByRole('table', { name: 'Schedule' })).toContainText('nobody yet');
  await expect(phone.getByRole('table', { name: 'Schedule' })).not.toContainText('impossible');

  const rowan = await signIn(browser, 'rowan@knotwork.demo.test');
  await phone.goto(`${ORG}/wedding/date?to=2027-12-03`);
  await phone.getByRole('button', { name: 'Propose this move' }).click();
  await expect(phone).toHaveURL(new RegExp(`${ORG}/wedding/approvals$`));
  await rowan.goto(`${ORG}/wedding/approvals`);
  const request = rowan.getByRole('article', { name: /^Request: Move the wedding/ });
  await expect(request.getByLabel('Why not? (optional)')).toBeHidden(); // the reason belongs to Decline, behind it
  await request.getByText('Decline…').click();
  await request.getByLabel('Why not? (optional)').fill('Not that weekend');
  await request.getByRole('button', { name: /^Decline/ }).click();
  const result = rowan.getByRole('status', { name: /^You declined: Move the wedding/ });
  await expect(result).toContainText('Nothing changed.');
  await expect(rowan.getByRole('article', { name: /^Request: Move the wedding/ })).toHaveCount(0);
});

// The owner's answers to PRD DUX-1 to DUX-8 (D-200 to D-207).
test('DUX answers: a past wedding is calm, settings sit behind one link, counts on every page, times in the wedding\'s zone, the wall slows down', async ({ browser }) => {
  // DUX-1: Sage & Wren married 40 days ago and are still in planning mode.
  const sage = await signIn(browser, 'sage@knotwork.demo.test');
  await sage.goto('/o/sage-wren');
  const glance = sage.getByRole('list', { name: 'At a glance' });
  await expect(glance).toContainText(/\d+ tasks done, \d+ still open/);
  await expect(glance).not.toContainText(/late|short|can't fit/);
  await expect(sage.getByRole('link', { name: 'Move the date' })).toHaveCount(0);
  await expect(sage.getByRole('region', { name: 'Life-admin mode' })).toBeVisible();
  // ...and not on the schedule either, neither in its body nor as a tab of Plan's row (post-merge review, D-210).
  await sage.goto('/o/sage-wren/wedding/schedule');
  await expect(sage.getByRole('navigation', { name: 'Wedding' }).getByRole('link', { name: 'Schedule' })).toBeVisible();
  await expect(sage.getByRole('link', { name: 'Move the date' })).toHaveCount(0);
  // Opened by its address, the date page says the day has passed and offers no move (D-289).
  await sage.goto('/o/sage-wren/wedding/date?to=2027-01-01');
  await expect(sage.getByRole('main')).toContainText('has passed, so there is no date to move');
  await expect(sage.getByRole('button', { name: /Preview|Propose/ })).toHaveCount(0);
  await sage.goto('/o/sage-wren/wedding/dashboard');
  await expect(sage.getByRole('region', { name: 'Tasks' })).toContainText('still open');
  await expect(sage.getByRole('region', { name: 'Tasks' })).not.toContainText('Overdue');

  // DUX-3: one Settings link; the settings pages have their own row.
  const juniper = await signIn(browser, 'juniper@knotwork.demo.test');
  await juniper.goto(ORG);
  const top = juniper.getByRole('navigation', { name: 'Workspace' });
  for (const gone of ['Audit log', 'Security', 'SSO', 'API keys', 'Export or delete']) await expect(top.getByRole('link', { name: gone, exact: true })).toHaveCount(0);
  await top.getByRole('link', { name: 'Settings' }).click();
  await expect(juniper.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  // The list is inside the page's main landmark, each link described by its line (D-210).
  const settings = juniper.getByRole('main').getByRole('navigation', { name: 'Settings' });
  await expect(settings.getByRole('link', { name: 'Audit log' })).toHaveAccessibleDescription('Every sign-in and change, as the template records it.');
  await settings.getByRole('link', { name: 'Audit log' }).click();
  await expect(juniper.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: 'Audit log' })).toHaveAttribute('aria-current', 'page');

  // DUX-4 and DUX-5: Rowan sees the Approvals badge on a page that has nothing to do with approvals, and the expiry
  // reads in the wedding's time zone, with no "UTC".
  await juniper.goto(`${ORG}/wedding/date?to=2027-12-03`);
  await juniper.getByRole('button', { name: 'Propose this move' }).click();
  await expect(juniper).toHaveURL(new RegExp(`${ORG}/wedding/approvals$`));
  const rowan = await signIn(browser, 'rowan@knotwork.demo.test');
  await rowan.goto(`${ORG}/wedding/budget`);
  await expect(rowan.getByRole('navigation', { name: 'Wedding' }).getByRole('link', { name: /^Approvals \( ?1 ?\)$/ })).toBeVisible();
  await rowan.goto(`${ORG}/wedding/approvals`);
  const request = rowan.getByRole('article', { name: /^Request: Move the wedding/ });
  await expect(request).toContainText(/expires \w{3}, \w{3} \d{1,2}, \d{4}, \d{1,2}:\d{2} [AP]M C[SD]T/); // the zone named (D-289)
  await expect(request).not.toContainText('UTC');
  await juniper.goto(`${ORG}/wedding/approvals`);
  await juniper.getByRole('article', { name: /^Your request: Move the wedding/ }).getByRole('button', { name: /^Withdraw/ }).click();
  await expect(juniper.getByRole('article', { name: /^Your request: Move the wedding/ })).toHaveCount(0);

  // DUX-7: with "reduce motion" on, the wall still rotates, every 20 s.
  const calm = await signIn(browser, 'juniper@knotwork.demo.test', { reducedMotion: 'reduce' });
  await calm.goto(`${ORG}/wedding/photos`);
  await calm.getByRole('link', { name: 'Reception' }).first().click();
  await calm.getByRole('navigation', { name: 'Photos' }).getByRole('link', { name: 'Wall' }).click();
  await expect(calm.getByRole('main', { name: 'Photo wall' })).toHaveAttribute('data-slide-ms', '20000');
});
