// Playwright smoke test — 4 live sites, read-only, no login, no secrets.
//
// Pass per site: HTTP 200, JS-rendered ready elements present AND
// visible (non-zero bounding box, not display:none/visibility:hidden/
// opacity:0 — for the element and its required children), body not
// blank, zero uncaught pageerrors, zero same-origin responses >= 400
// (favicon excepted), and — where the site publishes version.json —
// that file returns HTTP 200 with a well-formed version string.
//
// Ready elements are containers that are EMPTY in the static HTML shell
// and only gain children when the app's JS actually boots and renders
// (verified against the live shells 2026-12-19). Static shell text is
// deliberately NOT used: a dead module (404 / HTML-instead-of-JS) fires
// no pageerror and still shows the shell, which is exactly how a blank
// app once passed as healthy. The same-origin >=400 check catches the
// module 404 directly as well.
//
// Version assert: version.json must return 200 and match the site's
// version pattern. An exact-match assert runs ONLY when the matching
// EXPECTED_*_VERSION env var is set (e.g. right after a deploy) — a
// hardcoded expected version would false-fail every scheduled run after
// the next release. Console errors are reported, not fatal
// (third-party/network noise); pageerror is the blank-page signal.
import { chromium } from 'playwright';
import { existsSync, writeFileSync } from 'node:fs';

const SITES = [
  { name: 'dashboard', url: 'https://shady-3abed.github.io/Spare-parts-dashboard/',
    timeoutMs: 60_000, // ~4.3 MB single file; slow runners need the room
    ready: [{ selector: '#dashCards', minChildren: 3 }] },
  { name: 'inventory', url: 'https://inventory-live-deb.pages.dev/',
    ready: [{ selector: '#tabs', minChildren: 1 },
            { selector: '#view', minChildren: 1 }],
    versionUrl: 'https://inventory-live-deb.pages.dev/version.json',
    versionPattern: /^inv-v\d+$/,
    expectedVersion: process.env.EXPECTED_INVENTORY_VERSION || null },
  // shift/tasks sit behind a login gate: the app containers render
  // hidden pre-login, so the ready element is the member-name <select>
  // on the visible login card — static shell has 1 (shift) / 0 (tasks)
  // options; JS populates the roster (9 live). <option> children have
  // no bounding box (native dropdown), hence visibleChildren:false;
  // the <select> itself must be visible.
  { name: 'shift', url: 'https://shift-report-ahmed.pages.dev/',
    ready: [{ selector: '#sr-mname', minChildren: 3, visibleChildren: false }] },
  { name: 'tasks', url: 'https://team-tasks-ahmed.pages.dev/',
    ready: [{ selector: '#mname', minChildren: 3, visibleChildren: false }],
    versionUrl: 'https://team-tasks-ahmed.pages.dev/version.json',
    versionPattern: /^tasks-v\d+$/,
    expectedVersion: process.env.EXPECTED_TASKS_VERSION || null },
];
const ATTEMPTS = 2; // retry once before failing a site (transient network)
const DEFAULT_TIMEOUT = 30_000;
const SETTLE_MS = 2_500; // let boot JS run so late pageerrors surface

// Bundled Chromium by default (npx playwright install chromium);
// CHROME_PATH overrides with a system Chrome if set.
const exe = process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)
  ? process.env.CHROME_PATH : null;

let browser;
const results = [];

