// S190 browser regression: real Chromium against the real API + PostgreSQL, synthetic data only.
// Run: npm run test:e2e   (needs TEST_E2E_DATABASE_URL pointing at a throwaway database; it is reset)
// Writes artifacts/e2e/{results.json, *.png}.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { migrate, resetDatabase, seed } from '@rar/db';
import { totpNow } from '../../api/src/lib/totp.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = join(root, 'artifacts/e2e');
mkdirSync(out, { recursive: true });
const adminUrl = process.env.TEST_E2E_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/rar_saas_e2e';
const appPassword = process.env.APP_DB_PASSWORD ?? 'rar_app_dev_only';
const gen = (p: string) => `${p}-${randomBytes(9).toString('base64url')}`;
const PASSWORD = gen('E2e'), INVITE_PW = gen('I'), RESET_PW = gen('R'), WRONG_PW = gen('W');
const PORT = Number(process.env.E2E_PORT ?? 3999);
const BASE = `http://127.0.0.1:${PORT}`;
const roleUrl = (u: string) => { const x = new URL(adminUrl); x.username = u; x.password = appPassword; return x.toString(); };

const results: { name: string; status: 'PASS' | 'FAIL'; ms: number; error?: string }[] = [];
const consoleErrors: string[] = [];
/** Pages to capture when a step fails, so the failure screenshot is part of the evidence. */
const failShots: { page: Page; label: string }[] = [];

async function step(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try { await fn(); results.push({ name, status: 'PASS', ms: Date.now() - t }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, status: 'FAIL', ms: Date.now() - t, error: String(e).slice(0, 500) }); console.log(`FAIL ${name}\n  ${e}`);
    const slug = name.replace(/[^a-z0-9]+/gi, '-').slice(0, 60);
    for (const f of failShots) await f.page.screenshot({ path: join(out, `fail-${slug}-${f.label}.png`), fullPage: true }).catch(() => {});
  }
}
function ok(cond: unknown, msg: string) { if (!cond) throw new Error(msg); }

