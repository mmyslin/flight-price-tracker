import { chromium } from 'playwright';
import { google } from 'googleapis';
import { mkdirSync } from 'fs';
import { pathToFileURL } from 'url';

const SHEET_ID = process.env.SHEET_ID;
const SHEET_TAB = 'Flights';
// Signature of the "Economy (exclude Basic)" search URL with no extra filters.
// If the cabin-class selection didn't take (e.g. Google changed the UI), the
// tfs= param won't end this way — used to catch bad reads before they're written.
const EXPECTED_URL_SUFFIX = 'wGYAQLIAQE';

// Look like a normal Chrome session: Playwright's default headless UA says
// "HeadlessChrome", which gets Google Flights served in a degraded/throttled
// variant where prices render slowly or never — the main source of the flaky
// "waiting for span[aria-label$=US dollars]" timeouts in CI.
const CONTEXT_OPTS = {
  userAgent:
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  viewport: { width: 1440, height: 900 },
  locale: 'en-US',
  timezoneId: 'America/Los_Angeles',
};

const ATTEMPTS = 3;

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

async function loadFlights(sheets) {
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_TAB}!A1:S`,
  });
  const [header, ...rows] = res.data.values;
  const col = Object.fromEntries(header.map((name, i) => [name, i]));
  const required = ['airline', 'date', 'departTime', 'origin', 'destination', 'status', 'milesPaid', 'currentPrice'];
  const missing = required.filter((name) => col[name] === undefined);
  if (missing.length) {
    throw new Error(`Sheet header row is missing expected column(s): ${missing.join(', ')} (found: ${header.join(', ')})`);
  }
  const today = todayIso();

  return rows
    .map((row, i) => ({
      rowNum: i + 2,
      airline: row[col.airline] || '',
      date: row[col.date] || '',
      departTime: row[col.departTime] || '',
      origin: row[col.origin] || '',
      destination: row[col.destination] || '',
      status: row[col.status] || '',
      milesPaid: Number(row[col.milesPaid] || 0),
      currentPrice: row[col.currentPrice] || '',
    }))
    .filter(
      (f) =>
        f.status === 'active' &&
        f.date >= today &&
        f.milesPaid === 0 &&
        f.origin &&
        f.destination
    );
}

// Waits for any fare to render (returns the top listed fare's aria-label,
// e.g. "94 US dollars" — a readiness check, NOT our flight's price), riding
// out Google's transient "Oops, something went wrong" error panel by doing
// what its own Reload button does. Returns null if no fare ever renders.
async function readTopFare(page) {
  const priceEl = page.locator('span[aria-label$="US dollars"]').first();
  for (let tries = 0; tries < 3; tries++) {
    const label = await priceEl.getAttribute('aria-label', { timeout: 20000 }).catch(() => null);
    if (label != null) return label;
    if (!(await page.getByText(/something went wrong/i).count())) return null;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }
  return null;
}

// Normalizes a departure time to "11:25 AM" form. The Sheet stores 24h
// "HH:MM" (Apps Script's to24h_), but Sheets may hand it back reformatted
// ("11:25:00", "11:25 AM"), so accept any of those. Returns null if unparseable.
function toClockLabel(t) {
  const m = String(t).trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap])?\.?m?\.?$/i);
  if (!m) return null;
  let h = Number(m[1]);
  const ampm = m[3] ? m[3].toUpperCase() + 'M' : h >= 12 ? 'PM' : 'AM';
  if (!m[3]) h = h % 12 || 12;
  return `${h}:${m[2]} ${ampm}`;
}

// Reads the fare for the BOOKED flight: the result row whose aria-label says
// "Leaves <airport> at <departTime>". Results are sorted by Google's "Best"
// ranking, not by price or by our flight, so the first price on the page is
// whichever flight Google ranked first — that's how a $144 fare for a
// different United nonstop got recorded against an 11:25 AM flight that was
// still $174. Returns { price } or { error } describing what was on the page.
async function readBookedFare(page, clockLabel) {
  const read = () =>
    page.locator('[aria-label*="US dollars"][aria-label*="Leaves "]').evaluateAll((els) =>
      els.map((e) => e.getAttribute('aria-label').replace(/\s+/g, ' ')));
  let labels = await read();
  const findMatch = () => labels.find((l) => {
    const m = l.match(/Leaves .*? at (\d{1,2}:\d{2} [AP]M)/);
    return m && m[1] === clockLabel;
  });
  let match = findMatch();
  if (!match) {
    // Long result lists hide later departures behind a "more flights" toggle.
    const more = page.getByRole('button', { name: /more flights/i }).first();
    if (await more.count()) {
      await more.click({ timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(1500);
      labels = await read();
      match = findMatch();
    }
  }
  if (!match) {
    const seen = labels
      .map((l) => (l.match(/Leaves .*? at (\d{1,2}:\d{2} [AP]M)/) || [])[1])
      .filter(Boolean);
    return { error: `no ${clockLabel} departure in results (saw: ${[...new Set(seen)].join(', ') || 'none'})` };
  }
  const price = parseInt((match.match(/([\d,]+) US dollars/) || [])[1]?.replace(/,/g, ''), 10);
  if (!Number.isFinite(price)) return { error: `couldn't parse price from "${match}"` };
  return { price };
}