async function checkSite(site) {
  const started = Date.now();
  const timeoutMs = site.timeoutMs || DEFAULT_TIMEOUT;
  const origin = new URL(site.url).origin;
  const pageErrors = [], consoleErrors = [], badResponses = [];
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await ctx.newPage();
    // listeners FIRST, before any navigation, so boot failures are caught
    page.on('pageerror', e => pageErrors.push(String(e && e.message || e).slice(0, 300)));
    page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)); });
    page.on('response', resp => {
      try {
        const u = new URL(resp.url());
        if (u.origin === origin && resp.status() >= 400
            && !u.pathname.endsWith('/favicon.ico')) {
          badResponses.push(`${resp.status()} ${u.pathname}`.slice(0, 300));
        }
      } catch {}
    });
    let status = null, title = '', bodyChars = 0, readyFound = false, error = null;
    try {
      const resp = await page.goto(site.url,
        { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      status = resp ? resp.status() : null;
      const remaining = Math.max(1_000, timeoutMs - (Date.now() - started));
      await page.waitForFunction(conds => {
        const visible = el => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden'
            && s.visibility !== 'collapse' && Number(s.opacity) > 0;
        };
        return conds.every(c => {
          const el = document.querySelector(c.selector);
          if (!visible(el)) return false;
          if (c.minChildren != null) {
            const kids = c.visibleChildren === false
              ? el.children.length
              : [...el.children].filter(visible).length;
            if (kids < c.minChildren) return false;
          }
          if (c.hasValue && !el.value) return false;
          return true;
        });
      }, site.ready, { timeout: remaining });
      readyFound = true;
      await page.waitForTimeout(SETTLE_MS);
      title = await page.title();
      bodyChars = await page.evaluate(() => document.body.innerText.trim().length);
    } catch (e) {
      error = String(e && e.message || e).split('\n')[0].slice(0, 300);
      try { title = await page.title(); } catch {}
      try { bodyChars = await page.evaluate(
        () => document.body ? document.body.innerText.trim().length : 0); } catch {}
    }
    // version check (where published): HTTP 200 + well-formed version
    // always; exact match only when an expected version was supplied.
    let liveVersion = null, versionStatus = null, versionOk = true;
    if (site.versionUrl) {
      try {
        const vr = await fetch(site.versionUrl,
          { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
        versionStatus = vr.status;
        if (vr.status === 200) liveVersion = (await vr.json()).v ?? null;
      } catch { versionStatus = null; liveVersion = null; }
      versionOk = versionStatus === 200
        && typeof liveVersion === 'string'
        && site.versionPattern.test(liveVersion)
        && (site.expectedVersion == null || liveVersion === site.expectedVersion);
    }
    const pass = status === 200 && readyFound && bodyChars > 50
      && pageErrors.length === 0 && badResponses.length === 0
      && !error && versionOk;
    const { versionPattern, ...siteInfo } = site;
    return { ...siteInfo, pass, status, title, bodyChars,
             markerFound: readyFound, readyFound,
             liveVersion, versionStatus, versionOk,
             pageErrors, badResponses,
             consoleErrors: consoleErrors.slice(0, 5),
             error, ms: Date.now() - started };
  } finally {
    await ctx.close().catch(() => {});
  }
}

try {
  browser = await chromium.launch(exe ? { executablePath: exe } : {});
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
    console.log(`${r.pass ? 'PASS' : 'FAIL'} ${site.name} status=${r.status} ready=${r.readyFound} ` +
                `bodyChars=${r.bodyChars} pageerrors=${r.pageErrors.length} ` +
                `badResponses=${r.badResponses.length} attempts=${r.attempts}` +
                (r.liveVersion ? ` version=${r.liveVersion}` : '') + ` ${r.ms}ms` +
                (r.error ? ` error=${r.error}` : ''));
    for (const e of r.pageErrors) console.log(`  pageerror: ${e}`);
    for (const b of r.badResponses) console.log(`  bad response: ${b}`);
    if (!r.versionOk) console.log(
      `  version check failed: status=${r.versionStatus} live=${r.liveVersion}` +
      (site.expectedVersion ? ` expected=${site.expectedVersion}` : ' (pattern/200 only)'));
  }
} finally {
  if (browser) await browser.close().catch(() => {});
}

const failed = results.filter(r => !r.pass);
writeFileSync(new URL('./results.json', import.meta.url),
  JSON.stringify({ ranAt: new Date().toISOString(), results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
