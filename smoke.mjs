// Playwright smoke test — 4 live sites, read-only, no login, no secrets.
// Pass per site: HTTP 200, known marker text visible, body not blank,
// zero uncaught pageerrors. Console errors are reported, not fatal
// (third-party/network noise); pageerror is the blank-page signal.
import { chromium } from 'playwright';
import { existsSync, writeFileSync } from 'node:fs';

const SITES = [
  { name: 'dashboard', url: 'https://shady-3abed.github.io/Spare-parts-dashboard/', marker: 'لوحة قطع الغيار' },
  { name: 'inventory', url: 'https://inventory-live-deb.pages.dev/', marker: 'نظام مخزن قطع الغيار' },
  { name: 'shift', url: 'https://shift-report-ahmed.pages.dev/', marker: 'تقرير الوردية' },
  { name: 'tasks', url: 'https://team-tasks-ahmed.pages.dev/', marker: 'مهام الفريق' },
];
const TIMEOUT = 30_000;
const SETTLE_MS = 2_500; // let boot JS run so late pageerrors surface

// Bundled Chromium by default (npx playwright install chromium);
// CHROME_PATH overrides with a system Chrome if set.
const exe = process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)
  ? process.env.CHROME_PATH : null;
// Honor HTTPS_PROXY/HTTP_PROXY (some sandboxes egress only via proxy);
// credentials are passed to Chromium, never logged. Unset on GitHub Actions.
let proxy;
const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy
  || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl) {
  const u = new URL(proxyUrl);
  proxy = { server: `${u.protocol}//${u.host}` };
  if (u.username) proxy.username = decodeURIComponent(u.username);
  if (u.password) proxy.password = decodeURIComponent(u.password);
}
const browser = await chromium.launch({
  ...(exe ? { executablePath: exe } : {}),
  ...(proxy ? { proxy } : {}),
});
const results = [];

for (const site of SITES) {
  const started = Date.now();
  const pageErrors = [], consoleErrors = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  if (process.env.SMOKE_VIA_NODE_FETCH === '1') {
    // Sandbox-only transport: some sandboxes block Chromium's TLS at an
    // egress proxy while Node fetch passes. Page JS still runs for real
    // in Chromium; only the network leg goes through Node. Never set
    // this on GitHub Actions — there the browser connects directly.
    await page.route('**/*', async route => {
      const req = route.request();
      try {
        const r = await fetch(req.url(), {
          signal: AbortSignal.timeout(15_000),
          method: req.method(),
          headers: req.headers(),
          body: ['GET', 'HEAD'].includes(req.method()) ? undefined : req.postDataBuffer(),
          redirect: 'manual',
        });
        const headers = Object.fromEntries(r.headers.entries());
        delete headers['content-encoding'];
        delete headers['content-length'];
        delete headers['transfer-encoding'];
        headers['access-control-allow-origin'] = '*';
        await route.fulfill({ status: r.status, headers,
                              body: Buffer.from(await r.arrayBuffer()) });
      } catch { await route.abort('failed').catch(() => {}); }
    });
  }
  page.on('pageerror', e => pageErrors.push(String(e && e.message || e).slice(0, 300)));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });
  let status = null, title = '', bodyChars = 0, markerFound = false, error = null;
  try {
    const resp = await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    status = resp ? resp.status() : null;
    await page.waitForFunction(
      t => document.body && document.body.innerText.includes(t),
      site.marker, { timeout: TIMEOUT });
    markerFound = true;
    await page.waitForTimeout(SETTLE_MS);
    title = await page.title();
    bodyChars = await page.evaluate(() => document.body.innerText.trim().length);
  } catch (e) {
    error = String(e && e.message || e).split('\n')[0].slice(0, 300);
    try { title = await page.title(); } catch {}
    try { bodyChars = await page.evaluate(() => document.body ? document.body.innerText.trim().length : 0); } catch {}
  }
  const pass = status === 200 && markerFound && bodyChars > 50 && pageErrors.length === 0 && !error;
  results.push({ ...site, pass, status, title, bodyChars, markerFound,
                 pageErrors, consoleErrors: consoleErrors.slice(0, 5),
                 error, ms: Date.now() - started });
  console.log(`${pass ? 'PASS' : 'FAIL'} ${site.name} status=${status} marker=${markerFound} ` +
              `bodyChars=${bodyChars} pageerrors=${pageErrors.length} ${Date.now() - started}ms` +
              (error ? ` error=${error}` : ''));
  for (const e of pageErrors) console.log(`  pageerror: ${e}`);
  await ctx.close();
}
await browser.close();

const failed = results.filter(r => !r.pass);
writeFileSync(new URL('./results.json', import.meta.url),
  JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
