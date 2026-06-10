// Clarity Session Insights — Apify Actor
//
// Loads a previously captured Microsoft login session (storageState) from the
// named key-value store "clarity-auth", opens the Clarity Recordings list for
// the given project, clicks "Generate session insights" on each new recording
// and pushes { sessionId, insight, meta, recordingUrl } items to the dataset.
//
// State:
//   KV store "clarity-auth"  / key "storageState"            -> Playwright storage state (written by scripts/capture-login.mjs, refreshed here)
//   KV store "clarity-state" / key "processed-<projectId>"   -> session IDs already sent (dedup)
//
// Failure contract (read by the n8n workflow via the run's statusMessage):
//   AUTH_MISSING  -> no storageState captured yet
//   AUTH_EXPIRED  -> Clarity redirected to the login page; re-run capture-login
//   UI_CHANGED    -> expected elements not found; selectors below need updating

import { Actor, log } from 'apify';
import { chromium } from 'playwright';

// ---------------------------------------------------------------------------
// Selectors live here and ONLY here. Clarity ships UI changes without notice;
// when the actor fails with UI_CHANGED, open the dashboard in DevTools and fix
// the entries below. Each entry is a list of candidates tried in order, so a
// rename on Clarity's side can often be patched by appending one selector.
// ---------------------------------------------------------------------------
const SELECTORS = {
  // A row in the recordings list (left panel of the Recordings tab).
  recordingRow: [
    '[data-testid="session-list-item"]',
    '[class*="sessionListItem"]',
    'div[role="listbox"] > div[role="option"]',
    '[class*="recording-list"] [class*="item"]',
  ],
  // The "Generate session insights" toggle inside a row (sparkle icon, zero2).
  insightsButton: [
    'button[aria-label*="insight" i]',
    'button[title*="insight" i]',
    '[role="button"][aria-label*="insight" i]',
    'button[data-testid*="insight" i]',
  ],
  // Container the Copilot text is rendered into after the click.
  insightsText: [
    '[data-testid*="insight" i] p',
    '[class*="insight" i] p',
    '[class*="copilot" i] p',
  ],
  // Anything that proves we are logged in and the list rendered.
  listReady: [
    '[data-testid="session-list-item"]',
    '[class*="sessionListItem"]',
    'div[role="listbox"]',
  ],
};

const AUTH_STORE = 'clarity-auth';
const AUTH_KEY = 'storageState';
const STATE_STORE = 'clarity-state';
const PROCESSED_KEEP = 2000; // session IDs remembered for dedup
const INSIGHT_TIMEOUT_MS = 90_000; // Copilot generation can take a while
const MIN_INSIGHT_CHARS = 60; // anything shorter is a spinner/placeholder

// Metadata labels as rendered in the row text, PT-BR and EN.
const META_PATTERNS = {
  entryUrl: /(?:Entrada|Entry)\s*:?\s*(\S+)/i,
  exitUrl: /(?:Sa[ií]da|Exit)\s*:?\s*(\S+)/i,
  referrer: /(?:Referenciador|Referrer)\s*:?\s*(\S+)/i,
  clicks: /(?:Cliques|Clicks)\s*:?\s*(\d+)/i,
  pages: /(?:P[áa]ginas|Pages)\s*:?\s*(\d+)/i,
};
const DURATION_PATTERN = /(?:Dura[çc][ãa]o|Duration)\s*:?\s*(?:(\d+):)?(\d{1,2}):(\d{2})/i;

function firstMatch(text, pattern) {
  const m = text.match(pattern);
  return m ? m[1] : null;
}

function parseDurationSec(text) {
  const m = text.match(DURATION_PATTERN);
  if (!m) return null;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  return h * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10);
}

// Stable fallback ID when no session link is exposed in the row.
function hashId(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return 'h' + (h >>> 0).toString(36);
}

async function locateFirst(scope, candidates) {
  for (const sel of candidates) {
    const loc = scope.locator(sel).first();
    if ((await loc.count()) > 0) return { loc, sel };
  }
  return null;
}

