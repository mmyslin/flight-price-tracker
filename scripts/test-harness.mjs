// Live smoke test for checkPrice — run `node test-harness.mjs` before
// pushing scraper changes. Hits real Google Flights (no Sheet access).
//
// checkPrice prices the BOOKED flight (matched by departure time), so each
// case needs a real scheduled departure. Fixed dates mean these go stale:
// once a date passes or a schedule changes, the failure message lists the
// departure times Google showed — pick one of those and bump the date.
import { chromium } from 'playwright';
import { checkPrice } from './check-prices.mjs';

const flights = [
  // "alaska" doubles as a state name — this case regressed once already
  // (query parser served the homepage instead of results).
  { airline: 'Alaska', date: '2027-02-10', origin: 'SFO', destination: 'SAN', departTime: '11:47' },
  // Regression: Google ranks this 11:25 flight among cheaper United
  // nonstops (6:15 / 7:25 AM, $114 on 2026-12-06). Reading the first price
  // on the page recorded another flight's fare and sent a false price-drop
  // alert. united.com showed $174 for the 11:25 on 2026-12-06; this must
  // read the 11:25's own fare, not the day's cheapest.
  { airline: 'United', date: '2027-01-01', origin: 'SAN', destination: 'SFO', departTime: '11:25' },
];

const browser = await chromium.launch();
let failed = 0;
for (const f of flights) {
  const t0 = Date.now();
  const price = await checkPrice(browser, f);
  if (price === null) failed++;
  console.log(`RESULT ${f.airline} ${f.origin}->${f.destination} ${f.date} ${f.departTime}: ${price === null ? 'FAILED' : '$' + price} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}
await browser.close();
process.exitCode = failed ? 1 : 0;