async function checkPrice(browser, flight) {
  const clockLabel = toClockLabel(flight.departTime);
  if (!clockLabel) {
    // Without the booked departure time we can't tell our flight from the
    // airline's other nonstops that day — skip rather than record a wrong fare.
    console.warn(`  ${flight.origin}->${flight.destination} ${flight.date}: unusable departTime "${flight.departTime}"`);
    return null;
  }

  // "airlines" suffix matters: a bare "alaska" reads as the STATE to
  // Google's query parser, which then fails to parse the whole query and
  // dumps the session on the Flights homepage — no results, no prices.
  const query = `${flight.origin} to ${flight.destination} on ${flight.date} one way nonstop ${flight.airline.toLowerCase()} airlines`;
  const url = `https://www.google.com/travel/flights?q=${encodeURIComponent(query)}`;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, 2000 * attempt));
    // Fresh context per attempt: clean cookies and a clean bot-score, so a
    // degraded first serve doesn't poison the retry.
    const context = await browser.newContext(CONTEXT_OPTS);
    const page = await context.newPage();
    await page.addInitScript(() =>
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      const consentBtn = page.getByRole('button', { name: /reject all|i agree/i }).first();
      if (await consentBtn.count()) {
        await consentBtn.click().catch(() => {});
      }

      // Baseline (default "include Basic") price. Required: if no price has
      // rendered by now the page is a degraded serve — fail fast into a
      // retry with a fresh context instead of limping on to a later timeout.
      const baseline = await readTopFare(page);
      if (baseline == null) throw new Error('no price rendered on results page');

      const cabinDropdown = page.locator('[role="combobox"]').filter({ hasText: 'Economy' });
      await cabinDropdown.first().click({ timeout: 15000 });

      // Wait for the menu itself (any VISIBLE option — the page also holds
      // hidden role=option nodes in closed autocomplete listboxes), THEN
      // look for the target option. Waiting only on the filtered locator
      // can't distinguish "menu never opened" (transient, worth retrying)
      // from "menu open but no such option" (permanent for some airlines).
      await page.locator('[role="option"]:visible').first().waitFor({ timeout: 10000 });
      const excludeBasicOption = page
        .locator('[role="option"]:visible')
        .filter({ hasText: /exclude basic/i });

      if ((await excludeBasicOption.count()) === 0) {
        // No exclude-Basic tier offered for this airline: fall back to the
        // default lowest-economy fare rather than failing the run.
        console.warn(`  NOTE ${flight.origin}->${flight.destination} ${flight.date}: no "exclude Basic" option offered — using lowest economy fare`);
        await page.keyboard.press('Escape').catch(() => {});
        const { price, error } = await readBookedFare(page, clockLabel);
        if (error) throw new Error(error);
        return price;
      }

      await excludeBasicOption.first().click({ timeout: 15000 });

      await page.waitForURL((u) => u.pathname.includes('/search'), { timeout: 15000 });

      const tfs = new URL(page.url()).searchParams.get('tfs') || '';
      if (!tfs.endsWith(EXPECTED_URL_SUFFIX)) {
        throw new Error(`unexpected tfs param after cabin selection: ${page.url()}`);
      }

      // The URL now encodes exclude-Basic (tfs check above), but the DOM
      // still shows the stale include-Basic list: the in-place refetch is
      // slow and sometimes dies outright with Google's "Oops, something
      // went wrong" panel. Reading the live DOM here is what wrote Basic
      // fares (e.g. $59 instead of the real $94) into the Sheet. A hard
      // reload of the filtered URL gives a clean server render that can
      // only ever contain exclude-Basic fares.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

      if ((await readTopFare(page)) == null) throw new Error('no price rendered after cabin filter');
      const { price, error } = await readBookedFare(page, clockLabel);
      if (error) throw new Error(error);
      return price;
    } catch (err) {
      console.warn(`  attempt ${attempt} failed for ${flight.origin}->${flight.destination} ${flight.date}: ${err.message.split('\n')[0]}`);
      try {
        mkdirSync('debug', { recursive: true });
        await page.screenshot({
          path: `debug/${flight.origin}-${flight.destination}-${flight.date}-attempt${attempt}.png`,
        });
      } catch { /* screenshots are best-effort */ }
      if (attempt === ATTEMPTS) return null;
    } finally {
      await context.close();
    }
  }
  return null;
}

async function main() {
  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_KEY),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const sheets = google.sheets({ version: 'v4', auth });

  const flights = await loadFlights(sheets);
  console.log(`Checking ${flights.length} upcoming cash-fare flight(s)...`);

  const browser = await chromium.launch();
  const updates = [];
  let failures = 0;

  for (const flight of flights) {
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
    const price = await checkPrice(browser, flight);
    if (price == null) {
      console.warn(`  SKIP ${flight.origin}->${flight.destination} ${flight.date}: could not read a price`);
      failures++;
      continue;
    }
    console.log(`  ${flight.origin}->${flight.destination} ${flight.date}: $${price} (was ${flight.currentPrice || 'blank'})`);
    updates.push({ rowNum: flight.rowNum, oldPrice: flight.currentPrice, newPrice: price });
  }

  await browser.close();

  if (updates.length) {
    const data = [];
    for (const u of updates) {
      if (u.oldPrice !== '') {
        data.push({ range: `${SHEET_TAB}!R${u.rowNum}`, values: [[u.oldPrice]] });
      }
      data.push({ range: `${SHEET_TAB}!P${u.rowNum}`, values: [[u.newPrice]] });
      data.push({ range: `${SHEET_TAB}!U${u.rowNum}`, values: [[todayIso()]] });
    }
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: SHEET_ID,
      requestBody: { valueInputOption: 'RAW', data },
    });
    console.log(`Updated ${updates.length} row(s) in the Sheet.`);
  }

  if (failures) {
    console.error(`${failures} flight(s) could not be checked — see warnings above.`);
    process.exitCode = 1;
  }
}

export { checkPrice };

// Only auto-run when executed directly, so a test harness can import
// checkPrice without kicking off a full Sheet-backed run.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