async function newPage(browser: Browser, opts: Parameters<Browser['newContext']>[0] = {}): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ baseURL: BASE, ...opts });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error' && !/status of (40[0-9]|409|412|422|429)/.test(m.text())) consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(String(e)));
  return { ctx, page };
}
async function signIn(page: Page, email: string, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
async function pick(page: Page, code: string) {
  await page.getByRole('heading', { name: 'Choose a company' }).waitFor();
  await page.locator('.ws-item', { hasText: code }).click();
  await page.getByRole('heading', { name: 'Executive overview' }).waitFor();
}

async function main() {
  await resetDatabase(adminUrl);
  await migrate(adminUrl, appPassword, () => {});
  await seed(adminUrl, PASSWORD);
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();

  const server = spawn(process.execPath, ['--import', 'tsx', join(root, 'apps/api/src/server.ts')], {
    env: {
      ...process.env, NODE_ENV: 'e2e', PORT: String(PORT), DATABASE_URL: roleUrl('rar_app'), WORKER_DATABASE_URL: roleUrl('rar_worker'),
      MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'), STORAGE_DIR: mkdtempSync(join(tmpdir(), 'rar-e2e-')), PUBLIC_BASE_URL: BASE, JOBS_DISABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/api/v1/health`)).ok) break; } catch { /* starting */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  const browser = await chromium.launch();
  try {
    const { ctx: ownerCtx, page: owner } = await newPage(browser, { viewport: { width: 1440, height: 900 } });
    failShots.push({ page: owner, label: 'owner' });

    await step('login, choose company, dashboard', async () => {
      await signIn(owner, 'owner@demo.example');
      await pick(owner, 'DDL');
      ok(await owner.locator('.kpi').count() >= 3, 'KPI cards missing');
      await owner.screenshot({ path: join(out, 'dashboard-desktop.png') });
    });

    await step('wrong password shows an error and no session', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'owner@demo.example', WRONG_PW);
      await page.getByRole('alert').waitFor();
      ok(page.url().endsWith('/login'), 'should stay on login');
      await ctx.close();
    });

    await step('command palette (Ctrl+K) finds and opens a page', async () => {
      await owner.keyboard.press('Control+k');
      await owner.getByRole('combobox', { name: 'Search' }).fill('branch');
      await owner.getByRole('option', { name: /Branches/ }).first().waitFor();
      await owner.keyboard.press('Enter');
      await owner.getByRole('heading', { name: 'Branches' }).waitFor();
      await owner.locator('td.ws-code').first().waitFor();
    });

    await step('company settings save with optimistic locking', async () => {
      await owner.goto('/organization/legal-entities');
      await owner.getByLabel('Trade name').fill('Demo Distribution Trade');
      await owner.getByRole('button', { name: 'Save changes' }).click();
      await owner.getByText('Saved.').waitFor();
      // a concurrent change makes the next save stale
      await admin.query("UPDATE app.companies SET version = version + 1 WHERE code = 'DDL'");
      await owner.getByLabel('Trade name').fill('Lost update');
      await owner.getByRole('button', { name: 'Save changes' }).click();
      await owner.getByText(/Someone else changed these settings/).waitFor();
      const t = (await admin.query("SELECT trade_name FROM app.companies WHERE code = 'DDL'")).rows[0].trade_name;
      ok(t === 'Demo Distribution Trade', `trade name was overwritten: ${t}`);
    });

    await step('module catalog refuses a module with missing dependencies', async () => {
      await owner.goto('/addons/module-catalog');
      const row = owner.getByRole('row', { name: /M04/ });
      await row.getByRole('button', { name: 'Turn on' }).click();
      await owner.getByRole('alert').filter({ hasText: /depends on/ }).waitFor();
    });

    await step('multi-tab: switching company in one tab pauses the other', async () => {
      const tab2 = await ownerCtx.newPage();
      await tab2.goto('/command-center/executive-overview');
      await tab2.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await tab2.getByLabel('Company').selectOption({ label: 'DMF · Demo Manufacturing Ltd' }).catch(async () => {
        const v = await tab2.locator('#company-switch option', { hasText: 'DMF' }).getAttribute('value');
        await tab2.getByLabel('Company').selectOption(v!);
      });
      await owner.getByText(/switched company in another tab/).waitFor();
      await owner.screenshot({ path: join(out, 'multitab-paused.png') });
      // a write from the stale tab is refused by the server, not applied to DMF
      const r = await owner.evaluate(async (ddl) => {
        const csrf = document.cookie.split('; ').find((c) => c.startsWith('rar_csrf='))!.slice(9);
        const res = await fetch('/api/v1/branches', { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrf, 'x-rar-company': ddl }, body: JSON.stringify({ code: 'STALE', name: 'Stale tab' }) });
        return res.status;
      }, (await admin.query("SELECT id FROM app.companies WHERE code = 'DDL'")).rows[0].id);
      ok(r === 409, `stale write status ${r}`);
      await owner.getByRole('button', { name: 'Continue with current company' }).click();
      await owner.waitForFunction(() => (document.querySelector('#company-switch') as HTMLSelectElement | null)?.selectedOptions[0]?.textContent?.startsWith('DMF'), null, { timeout: 5000 });
      ok(await owner.getByText(/switched company in another tab/).count() === 0, 'banner still shown');
      await tab2.close();
    });

    await step('invite a viewer; the new person registers from the link', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'admin@demo.example');
      await pick(page, 'DDL');
      await page.goto('/access/invitations');
      await page.getByLabel('Email').fill('new.viewer@demo.example');
      await page.getByLabel('Role').selectOption({ label: 'Viewer' });
      await page.getByRole('button', { name: 'Send invitation' }).click();
      const link = (await page.locator('code.wrap').textContent())!;
      ok(link.includes('/invite#token='), 'no link');
      await ctx.close();
      const anon = await newPage(browser);
      await anon.page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
      await anon.page.getByLabel('Your name').fill('New Viewer');
      await anon.page.getByLabel(/Password/).fill(INVITE_PW);
      await anon.page.getByRole('button', { name: 'Create account and join' }).click();
      await anon.page.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await anon.ctx.close();
    });

    await step('maker-checker: privileged invite waits for a second admin and runs after approval', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'admin@demo.example');
      await pick(page, 'DDL');
      await page.goto('/access/invitations');
      await page.getByLabel('Email').fill('new.owner@demo.example');
      await page.getByLabel('Role').selectOption({ label: 'Owner (needs approval)' });
      await page.getByRole('button', { name: 'Send invitation' }).click();
      await page.getByText(/only after another admin approves/).waitFor();
      await page.goto('/command-center/approvals-inbox');
      await page.getByText('Waiting for another approver.').waitFor();
      ok(await page.getByRole('button', { name: 'Approve' }).count() === 0, 'maker can see Approve');
      await ctx.close();
      await owner.getByLabel('Company').selectOption(await owner.locator('#company-switch option', { hasText: 'DDL' }).getAttribute('value') as string);
      // the switch posts the new context and then navigates home; wait for both before moving on, or the
      // navigation can land after (or abort) the next page load and leave the inbox of the old company
      await owner.waitForURL('**/command-center/executive-overview');
      await owner.waitForFunction(() => (document.querySelector('#company-switch') as HTMLSelectElement | null)?.selectedOptions[0]?.textContent?.startsWith('DDL'), null, { timeout: 5000 });
      await owner.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await owner.goto('/command-center/approvals-inbox');
      await owner.getByRole('heading', { name: /Invite new.owner@demo.example/ }).waitFor();
      await owner.getByRole('button', { name: 'Approve' }).click();
      for (let i = 0; i < 50; i++) {
        const s = (await admin.query("SELECT state FROM app.approval_requests WHERE summary LIKE 'Invite new.owner%'")).rows[0].state;
        if (s === 'executed') return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error('approval not executed by the worker');
    });

    // ---- S200 business master data -------------------------------------------------------------
    await step('S200: create a customer, find it, set up company credit terms and see its history', async () => {
      await owner.goto('/organization/parties');
      await owner.getByRole('button', { name: 'New party' }).click();
      await owner.getByLabel('Code').fill('C-0900');
      await owner.getByLabel('Name', { exact: true }).fill('Browser Test Traders');
      await owner.getByLabel('Phone').fill('01711000000');
      await owner.getByRole('button', { name: 'Create' }).click();
      await owner.getByRole('heading', { name: 'C-0900 · Browser Test Traders' }).waitFor();
      await owner.getByLabel('Search parties').fill('browser test');
      await owner.getByRole('cell', { name: 'C-0900' }).waitFor();
      await owner.getByRole('button', { name: 'Set up in this company' }).click();
      await owner.getByLabel('Credit limit').fill('150000.50');
      await owner.getByLabel('Payment terms (days)').fill('30');
      await owner.getByLabel('Receivable account').selectOption({ label: '1130 Trade receivables' });
      await owner.getByRole('button', { name: 'Save settings' }).click();
      await owner.getByText('Company settings saved.').waitFor();
      await owner.getByText('150000.5000').waitFor();
      await owner.getByText('History').click();
      await owner.getByText('party.company-settings').waitFor();
      await owner.screenshot({ path: join(out, 's200-parties.png') });
    });

    await step('S200: create a product, add a barcode with check digit validation and find it by scanning', async () => {
      await owner.goto('/catalog/products');
      await owner.getByRole('button', { name: 'New product' }).click();
      await owner.getByLabel('Code (also the default SKU)').fill('P-0900');
      await owner.getByLabel('Name', { exact: true }).fill('Browser Test Mist 50 ml');
      await owner.getByLabel('Base unit').selectOption({ label: 'PCS · Piece' });
      await owner.getByLabel('Category').selectOption({ label: 'FRAG · Fragrances' });
      await owner.getByRole('button', { name: 'Create' }).click();
      await owner.getByRole('heading', { name: 'P-0900 · Browser Test Mist 50 ml' }).waitFor();
      await owner.getByLabel('Barcode for P-0900').fill('5901234123458');
      await owner.getByRole('button', { name: 'Add', exact: true }).click();
      await owner.getByRole('alert').filter({ hasText: /check digit|EAN13/ }).waitFor();
      await owner.getByLabel('Barcode for P-0900').fill('5901234123457');
      await owner.getByRole('button', { name: 'Add', exact: true }).click();
      await owner.getByText('5901234123457 EAN13').waitFor();
      await owner.goto('/catalog/sku-and-barcodes');
      await owner.getByLabel('Barcode or SKU').fill('5901234123457');
      await owner.getByRole('button', { name: 'Look up' }).click();
      await owner.getByText('Matched by barcode').waitFor();
    });

    await step('S200: import preview flags bad rows and nothing is written', async () => {
      await owner.goto('/catalog/import');
      await owner.getByLabel('CSV content').fill('code,name,customer,supplier\nC-0901,Import Good,yes,no\nbad code,Import Bad,maybe,no');
      await owner.getByRole('button', { name: 'Preview' }).click();
      await owner.getByText('1 with errors').waitFor();
      ok(await owner.getByRole('button', { name: 'Apply import' }).isDisabled(), 'apply should be disabled with errors');
      await owner.getByLabel('CSV content').fill('code,name,customer,supplier\nC-0901,Import Good,yes,no');
      await owner.getByRole('button', { name: 'Preview' }).click();
      await owner.getByText('0 with errors').waitFor();
      await owner.getByRole('button', { name: 'Apply import' }).click();
      await owner.getByText('1 records imported.').waitFor();
    });

    // ---- S210 accounting core ---------------------------------------------------------------------
    await step('S210: journal editor shows exact totals, refuses an unbalanced post, then posts with a voucher number', async () => {
      await owner.goto('/accounting/journal-vouchers/new');
      await owner.getByLabel('Narration').fill('Browser test capital injection');
      await owner.getByLabel('Line 1 account').selectOption({ label: '1110 Cash in hand' });
      await owner.getByLabel('Line 1 debit').fill('0.10');
      await owner.getByRole('button', { name: 'Add line' }).click();
      await owner.getByLabel('Line 3 account').selectOption({ label: '1110 Cash in hand' });
      await owner.getByLabel('Line 3 debit').fill('0.20');
      await owner.getByLabel('Line 2 account').selectOption({ label: '3100 Share capital' });
      await owner.getByLabel('Line 2 credit').fill('0.31');
      await owner.getByText(/Out of balance by 0.01/).waitFor();
      await owner.getByRole('button', { name: 'Save and post' }).click();
      await owner.getByTestId('journal-state').filter({ hasText: 'Draft' }).waitFor();
      await owner.getByRole('alert').filter({ hasText: /debit must equal total credit/i }).waitFor();
      await owner.getByRole('button', { name: 'Edit draft' }).click();
      await owner.getByLabel('Line 2 credit').fill('0.30');
      await owner.getByText('Balanced', { exact: true }).waitFor();
      ok((await owner.getByTestId('total-debit').textContent()) === '0.30', 'exact debit total');
      await owner.getByRole('button', { name: 'Save and post' }).click();
      await owner.getByTestId('journal-state').filter({ hasText: 'Posted' }).waitFor();
      await owner.getByRole('heading', { name: /^JV-FY2026-27-\d{6}$/ }).waitFor();
      await owner.screenshot({ path: join(out, 's210-journal-posted.png') });
    });

    await step('S210: posted journal is reversed, and the trial balance stays balanced', async () => {
      await owner.getByLabel('Reason').fill('Browser test reversal');
      await owner.getByRole('button', { name: 'Reverse', exact: true }).click();
      await owner.getByRole('heading', { name: /^RV-FY2026-27-\d{6}$/ }).waitFor();
      await owner.goto('/accounting/trial-balance');
      await owner.getByTestId('tb-status').filter({ hasText: 'Balanced' }).waitFor();
      await owner.goto('/accounting/general-ledger');
      await owner.getByLabel('Account').selectOption({ label: '1110 Cash in hand' });
      await owner.getByTestId('gl-closing').waitFor();
      await owner.screenshot({ path: join(out, 's210-general-ledger.png') });
    });

    await step('S210 maker-checker: a large journal waits for an independent approver, then posts', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'accountant@demo.example');
      await pick(page, 'DDL');
      await page.goto('/accounting/journal-vouchers/new');
      await page.getByLabel('Narration').fill('Browser test bank transfer');
      await page.getByLabel('Line 1 account').selectOption({ label: '1120 Bank - operating account' });
      await page.getByLabel('Line 1 debit').fill('250000');
      await page.getByLabel('Line 2 account').selectOption({ label: '3100 Share capital' });
      await page.getByLabel('Line 2 credit').fill('250000');
      await page.getByRole('button', { name: 'Save and post' }).click();
      await page.getByTestId('journal-state').filter({ hasText: 'Awaiting approval' }).waitFor();
      const url = page.url();
      await page.goto('/command-center/approvals-inbox');
      await page.getByText('Waiting for another approver.').first().waitFor();
      await owner.goto('/command-center/approvals-inbox');
      await owner.getByRole('heading', { name: /Browser test bank transfer/ }).waitFor();
      await owner.locator('li', { hasText: 'Browser test bank transfer' }).getByRole('button', { name: 'Approve' }).click();
      for (let i = 0; i < 50; i++) {
        await page.goto(url);
        if (await page.getByTestId('journal-state').filter({ hasText: 'Posted' }).count()) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      await page.getByTestId('journal-state').filter({ hasText: 'Posted' }).waitFor({ timeout: 2000 });
      await page.getByText(/posted by Demo Owner/).waitFor();
      await ctx.close();
    });

    await step('S210: closing a period blocks posting into it; reopening needs a reason', async () => {
      await owner.goto('/accounting/closing');
      await owner.getByText('All checks pass').waitFor();
      const row = owner.getByRole('row').filter({ hasText: '2026-12-01' });
      await row.getByRole('button', { name: 'Close' }).click();
      await owner.getByText('Period 6 closed.').waitFor();
      await owner.goto('/accounting/journal-vouchers/new');
      await owner.getByLabel('Date').fill('2026-12-10');
      await owner.getByLabel('Narration').fill('Into a closed period');
      await owner.getByLabel('Line 1 account').selectOption({ label: '6200 Rent' });
      await owner.getByLabel('Line 1 debit').fill('100');
      await owner.getByLabel('Line 2 account').selectOption({ label: '1110 Cash in hand' });
      await owner.getByLabel('Line 2 credit').fill('100');
      await owner.getByRole('button', { name: 'Save and post' }).click();
      await owner.getByRole('alert').filter({ hasText: /period for this date is closed/ }).waitFor();
      await owner.goto('/accounting/closing');
      const closed = owner.getByRole('row').filter({ hasText: '2026-12-01' });
      await closed.getByLabel('Reason to reopen period 6').fill('Browser test reopen');
      await closed.getByRole('button', { name: 'Reopen' }).click();
      await owner.getByText('Period 6 reopened.').waitFor();
      await owner.screenshot({ path: join(out, 's210-closing.png') });
    });

    // ---- S220 inventory ---------------------------------------------------------------------------
    const itemLine = async (page: Page, n: number, sku: string, label: string, quantity: string, unitCost?: string) => {
      await page.getByLabel(`Line ${n} item search`).fill(sku);
      await page.getByLabel(`Line ${n} item`, { exact: true }).selectOption({ label });
      await page.getByLabel(`Line ${n} quantity`).fill(quantity);
      if (unitCost !== undefined) await page.getByLabel(`Line ${n} unit cost`).fill(unitCost);
    };
    await step('S220: opening stock shows exact totals, posts an inventory journal and appears in availability and the stock ledger', async () => {
      await owner.goto('/inventory/adjustments/new');
      await owner.getByLabel('Warehouse').selectOption({ label: 'MAIN · Dhaka main warehouse' });
      await owner.getByLabel('Date').fill('2026-07-01');
      await owner.getByLabel('Narration').fill('Browser test opening stock');
      await itemLine(owner, 1, 'P-1001', 'P-1001 · Sample Eau de Parfum 100 ml', '12', '1450.50');
      await owner.getByTestId('adj-in-total').filter({ hasText: '17,406.00' }).waitFor();
      await owner.getByRole('button', { name: 'Save and post' }).click();
      await owner.getByTestId('adj-state').filter({ hasText: 'Posted' }).waitFor();
      await owner.getByTestId('adj-voucher').filter({ hasText: /^IV-FY2026-27-\d{6}$/ }).waitFor();
      await owner.getByTestId('adj-total').filter({ hasText: '17,406.00' }).waitFor();
      await owner.goto('/inventory/availability');
      const row = owner.getByRole('row').filter({ hasText: 'P-1001' }).filter({ hasText: 'MAIN' });
      await row.getByRole('cell', { name: '12 PCS' }).waitFor();
      await row.getByRole('link', { name: 'P-1001' }).click();
      await owner.getByTestId('ledger-closing-qty').filter({ hasText: /^12$/ }).waitFor();
      await owner.screenshot({ path: join(out, 's220-stock-ledger.png') });
    });

    await step('S220: reserved stock cannot be issued; the refused post stays a draft with the reason', async () => {
      await owner.goto('/inventory/reservations');
      await owner.getByLabel('Item search').fill('P-1001');
      await owner.getByLabel('Item', { exact: true }).selectOption({ label: 'P-1001 · Sample Eau de Parfum 100 ml' });
      await owner.getByLabel('Warehouse').selectOption({ label: 'MAIN · Dhaka main warehouse' });
      await owner.getByLabel(/^Quantity/).fill('10');
      await owner.getByLabel('Reserved for (order or reference)').fill('SO-BROWSER-1');
      await owner.getByRole('button', { name: 'Reserve' }).click();
      await owner.getByRole('cell', { name: 'SO-BROWSER-1' }).waitFor();
      await owner.goto('/inventory/adjustments/new');
      await owner.getByLabel('Warehouse').selectOption({ label: 'MAIN · Dhaka main warehouse' });
      await owner.getByLabel('Reason').selectOption({ label: 'Damaged' });
      await owner.getByLabel('Narration').fill('Browser test damage');
      await itemLine(owner, 1, 'P-1001', 'P-1001 · Sample Eau de Parfum 100 ml', '-5');
      await owner.getByRole('button', { name: 'Save and post' }).click();
      await owner.getByTestId('adj-state').filter({ hasText: 'Draft' }).waitFor();
      await owner.getByRole('alert').filter({ hasText: /Not enough stock available.*available 2, requested 5/ }).waitFor();
    });

    await step('S220: a transfer is dispatched at cost, stays in the valuation while in transit, then is received', async () => {
      await owner.goto('/inventory/transfers/new');
      await owner.getByLabel('From warehouse').selectOption({ label: 'MAIN · Dhaka main warehouse' });
      await owner.getByLabel('To warehouse').selectOption({ label: 'CTG · Chattogram depot' });
      await owner.getByLabel('Narration').fill('Browser test replenishment');
      await itemLine(owner, 1, 'P-1001', 'P-1001 · Sample Eau de Parfum 100 ml', '2');
      await owner.getByRole('button', { name: 'Save draft' }).click();
      await owner.getByRole('button', { name: 'Dispatch' }).click();
      await owner.getByTestId('trf-state').filter({ hasText: 'In transit' }).waitFor();
      await owner.getByTestId('trf-total').filter({ hasText: '2,901.00' }).waitFor();
      const url = owner.url();
      await owner.goto('/inventory/valuation');
      await owner.getByTestId('valuation-status').filter({ hasText: 'Ties to the GL' }).waitFor();
      await owner.getByRole('row').filter({ hasText: 'In transit' }).getByRole('cell', { name: '2,901.00' }).waitFor();
      await owner.goto(url);
      await owner.getByRole('button', { name: 'Receive' }).click();
      await owner.getByTestId('trf-state').filter({ hasText: 'Received' }).waitFor();
    });

    await step('S220 maker-checker: a storekeeper adjustment above the threshold waits for the owner, then posts', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'storekeeper@demo.example');
      await pick(page, 'DDL');
      await page.goto('/inventory/adjustments/new');
      await page.getByLabel('Warehouse').selectOption({ label: 'CTG · Chattogram depot' });
      await page.getByLabel('Reason').selectOption({ label: 'Stock found' });
      await page.getByLabel('Narration').fill('Browser test stock found');
      await itemLine(page, 1, 'P-1002', 'P-1002 · Sample Body Spray 150 ml', '300', '200');
      await page.getByRole('button', { name: 'Save and post' }).click();
      await page.getByTestId('adj-state').filter({ hasText: 'Waiting for approval' }).waitFor();
      const url = page.url();
      await owner.goto('/command-center/approvals-inbox');
      await owner.locator('li', { hasText: 'Browser test stock found' }).getByRole('button', { name: 'Approve' }).click();
      for (let i = 0; i < 50; i++) {
        await page.goto(url);
        if (await page.getByTestId('adj-state').filter({ hasText: 'Posted' }).count()) break;
        await new Promise((r) => setTimeout(r, 300));
      }
      await page.getByTestId('adj-state').filter({ hasText: 'Posted' }).waitFor({ timeout: 2000 });
      await page.getByText(/posted by Demo Owner/).waitFor();
      await ctx.close();
      await owner.goto('/inventory/valuation');
      await owner.getByTestId('valuation-status').filter({ hasText: 'Ties to the GL' }).waitFor();
      await owner.getByTestId('valuation-total').filter({ hasText: '77,406.00' }).waitFor();
      await owner.getByTestId('valuation-gl').filter({ hasText: '77,406.00' }).waitFor();
      await owner.screenshot({ path: join(out, 's220-valuation.png') });
    });

    // ---- S300 purchase / S310 sales ---------------------------------------------------------------
    // Receipts, deliveries and documents use today's date: the S220 steps moved stock today, and backdated stock events are refused (S290).
    const chooseText = async (page: Page, label: string, text: string) => {
      const sel = page.getByLabel(label, { exact: true });
      const value = await sel.locator('option', { hasText: text }).first().getAttribute('value');
      await sel.selectOption(value!);
    };
    await step('S300: a purchaser drafts a PO, the owner approves it, goods arrive in part and the bill matches the receipt', async () => {
      const { ctx, page } = await newPage(browser);
      failShots.push({ page, label: 'purchaser' });
      await signIn(page, 'purchaser@demo.example');
      await pick(page, 'DDL');
      await page.goto('/purchase/purchase-orders/new');
      await chooseText(page, 'Supplier', 'V-0001');
      await page.getByLabel('Warehouse').selectOption({ label: 'MAIN · Dhaka main warehouse' });
      await page.getByLabel('Order date').fill('2026-12-01');
      await page.getByLabel('Narration').fill('Browser test purchase order');
      await itemLine(page, 1, 'P-1002', 'P-1002 · Sample Body Spray 150 ml', '20');
      await page.getByLabel('Line 1 unit price').fill('150');
      await page.getByRole('button', { name: 'Save draft' }).click();
      await page.getByTestId('po-state').filter({ hasText: 'Draft' }).waitFor();
      await page.getByTestId('po-total').filter({ hasText: '3,450.00' }).waitFor();
      ok(await page.getByRole('button', { name: 'Approve' }).count() === 0, 'the maker sees an Approve button');
      const url = page.url().replace(BASE, '');
      failShots.pop(); await ctx.close();
      await owner.goto(url);
      await owner.getByRole('button', { name: 'Approve' }).click();
      await owner.getByTestId('po-state').filter({ hasText: 'Approved' }).waitFor();
      await owner.getByLabel('Receive line 1 quantity').fill('12');
      await owner.getByRole('button', { name: 'Post goods receipt' }).click();
      await owner.getByText(/Received as GRN-\d{6}\./).waitFor();
      await owner.getByRole('table', { name: 'Purchase order lines' }).getByRole('row').filter({ hasText: 'P-1002' }).getByRole('cell', { name: '8 PCS', exact: true }).waitFor();   // open 8
      await owner.goto('/purchase/supplier-bills/new');
      await chooseText(owner, 'Supplier', 'V-0001');
      await owner.getByLabel('Supplier invoice number').fill('SUP-E2E-1');
      await owner.getByLabel('Bill line 1 quantity').fill('13');
      await owner.getByRole('button', { name: 'Post bill' }).click();
      await owner.getByRole('alert').filter({ hasText: /received 12/ }).waitFor();
      await owner.getByLabel('Bill line 1 quantity').fill('12');
      await owner.getByRole('button', { name: 'Post bill' }).click();
      await owner.getByTestId('doc-total').filter({ hasText: '2,070.00' }).waitFor();
      await owner.getByTestId('doc-voucher').filter({ hasText: /^PI-/ }).waitFor();
      await owner.screenshot({ path: join(out, 's300-supplier-bill.png') });
    });

    await step('S310: a sales order takes the list price, approval reserves stock, a partial delivery and its invoice post', async () => {
      const { ctx, page } = await newPage(browser);
      failShots.push({ page, label: 'sales' });
      await signIn(page, 'sales@demo.example');
      await pick(page, 'DDL');
      await page.goto('/sales/sales-orders/new');
      await chooseText(page, 'Customer', 'C-0001');
      await page.getByLabel('Warehouse').selectOption({ label: 'CTG · Chattogram depot' });
      await chooseText(page, 'Price list', 'RETAIL');
      await page.getByLabel('Order date').fill('2026-12-04');
      await page.getByLabel('Narration').fill('Browser test sales order');
      await itemLine(page, 1, 'P-1001', 'P-1001 · Sample Eau de Parfum 100 ml', '2');
      await page.getByRole('button', { name: 'Save draft' }).click();
      await page.getByTestId('so-total').filter({ hasText: '5,635.00' }).waitFor();
      const url = page.url().replace(BASE, '');
      failShots.pop(); await ctx.close();
      await owner.goto(url);
      await owner.getByRole('button', { name: 'Approve' }).click();
      await owner.getByTestId('so-state').filter({ hasText: 'Approved' }).waitFor();
      await owner.getByLabel('Deliver line 1 quantity').fill('1');
      await owner.getByRole('button', { name: 'Post delivery' }).click();
      await owner.getByText(/Delivered as DLV-\d{6}\./).waitFor();
      const line = owner.getByRole('table', { name: 'Sales order lines' }).getByRole('row').filter({ hasText: 'P-1001' });
      await line.getByRole('cell', { name: '1 PCS', exact: true }).nth(1).waitFor();   // delivered 1, reserved 1
      await owner.goto('/invoicing/sales-invoices/new');
      await chooseText(owner, 'Customer', 'C-0001');
      await owner.getByLabel('Invoice line 1 quantity').fill('1');
      await owner.getByRole('button', { name: 'Post invoice' }).click();
      await owner.getByTestId('doc-total').filter({ hasText: '2,817.50' }).waitFor();
      await owner.getByTestId('doc-voucher').filter({ hasText: /^SI-/ }).waitFor();
      await owner.screenshot({ path: join(out, 's310-sales-invoice.png') });
    });

    await step('S320: cartons on an order, and a crossed credit limit warns with balance and limit without blocking', async () => {
      await owner.goto('/catalog/products');
      await owner.getByRole('cell', { name: 'P-1002' }).click();
      await owner.getByRole('form', { name: 'Add alternate unit' }).getByLabel('PCS in one').fill('24');
      await owner.getByRole('button', { name: 'Add alternate unit' }).click();
      await owner.getByText('1 CTN = 24 PCS').waitFor();
      const { ctx, page } = await newPage(browser);
      failShots.push({ page, label: 'sales-cartons' });
      await signIn(page, 'sales@demo.example');
      await pick(page, 'DDL');
      await page.goto('/sales/sales-orders/new');
      await chooseText(page, 'Customer', 'C-0001');
      // the invoice of the previous step is the closing balance
      await page.getByTestId('party-balance').filter({ hasText: '2,817.50 Dr' }).waitFor();
      await page.getByTestId('party-status').getByText('500,000.00').waitFor();
      ok(await page.getByText(/Credit limit crossed/).count() === 0, 'warned below the limit');
      await page.getByLabel('Warehouse').selectOption({ label: 'CTG · Chattogram depot' });
      await chooseText(page, 'Price list', 'RETAIL');
      await page.getByLabel('Order date').fill('2026-12-04');
      await page.getByLabel('Narration').fill('Browser test cartons');
      await itemLine(page, 1, 'P-1001', 'P-1001 · Sample Eau de Parfum 100 ml', '20');
      await page.getByLabel('Line 1 unit', { exact: true }).selectOption({ label: 'CTN' });
      await page.getByText('= 240 PCS').waitFor();
      await page.screenshot({ path: join(out, 's320-order-cartons.png'), fullPage: true });
      await page.getByRole('button', { name: 'Save draft' }).click();
      await page.getByTestId('so-total').filter({ hasText: '676,200.00' }).waitFor();   // 240 x 2,450 + 15%
      await page.getByText('20 CTN', { exact: true }).first().waitFor();
      // 2,817.50 invoiced + 2,817.50 still open + 676,200.00 - 500,000.00
      await page.getByRole('alert').filter({ hasText: /crossed by 181,835\.00 BDT with this entry.*only a warning/ }).waitFor();
      await page.screenshot({ path: join(out, 's320-credit-warning.png'), fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);   // the menu slides away
      ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the order page scrolls sideways on a phone');
      await page.screenshot({ path: join(out, 's320-credit-warning-phone.png'), fullPage: true });
      failShots.pop(); await ctx.close();
      // a collection entered as a journal shows the same position and the balance after the entry
      await owner.goto('/accounting/journal-vouchers/new');
      await owner.getByLabel('Line 1 account').selectOption({ label: '1130 Trade receivables' });
      await owner.getByLabel('Line 1 party').selectOption({ label: 'C-0001 Alpha Traders (synthetic)' });
      await owner.getByLabel('Line 1 credit').fill('1000');
      await owner.getByTestId('party-status').getByText('1,817.50 Dr').waitFor();
      await owner.screenshot({ path: join(out, 's320-journal-party.png'), fullPage: true });
    });

    await step('turn on MFA, then sign-in asks for the code', async () => {
      const { ctx, page } = await newPage(browser);
      await signIn(page, 'retail@demo.example');
      await page.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await page.goto('/account');
      await page.getByRole('button', { name: 'Turn on' }).click();
      const secret = (await page.getByLabel('Setup key').textContent())!.replace(/\s/g, '');
      await page.getByLabel('6-digit code').fill(totpNow(secret));
      await page.getByRole('button', { name: 'Confirm and turn on' }).click();
      await page.getByText('Save these recovery codes now.').waitFor();
      await page.screenshot({ path: join(out, 'mfa-recovery-codes.png') });
      await page.getByRole('button', { name: 'I saved them' }).click();
      await page.getByRole('link', { name: /Retail/ }).click().catch(() => {});
      await ctx.close();
      const fresh = await newPage(browser);
      await signIn(fresh.page, 'retail@demo.example');
      await fresh.page.getByRole('heading', { name: 'Two-step verification' }).waitFor();
      await fresh.page.getByLabel('Code').fill('000000');
      await fresh.page.getByRole('button', { name: 'Verify' }).click();
      await fresh.page.getByRole('alert').waitFor();
      await fresh.page.getByLabel('Code').fill(totpNow(secret));
      await fresh.page.getByRole('button', { name: 'Verify' }).click();
      await fresh.page.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await fresh.ctx.close();
    });

    await step('forgot password: reset link works once and old sessions end', async () => {
      const { ctx, page } = await newPage(browser);
      await page.goto('/forgot-password');
      await page.getByLabel('Email').fill('viewer@demo.example');
      await page.getByRole('button', { name: 'Send reset link' }).click();
      await page.getByText(/If that email has an account/).waitFor();
      const link = (await admin.query("SELECT payload->>'link' AS l FROM app.mail_outbox WHERE to_email = 'viewer@demo.example' AND template = 'password_reset' ORDER BY created_at DESC LIMIT 1")).rows[0].l as string;
      await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
      await page.getByLabel('New password', { exact: true }).fill(RESET_PW);
      await page.getByLabel('Repeat new password').fill(RESET_PW);
      await page.getByRole('button', { name: 'Change password' }).click();
      await page.getByText('Password changed.').waitFor();
      ok(!page.url().includes('token='), 'token left in URL');
      await signIn(page, 'viewer@demo.example', RESET_PW);
      await page.getByRole('heading', { name: 'Executive overview' }).waitFor();
      await ctx.close();
    });

    await step('notifications bell and alerts page', async () => {
      await owner.goto('/command-center/executive-overview');
      await owner.getByRole('button', { name: /Notifications/ }).click();
      await owner.getByRole('region', { name: 'Notifications' }).waitFor();
      await owner.getByRole('link', { name: 'See all alerts' }).click();
      await owner.getByRole('heading', { name: 'Alerts' }).waitFor();
    });

    await step('access review verifies the audit chain', async () => {
      await owner.goto('/access/access-review');
      await owner.getByRole('button', { name: 'Verify audit chain' }).click();
      await owner.getByText(/Chain intact/).waitFor();
    });

    for (const scheme of ['light', 'dark'] as const) {
      for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]] as const) {
        await step(`layout ${label} ${scheme}: no horizontal overflow on key screens`, async () => {
          const { ctx, page } = await newPage(browser, { viewport, colorScheme: scheme });
          await signIn(page, 'owner@demo.example');
          await pick(page, 'DDL');
          for (const path of ['/command-center/executive-overview', '/organization/legal-entities', '/access/users', '/command-center/approvals-inbox', '/addons/module-catalog', '/account',
            '/organization/parties', '/catalog/products', '/catalog/price-lists', '/accounting/chart-of-accounts', '/accounting/journal-vouchers', '/accounting/journal-vouchers/new', '/accounting/trial-balance', '/accounting/closing',
            '/inventory/availability', '/inventory/adjustments/new', '/inventory/transfers', '/inventory/valuation',
            '/purchase/purchase-orders', '/purchase/purchase-orders/new', '/purchase/three-way-matching', '/purchase/supplier-bills', '/sales/sales-orders/new', '/invoicing/sales-invoices']) {
            await page.goto(path);
            await page.locator('main h1').first().waitFor();
            await page.waitForLoadState('networkidle');
            await page.screenshot({ path: join(out, `${label}-${scheme}${path.replace(/\//g, '_')}.png`) });
            const overflow = await page.evaluate(() => {
              const over = document.documentElement.scrollWidth - window.innerWidth;
              const wide = [...document.querySelectorAll('body *')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1 && !el.closest('.sidebar'));
              return { over, el: wide.slice(0, 4).map((w) => `${w.tagName}.${w.className}`).join(' ') };
            });
            ok(overflow.over <= 1, `${path} overflows by ${overflow.over}px (${overflow.el})`);
          }
          await ctx.close();
        });
      }
    }

    await step('no unexpected console errors', async () => { ok(consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' | ')); });
  } finally {
    await browser.close();
    server.kill('SIGTERM');
    await admin.end();
  }

  const failed = results.filter((r) => r.status === 'FAIL');
  const summary = { suite: 'S190 + S200/S210 + S220 + S300/S310 browser regression', at: new Date().toISOString(), browser: `chromium ${chromium.name()}`, passed: results.length - failed.length, failed: failed.length, results };
  writeFileSync(join(out, 'results.json'), JSON.stringify(summary, null, 2));
  writeFileSync(join(out, 'server.log'), serverLog);
  console.log(`\n${summary.passed}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

await main();