await Actor.main(async () => {
  const input = (await Actor.getInput()) ?? {};
  const {
    projectId,
    maxSessions = 15,
    minDurationSec = 5,
    lookbackDays = 1,
    debugScreenshots = false,
  } = input;
  if (!projectId) throw new Error('Missing required input "projectId".');

  const authStore = await Actor.openKeyValueStore(AUTH_STORE);
  const stateStore = await Actor.openKeyValueStore(STATE_STORE);

  const storageState = await authStore.getValue(AUTH_KEY);
  if (!storageState) {
    await Actor.setStatusMessage('AUTH_MISSING: no storageState in KV store "clarity-auth". Run scripts/capture-login.mjs first.');
    throw new Error('AUTH_MISSING');
  }

  const processedKey = `processed-${projectId}`;
  const processed = new Set((await stateStore.getValue(processedKey)) ?? []);
  log.info(`Dedup state loaded: ${processed.size} session IDs already processed.`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled', '--lang=pt-BR'],
  });
  const context = await browser.newContext({
    storageState,
    locale: 'pt-BR',
    viewport: { width: 1600, height: 900 },
  });
  const page = await context.newPage();

  const snap = async (name) => {
    if (!debugScreenshots) return;
    try {
      const buf = await page.screenshot({ fullPage: false });
      await Actor.setValue(`DEBUG_${name}`, buf, { contentType: 'image/png' });
    } catch { /* screenshots are best-effort */ }
  };

  const failWith = async (code, detail) => {
    try {
      const buf = await page.screenshot({ fullPage: false });
      await Actor.setValue('ERROR_SCREENSHOT', buf, { contentType: 'image/png' });
    } catch { /* page may already be gone */ }
    await Actor.setStatusMessage(`${code}: ${detail}`);
    throw new Error(`${code}: ${detail}`);
  };

  try {
    // --- Open the recordings list -----------------------------------------
    const dateFilter = encodeURIComponent(`Last ${lookbackDays} days`);
    const listUrl = `https://clarity.microsoft.com/projects/view/${projectId}/impressions?date=${dateFilter}`;
    log.info(`Opening recordings list: ${listUrl}`);
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => {});
    await snap('01_list_loaded');

    if (/login\.live\.com|login\.microsoftonline\.com|\/signin/i.test(page.url())) {
      await failWith('AUTH_EXPIRED', 'Clarity redirected to the login page. Re-run scripts/capture-login.mjs to refresh the session.');
    }

    const listReady = await locateFirst(page, SELECTORS.listReady);
    if (!listReady) {
      await failWith('UI_CHANGED', 'Recordings list did not render with any known selector (SELECTORS.listReady).');
    }
    log.info(`Recordings list rendered (matched "${listReady.sel}").`);

    // --- Collect candidate rows --------------------------------------------
    let rows = [];
    for (const sel of SELECTORS.recordingRow) {
      const found = await page.locator(sel).all();
      if (found.length) { rows = found; log.info(`Found ${found.length} rows via "${sel}".`); break; }
    }
    if (!rows.length) {
      await failWith('UI_CHANGED', 'No recording rows matched SELECTORS.recordingRow.');
    }

    // Read metadata for every row first, then decide which ones to process.
    const candidates = [];
    for (const [index, row] of rows.entries()) {
      const text = (await row.innerText().catch(() => '')) ?? '';
      if (!text.trim()) continue;

      const durationSec = parseDurationSec(text);
      const meta = {
        entryUrl: firstMatch(text, META_PATTERNS.entryUrl),
        exitUrl: firstMatch(text, META_PATTERNS.exitUrl),
        referrer: firstMatch(text, META_PATTERNS.referrer),
        clicks: firstMatch(text, META_PATTERNS.clicks),
        pages: firstMatch(text, META_PATTERNS.pages),
        durationSec,
      };

      // Session ID: prefer a link to the player, fall back to a content hash.
      let sessionId = null;
      let recordingUrl = null;
      const link = row.locator('a[href*="/impressions/"]').first();
      if ((await link.count()) > 0) {
        const href = await link.getAttribute('href');
        if (href) {
          recordingUrl = new URL(href, 'https://clarity.microsoft.com').toString();
          sessionId = href.split('/impressions/')[1]?.split(/[/?#]/)[0] ?? null;
        }
      }
      if (!sessionId) sessionId = hashId(`${projectId}|${text.slice(0, 200)}`);
      if (!recordingUrl) recordingUrl = listUrl;

      candidates.push({ index, row, sessionId, recordingUrl, meta, rawText: text });
    }

    const fresh = candidates
      .filter((c) => !processed.has(c.sessionId))
      .filter((c) => c.meta.durationSec === null || c.meta.durationSec >= minDurationSec)
      .sort((a, b) => (b.meta.durationSec ?? 0) - (a.meta.durationSec ?? 0))
      .slice(0, maxSessions);

    log.info(`${candidates.length} rows on screen, ${fresh.length} new sessions to process (cap ${maxSessions}).`);

    // --- Generate + scrape insights, one row at a time ---------------------
    let pushed = 0;
    for (const c of fresh) {
      try {
        await c.row.scrollIntoViewIfNeeded();

        const btn = await locateFirst(c.row, SELECTORS.insightsButton);
        if (!btn) {
          log.warning(`Row ${c.index}: insights button not found, skipping (session too short or UI changed).`);
          continue;
        }
        const before = c.rawText;
        await btn.loc.click();

        // Poll until the Copilot text shows up (new paragraph of real length).
        let insight = null;
        const deadline = Date.now() + INSIGHT_TIMEOUT_MS;
        while (Date.now() < deadline && !insight) {
          await page.waitForTimeout(2000);
          for (const sel of SELECTORS.insightsText) {
            const nodes = await c.row.locator(sel).all();
            for (const n of nodes) {
              const t = ((await n.innerText().catch(() => '')) ?? '').trim();
              if (t.length >= MIN_INSIGHT_CHARS && !before.includes(t)) { insight = t; break; }
            }
            if (insight) break;
          }
          // Fallback: the row text grew by a full sentence even if no selector matched.
          if (!insight) {
            const now = ((await c.row.innerText().catch(() => '')) ?? '').trim();
            const grew = now.replace(before, '').trim();
            if (grew.length >= MIN_INSIGHT_CHARS) insight = grew;
          }
        }

        if (!insight) {
          log.warning(`Row ${c.index}: no insight text appeared within ${INSIGHT_TIMEOUT_MS / 1000}s, skipping.`);
          await snap(`row${c.index}_no_insight`);
          continue;
        }

        await Actor.pushData({
          sessionId: c.sessionId,
          insight,
          recordingUrl: c.recordingUrl,
          meta: {
            entryUrl: c.meta.entryUrl,
            exitUrl: c.meta.exitUrl,
            referrer: c.meta.referrer,
            durationSec: c.meta.durationSec,
            clicks: c.meta.clicks ? Number(c.meta.clicks) : null,
            pages: c.meta.pages ? Number(c.meta.pages) : null,
          },
          projectId,
          scrapedAt: new Date().toISOString(),
        });
        processed.add(c.sessionId);
        pushed++;
        log.info(`Row ${c.index}: insight captured (${insight.length} chars).`);

        // Toggle the insight panel off to keep the DOM small for the next rows.
        await btn.loc.click().catch(() => {});
      } catch (err) {
        log.warning(`Row ${c.index}: failed (${err.message}), skipping.`);
      }
    }

    // --- Persist state ------------------------------------------------------
    const processedList = [...processed].slice(-PROCESSED_KEEP);
    await stateStore.setValue(processedKey, processedList);

    const refreshed = await context.storageState();
    await authStore.setValue(AUTH_KEY, refreshed);

    await Actor.setStatusMessage(`OK: ${pushed} insight(s) captured out of ${fresh.length} new session(s).`);
    log.info(`Done. ${pushed} insight(s) pushed to the dataset.`);
  } finally {
    await browser.close();
  }
});
