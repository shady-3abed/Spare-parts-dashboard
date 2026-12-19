// Playwright smoke test — 4 live sites, read-only, no login, no secrets.
// Pass per site: HTTP 200, known marker text visible, body not blank,
// zero uncaught pageerrors. Console errors are reported, not fatal
// (third-party/network noise); pageerror is the blank-page signal.
import { chromium } from 'playwright';
import { existsSync, writeFileSync } from 'node:fs';

// marker = JS-rendered text (not static shell HTML), so a blank/boot-dead
// page cannot pass. versionUrl/expectedVersion: assert the live build is
// the expected one where the site publishes version.json; override the
// expected value via env on deploy (EXPECTED_INVENTORY_VERSION etc.).
const SITES = [
  { name: 'dashboard', url: 'https://shady-3abed.github.io/Spare-parts-dashboard/', marker: 'البيانات المعروضة' },
  { name: 'inventory', url: 'https://inventory-live-deb.pages.dev/', marker: 'نظام مخزن قطع الغيار',
    versionUrl: 'https://inventory-live-deb.pages.dev/version.json',
    expectedVersion: process.env.EXPECTED_INVENTORY_VERSION || 'inv-v60' },
  { name: 'shift', url: 'https://shift-report-ahmed.pages.dev/', marker: 'متصل' },
  { name: 'tasks', url: 'https://team-tasks-ahmed.pages.dev/', marker: 'مهام الفريق',
    versionUrl: 'https://team-tasks-ahmed.pages.dev/version.json',
    expectedVersion: process.env.EXPECTED_TASKS_VERSION || 'tasks-v69' },
];
const ATTEMPTS = 2; // retry once before failing a site (transient network)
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

async function checkSite(site) {
  const started = Date.now();
  const pageErrors = [], consoleErrors = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  // listeners FIRST, before any navigation, so boot pageerrors are caught
  page.on('pageerror', e => pageErrors.push(String(e && e.message || e).slice(0, 300)));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });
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
  // version assert (where published): live build must equal expected
  let liveVersion = null, versionOk = true;
  if (site.versionUrl) {
    try {
      const vr = await fetch(site.versionUrl, { signal: AbortSignal.timeout(15_000) });
      liveVersion = (await vr.json()).v ?? null;
    } catch { liveVersion = null; }
    versionOk = liveVersion === site.expectedVersion;
  }
  const pass = status === 200 && markerFound && bodyChars > 50 && pageErrors.length === 0 && !error && versionOk;
  await ctx.close();
  return { ...site, pass, status, title, bodyChars, markerFound, liveVersion, versionOk,
           pageErrors, consoleErrors: consoleErrors.slice(0, 5),
           error, ms: Date.now() - started };
}

for (const site of SITES) {
  let r = await checkSite(site);
  for (let attempt = 2; !r.pass && attempt <= ATTEMPTS; attempt++) {
    console.log(`RETRY ${site.name} (attempt ${attempt}/${ATTEMPTS})`);
    await new Promise(res => setTimeout(res, 5_000));
    r = await checkSite(site);
    r.attempts = attempt;
  }
  r.attempts = r.attempts || 1;
  results.push(r);
  console.log(`${r.pass ? 'PASS' : 'FAIL'} ${site.name} status=${r.status} marker=${r.markerFound} ` +
              `bodyChars=${r.bodyChars} pageerrors=${r.pageErrors.length} attempts=${r.attempts}` +
              (r.liveVersion ? ` version=${r.liveVersion}` : '') + ` ${r.ms}ms` +
              (r.error ? ` error=${r.error}` : ''));
  for (const e of r.pageErrors) console.log(`  pageerror: ${e}`);
  if (!r.versionOk) console.log(`  version mismatch: live=${r.liveVersion} expected=${site.expectedVersion}`);
}
await browser.close();

const failed = results.filter(r => !r.pass);
writeFileSync(new URL('./results.json', import.meta.url),
  JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
