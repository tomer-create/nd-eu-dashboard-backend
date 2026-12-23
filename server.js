require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const { fetchProductImages, fetchSalesTimeseries, fetchRefundSplitByProduct, fetchCountrySessions, fetchOrders, fetchVoidedOrders, fetchOrdersLight, fetchOrdersForTierRevenue, fetchSalesReversals, fetchCostOfGoodsSold, fetchShopCampaignSpend, fetchMainfreightOrdersFulfilled, fetchChatgptAdsRevenue, fetchTopReturnsByProduct, fetchCountryBreakdown, fetchUsStateBreakdown, fetchSalesSummary, fetchCustomerAcquisition, fetchProductRetailPrices, fetchCollabsCodeSales, fetchTopProductsAnalytics, fetchSalesByProductForTags, getAuthorizeUrl, exchangeCodeForToken, withFreshOrders, graphql: shopifyGraphql } = require('./src/shopify');
const { aggregate } = require('./src/aggregate');
const { singleFlight } = require('./src/singleflight');
const { fetchDiscountTags, classify: classifyDiscountTags, FALLBACK: DISCOUNT_TAGS_COPY } = require('./src/discount-tags');
const { fetchCustomAdSpend, fetchRetention, fetchChannelPerformance, fetchChannelRefunds, fetchAttentiveSplit, attentiveRevenueKeys, ATTENTIVE_LABEL_KEYS, fetchCountryConversion } = require('./src/triplewhale');
const { fetchTikTokShop, fetchGmvEstimate, fetchGifting, fetchOrderStatus, fetchAllProducts } = require('./src/tiktokshop');
const { getSellerCenter, fetchPayouts, pullPayoutsNow, fetchDiscountFunding, fetchFundingRows } = require('./src/windsor-tiktok');
const { readKv, writeKv } = require('./src/kv-cache');
const tiktokApi = require('./src/tiktok-api');
const { fetchAttentiveCosts, fetchPnlSheetMonthActuals, fetchPnlSheetChannels, fetchPnlSheetOtherCosts, fetchPnlSheetTotalCost, fetchPnlSheetMarketingSpend, fetchPnlSheetShopPpc, fetchPnlSheetRtbHouseSpend, fetchPnlSheetGoals } = require('./src/googlesheets');
const { VALID_SITES: YOTPO_VALID_SITES, ensureYotpoSchema, recordYotpoEvent, getYotpoSummary, getYotpoCustomerTierMap, getPool: getYotpoPool } = require('./src/yotpo');
const { registerYotpoWebhooksForSite, addYotpoTopicsForSite } = require('./src/yotpo-setup');
const { importYotpoHistory } = require('./src/yotpo-import');
const { ensureMonthCacheSchema, getWithMonthCache } = require('./src/month-cache');
const { getTierRevenue: getYotpoTierRevenue, prewarm: prewarmYotpoTierRevenue } = require('./src/yotpo-tier-revenue');
const multer = require('multer');
const { BoundedMap } = require('./src/bounded-map');
const yotpoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

const app = express();
const PORT = process.env.PORT || 3000;

// Section 8 (Yotpo Loyalty) — added 2026-09-06. Runs once at boot; harmless
// no-op if DATABASE_URL isn't configured yet (ensureYotpoSchema/getPool
// both degrade gracefully — see src/yotpo.js's file header for the full
// architecture rationale, including why this needs its own database at
// all instead of a live query like every other section).
ensureYotpoSchema().then((ok) => {
  if (ok) console.log('yotpo: schema ready');
  else console.log('yotpo: DATABASE_URL not configured yet — Section 8 will report no_data until it is');
});

// Closed-month cache (added 2026-10-04) — see src/month-cache.js. Same
// database as the Yotpo section; a harmless no-op without DATABASE_URL.
ensureMonthCacheSchema().then((ok) => {
  if (ok) console.log('month-cache: schema ready');
});

// Render sits behind a proxy — trust its X-Forwarded-Proto so req.protocol
// reports "https" (needed to build a correct OAuth redirect_uri below).
app.set('trust proxy', true);

// Lock this down to the dashboard's actual origin once you know it
// (e.g. https://claude.site or wherever the artifact/desktop app serves it
// from). Comma-separated list in ALLOWED_ORIGINS, "*" allows any origin.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim());
app.use(
  cors({
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
  })
);
app.use(express.json());

// Serves the dashboard itself (public/index.html + any assets alongside it)
// from this same service — added 2026-08-31 after discovering that pages
// published via Claude's Artifact tool run in a sandbox that silently
// blocks fetch() to any external domain, which is why the Sync button
// always failed with "Failed to fetch" on the claude.ai artifact link (for
// every section, not just the new Triple Whale one — see
// dashboard-build-notes.md for the full investigation). Serving the
// dashboard HTML from this same Render service puts the page and the API on
// the same origin, so Sync's fetch calls are no longer cross-origin at all
// and the sandbox restriction doesn't apply. Visit this service's own URL
// directly (e.g. https://nd-dashboard-backend.onrender.com/) to use the
// live, Sync-capable dashboard — the claude.ai artifact link can stay
// around as a snapshot-only preview, but Sync will never work there.
// express.static serves public/index.html automatically for GET /.
// 2026-11-25: the page's embedded DATA snapshot is served as its own, long-cached
// file (src/index-split.js); anything unexpected falls through to express.static.
const indexSplit = require('./src/index-split').createSplitServer(path.join(__dirname, 'public', 'index.html'));
app.get(['/', '/index.html'], indexSplit.page);
app.get('/:name(snapshot-[0-9a-f]{12}.js)', indexSplit.snapshot);
app.use(express.static(path.join(__dirname, 'public')));

// Identical API requests that arrive while one is being answered share that
// answer instead of each starting the same upstream pulls (2026-11-12 —
// see src/singleflight.js).
app.use('/api', singleFlight);

const VALID_SITES = ['com', 'eu', 'il'];

// --- One-time-per-store authorization (Authorization Code Grant) ---
//
// Visit /auth/<route> once per store, approve the Shopify screen, and
// /auth/callback will show you a permanent access token to copy into
// Render as SHOPIFY_<SITE>_ACCESS_TOKEN. See README.md.
//
// ROUTE_TO_SITE maps the URL segment used in the browser (what a scanner
// like Google Safe Browsing sees) to this app's internal site key (used for
// the SHOPIFY_<SITE>_* env var lookups everywhere else, incl. /api/data and
// /api/sync). Israel's real route is "co.il" rather than the bare "il" used
// internally — /auth/il had been getting flagged by Google Safe Browsing as
// a suspected phishing redirect, and "co.il" (matching the store's actual
// natashadenona.co.il ccTLD) avoids that specific pattern without touching
// any of the SHOPIFY_IL_* env var names.
const ROUTE_TO_SITE = { com: 'com', eu: 'eu', 'co.il': 'il' };

// IMPORTANT: /auth/callback is a literal path and must be registered BEFORE
// the /auth/:route wildcard below — Express matches routes in registration
// order, so if :route came first it would swallow "callback" as a route
// segment and the real callback handler would never run.
app.get('/auth/callback', async (req, res) => {
  const { code, state: site } = req.query;
  if (!code || !site) {
    return res.status(400).send('Missing code or state in callback — start again at /auth/<site>.');
  }
  // 2026-10-29 code review: only a known site may reach the page / error
  // text below (it used to be echoed back unescaped).
  if (!Object.values(ROUTE_TO_SITE).includes(String(site))) {
    return res.status(400).send('Unknown site in callback — start again at /auth/<site>.');
  }
  try {
    const token = await exchangeCodeForToken(site, code);
    res.send(`<!doctype html><html><body style="font-family:sans-serif;max-width:640px;margin:60px auto;line-height:1.5">
      <h2>Authorization complete for "${site}"</h2>
      <p>Copy this token and add it to Render as <code>SHOPIFY_${site.toUpperCase()}_ACCESS_TOKEN</code>, then you can close this tab. It does not expire — this is a one-time step per store.</p>
      <textarea readonly style="width:100%;height:80px;font-family:monospace;font-size:13px;padding:8px">${token}</textarea>
    </body></html>`);
  } catch (err) {
    res.status(500).send(escHtml(err.message));
  }
});

app.get('/auth/:route', (req, res) => {
  const { route } = req.params;
  const site = ROUTE_TO_SITE[route];
  if (!site) {
    return res.status(400).send(`Unknown site "${escHtml(route)}". Must be one of: ${Object.keys(ROUTE_TO_SITE).join(', ')}`);
  }
  const redirectUri = `${req.protocol}://${req.get('host')}/auth/callback`;
  try {
    res.redirect(getAuthorizeUrl(site, redirectUri));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

// Shifts [start, end) back by whole years/months. The day is clamped to the
// target month's last day (2026-10-29 code review: Mar 30 − 1 month used to
// roll over to Mar 2, so the MoM range overlapped the current one), and the
// end is shifted as its last INCLUDED day + 1, so a full month maps to the
// full prior month.
function shiftDateRange(startISO, endISO, { years = 0, months = 0 } = {}) {
  const shiftDay = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    const total = (y - years) * 12 + (m - 1) - months;
    const ty = Math.floor(total / 12), tm = total - ty * 12;
    const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    return new Date(Date.UTC(ty, tm, Math.min(d, last)));
  };
  const fmt = (d) => d.toISOString().slice(0, 10);
  // An end on the 1st (a whole month / quarter) shifts like the start, so a
  // closed month compares with the WHOLE prior month — the last-day + 1 rule
  // below made Feb's MoM stop at Jan 29 and Jun's at May 30 (2026-11-05 code
  // check). A month in progress (end mid-month) keeps the same-days rule.
  if (endISO.slice(8) === '01') return { start: fmt(shiftDay(startISO)), end: fmt(shiftDay(endISO)) };
  const lastIncl = new Date(Date.parse(endISO + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const end = shiftDay(lastIncl);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start: fmt(shiftDay(startISO)), end: fmt(end) };
}

function pctChange(curr, prev) {
  if (!prev) return null;
  return (curr - prev) / Math.abs(prev);
}

// Per-site "retail-price COGS" override — added 2026-08-25 per Tomer's
// request, refined over three rounds: (1) "COGS should be calculated as 30%
// out of the gross sales" — implemented as a straight 30% x gross_sales
// override; (2) clarified that "retail price" means something OTHER than
// gross_sales (which is already product price x quantity BEFORE discounts —
// see fetchSalesSummary's comment in src/shopify.js — so a plain rename
// wouldn't have changed anything); (3) clarified that the retail/list price
// should come directly from Shopify's own product catalog, not a manually
// maintained price list. See fetchProductRetailPrices in src/shopify.js for
// the catalog-price fetch and its "current snapshot, not historical price"
// caveat. ND.IL's live ShopifyQL cost_of_goods_sold pull relies on each
// product variant having a "cost per item" set in Shopify admin (see the
// note on fetchCostOfGoodsSold in src/shopify.js) — Tomer's request implies
// that isn't reliably populated for this store, so this fixed-percentage-of-
// retail-value estimate stands in instead. Keyed by site so another store
// could get the same treatment later without touching the call sites below —
// sites not listed here are unaffected and keep using the live ShopifyQL
// cost_of_goods_sold figure.
const RETAIL_COGS_SITES = { il: 0.3 };

// Estimates a period's implied retail value as SUM(units_sold x current
// catalog price) across every product sold that period, then returns `pct`
// of that as COGS. `topProducts` is an aggregate()-shaped array (from either
// the current period or a YoY/MoM comparison period — see the 3 call sites
// below), each row already carrying `units_sold`/`gross_sales`/`title`.
// `retailPriceByTitle` is the Map returned by fetchProductRetailPrices,
// keyed by exact product title (same title-only matching this codebase uses
// everywhere else — see the comment on fetchProductRetailPrices).
//
// FALLBACK: a product sold in the period but missing from the current
// catalog price lookup (discontinued/renamed since, or a title mismatch)
// falls back to that product's own gross_sales for this estimate, rather
// than being silently dropped from the COGS total — flagged to Tomer when
// this was proposed, no objection raised, so this is the standing default.
function computeCogsFromRetailPrices(topProducts, retailPriceByTitle, pct) {
  let retailValue = 0;
  for (const p of topProducts || []) {
    const price = retailPriceByTitle.get(p.title);
    retailValue += price != null ? price * (p.units_sold || 0) : (p.gross_sales || 0);
  }
  return retailValue * pct;
}

// Resolves the COGS figure to report for a period: the retail-price-based
// estimate above for sites in RETAIL_COGS_SITES (when the catalog price
// lookup succeeded), or the live ShopifyQL cost_of_goods_sold pull for every
// other site — unchanged from before this feature existed.
function resolveCogs(site, topProducts, retailPrices, shopifyCogs) {
  const pct = RETAIL_COGS_SITES[site];
  if (pct != null && retailPrices) return computeCogsFromRetailPrices(topProducts, retailPrices, pct);
  return shopifyCogs;
}

app.get('/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

// Pulls fresh Shopify data for [start, end) and returns it in the shape the
// dashboard's renderers expect. Shared by both the GET lookup (used when
// switching dates) and the POST sync (used by the "Sync" button).
const SITE_TZ = { com: 'America/New_York', eu: 'Europe/Amsterdam', il: 'Asia/Jerusalem' };
function storeTodayISO(site) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: SITE_TZ[site] || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function plusOneDayISO(iso) {
  return new Date(Date.parse(iso + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
}
async function buildDataResponse({ site, start, end, compare }) {
  if (!site || !VALID_SITES.includes(site)) {
    const err = new Error(`site must be one of: ${VALID_SITES.join(', ')}`);
    err.status = 400;
    throw err;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(start)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(end)) || end <= start) {
    const err = new Error('start and end (YYYY-MM-DD, end after start) are required');
    err.status = 400;
    throw err;
  }
  // 2026-10-29 code review: cap the span (these routes are public and each
  // pull pages through every order in the range, 3×), and clamp `end` to
  // tomorrow in the store's own time zone — a browser past midnight UTC
  // used to send a day the store hasn't reached yet, which stretched the
  // YoY/MoM ranges by a day while the current period had no data for it.
  if ((Date.parse(end) - Date.parse(start)) / 86400000 > 400) {
    const err = new Error('The date range is limited to 400 days');
    err.status = 400;
    throw err;
  }
  // 2026-12-10 (Tomer: "all the data you are pulling from triple whale ...
  // including the current day"): the open period runs through TODAY in the
  // store's time zone, so `end` (exclusive) may be tomorrow.
  const storeTomorrow = plusOneDayISO(storeTodayISO(site));
  if (end > storeTomorrow && start < storeTomorrow) end = storeTomorrow;

  const wantYoy = compare.includes('yoy');
  const wantMom = compare.includes('mom');
  const yoyRange = wantYoy ? shiftDateRange(start, end, { years: 1 }) : null;
  const momRange = wantMom ? shiftDateRange(start, end, { months: 1 }) : null;

  // TikTok Shop section (ND.COM only, added 2026-10-07 — see
  // src/tiktokshop.js). Started here so it runs alongside the Shopify pulls
  // below; resolves to null for other sites or on any Triple Whale error.
  // Per-source timing (2026-10-19, speeding up Sync): one log line per
  // sync listing how long each source took, slowest first.
  const timing = { t0: Date.now(), parts: {} };
  const tiktokShopPromise = timeParts(timing, ['tiktokShop'], [fetchTikTokShop(site, start, end, { yoyRange, momRange }).catch((err) => {
    console.error(`fetchTikTokShop threw for site=${site}:`, err.message);
    return null;
  })])[0];

  // YTD range for Section 3's "Return Ratio (YTD)" column — added 2026-08-25
  // per Tomer's request to fix it for ND.EU. Until now the live-sync path
  // hardcoded return_ratio_ytd to null (see mergeLiveIntoMonthData in
  // dashboard_v2.html), showing "—" for every site except ND.COM, which has
  // a one-time hand-pulled YTD snapshot baked into the dashboard's embedded
  // data. "YTD" here means Jan 1 through the same end boundary as the
  // selected period — derived from the last INCLUDED day (end minus 1,
  // since `end` itself is exclusive) rather than `end` directly, so this
  // still means the right year if a sync range ever crossed midnight UTC.
  const lastIncludedDate = new Date(end + 'T00:00:00Z');
  lastIncludedDate.setUTCDate(lastIncludedDate.getUTCDate() - 1);
  const ytdStart = `${lastIncludedDate.getUTCFullYear()}-01-01`;

  // Fetch the current period plus both comparison periods concurrently —
  // they're independent Shopify queries. The comparison periods use
  // fetchOrdersLight (a much cheaper GraphQL query — see shopify.js) since
  // only gross sales + order count are read off them below; the full
  // per-order detail (line items, refunds, shipping address, tags) is only
  // needed for the current period's top_products/by_country/discounts.
  // Confirmed via direct testing (2026-08-24): the full-detail query for all
  // 3 periods concurrently was taking ~60s end to end, right at the edge of
  // (and sometimes past) the dashboard's timeout — this cuts the GraphQL
  // cost of 2 of those 3 fetches substantially, which also means less
  // Shopify rate-limit contention between the concurrent requests.
  //
  // Returns for all 3 periods come from fetchSalesReversals (Shopify's own
  // ShopifyQL "sales_reversals" metric) rather than from the orders queries
  // above — confirmed 2026-08-24 that the Orders-API refunds approach
  // (attributed by order CREATION date) undercounts Shopify's own reported
  // returns by ~69%, because Shopify attributes a sales reversal by the
  // REFUND date instead.
  //
  // COGS for all 3 periods comes from fetchCostOfGoodsSold (ShopifyQL's own
  // "cost_of_goods_sold" metric) — added 2026-08-24 per Tomer's request
  // ("the COGS number isn't correct, you should pull it from Shopify as
  // well"). Previously COGS on the dashboard came only from the P&L Google
  // Sheet with no live-sync path. Both this and the sales_reversals calls
  // are single-aggregate ShopifyQL queries (not paginated per-order like
  // fetchOrders/fetchOrdersLight), so they're cheap — adding 3 more of them
  // here doesn't meaningfully add to the latency that made the sync-timeout
  // fix necessary.
  //
  // topReturns (added 2026-08-24) is a 10th call in the same Promise.all,
  // for the CURRENT period only -- Section 3 "Top Return Products" never had
  // any live-sync path before this (see fetchTopReturnsByProduct in
  // src/shopify.js for why it doesn't just reuse the refunds already fetched
  // by ORDERS_QUERY). It's another single ShopifyQL aggregate call (capped
  // at 15 rows server-side via LIMIT), so it's cheap the same way the
  // reversals/COGS calls are.
  //
  // countryBreakdown (added 2026-08-24, calls 11-13) replaces the by_country
  // that used to come from aggregate() — Tomer reported ND.EU's Sales by
  // Country section "show[ing] the country by name and not by country code,
  // also ... Return Rate, YOY, MOM" not showing. aggregate()'s by_country
  // only ever had a raw shippingAddress.countryCode and gross_sales/orders
  // (see src/aggregate.js) — no real net sales, no returns, and obviously no
  // YoY/MoM since aggregate() never sees a comparison period. ShopifyQL's
  // `GROUP BY billing_country` gives full country display names AND can
  // report net_sales/sales_reversals/orders in the same query — see
  // fetchCountryBreakdown in src/shopify.js. Fetched for current/yoy/mom just
  // like the reversals/COGS calls, so YoY/MoM can be computed per country the
  // same way attachChangeByKey already does for products.
  //
  // ytdTopReturns (added 2026-08-25, call 14) is a YTD-scoped call to the
  // same fetchTopReturnsByProduct used for the period-ranked topReturns list
  // below — see the ytdStart comment above. LIMIT 250 here (vs. 15 for the
  // period-ranked list) so this YTD pull is virtually certain to cover every
  // product that makes the period's top 15, even though this table stays
  // ranked by the SELECTED period's return $ value, not YTD (matching this
  // live path's existing behavior — only the ratio column's scope changes,
  // not the ranking). ND.EU's full catalog is well under 250 distinct titles
  // sold in a year, so this shouldn't silently truncate.
  //
  // salesSummary calls (added 2026-08-25, calls 15-17) pull Shopify's own
  // authoritative gross_sales/discounts/orders totals via `FROM sales SHOW`
  // ShopifyQL — see fetchSalesSummary in src/shopify.js for the full
  // rationale (replaces the earlier approach of reconstructing these figures
  // by including/excluding individual orders, which got the wrong answer
  // twice in one day). Same cheap single-aggregate-call shape as the
  // reversals/COGS calls, so this doesn't add meaningful latency.
  //
  // retailPrices (added 2026-08-25, call 18) fetches the current Shopify
  // catalog price for every product — see fetchProductRetailPrices in
  // src/shopify.js and RETAIL_COGS_SITES above. Only fetched for sites that
  // actually use the retail-price COGS override (currently just ND.IL) —
  // skipped entirely for every other site so this doesn't add latency to
  // ND.COM/ND.EU syncs. Unlike the other calls above, this ISN'T
  // date-range-scoped (it's a catalog snapshot) — fetched once and reused for
  // the current/YoY/MoM periods below rather than 3 times.
  //
  // channelPerformance (added 2026-08-31, call 19) pulls Section 4's live
  // spend/CV-per-channel figures from Triple Whale — see src/triplewhale.js
  // for the full data-model rationale (why "Last Click" order_revenue is
  // "Pixel CV" and channel_reported_conversion_value is "Channel CV", and
  // which of the 9 requested channels get which). Only for the CURRENT
  // period — Section 4 doesn't have a YoY/MoM comparison view, so there's no
  // equivalent of the yoy/mom Shopify calls above. Wrapped so a Triple Whale
  // outage or a not-yet-configured TRIPLEWHALE_API_KEY can never fail the
  // rest of the sync (see fetchChannelPerformance's own try/catch too — this
  // is a second, redundant safety net since it runs inside the same
  // Promise.all as calls that ARE allowed to throw).
  //
  // pnlSheetChannels (added 2026-09-03, call 20) covers the Section 4
  // channels Triple Whale genuinely can't: Attentive's 4 channels,
  // Microsoft Ads, Pinterest, Organic, and TikTok Affiliates + Organic —
  // read live from the same "Marketing P&L 2026" Google Sheet the monthly
  // P&L-update skill maintains, via the sheet's public CSV export (Tomer
  // chose this 2026-09-03 over a Google Cloud service account specifically
  // to avoid that setup — see src/googlesheets.js for the full rationale,
  // the sheet's row/column layout, and the one-time "Anyone with the link"
  // sharing change needed for this to return anything other than null,
  // rather than a Google Cloud service account). Also wrapped in its own
  // try/catch for the same reason
  // as channelPerformance above — a Sheets hiccup must never fail the rest
  // of the sync.
  //
  // pnlSheetOtherCosts (added 2026-09-03, call 21) covers Section 7 (Other
  // Costs) — Tomer: "fix the Profit and the profit margin... should be
  // formula: net sales - Other Costs. also the other costs section doesn't
  // pull from the spreadsheet." Unlike pnlSheetChannels above, this covers
  // ALL 3 sites (each with its own curated line-item list — see
  // OTHER_COST_ROWS in src/googlesheets.js), because Profit/Profit Margin
  // need it to be live for all 3 sites too. Same public-CSV-export
  // approach, same independent try/catch — a Sheets hiccup here must never
  // fail the rest of the sync, and must never take down Section 4's own
  // pnlSheetChannels call either (they're independent try/catches on
  // independent calls).
  //
  // All 21 calls run in one Promise.all so none of this adds extra
  // wall-clock time on top of the orders fetches.
  // Orders voided before payment (2026-11-04): Shopify's sales report — and
  // so Key Metrics' Discounts — still counts their discounts, so the
  // Discounts Breakdown's split reads them too (nothing else does).
  const voidedOrdersP = fetchVoidedOrders(site, start, end).catch((err) => { console.error(`fetchVoidedOrders failed for site=${site}:`, err.message); return null; });
  // Orders fulfilled by Mainfreight in the period (ND.COM Pick & Pack, 2026-12-23) — see fetchMainfreightOrdersFulfilled.
  const mainfreightP = site === 'com' ? fetchMainfreightOrdersFulfilled(site, start, end).catch((err) => { console.error(`fetchMainfreightOrdersFulfilled failed for site=${site}, keeping the order scan's count:`, err.message); return null; }) : Promise.resolve(null);
  // ChatGPT Ads revenue (2026-12-23): the orders the Orichi ChatGPT Ads Pixel attributes to ChatGPT — see fetchChatgptAdsRevenue.
  const chatgptP = fetchChatgptAdsRevenue(site, start, end).catch((err) => { console.error(`fetchChatgptAdsRevenue failed for site=${site}, keeping Triple Whale's ChatGPT Ads revenue:`, err.message); return null; });
  const [
    orders,
    yoyOrders,
    momOrders,
    currentReversals,
    yoyReversals,
    momReversals,
    currentCogs,
    yoyCogs,
    momCogs,
    topReturns,
    ytdTopReturns,
    currentCountryResult,
    yoyCountryResult,
    momCountryResult,
    currentSalesSummary,
    yoySalesSummary,
    momSalesSummary,
    currentAcquisition,
    yoyAcquisition,
    momAcquisition,
    retailPrices,
    channelPerformance,
    pnlSheetChannels,
    pnlSheetOtherCosts,
    pnlSheetTotalCost,
    pnlSheetTotalCostMom,
    pnlSheetMarketingSpend,
    pnlSheetMarketingSpendMom,
    pnlSheetShopPpc,
    pnlSheetRtbHouse,
  ] = await Promise.all(timeParts(timing, SYNC_PARTS, [
    fetchOrders(site, start, end),
    wantYoy ? fetchOrdersLight(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchOrdersLight(site, momRange.start, momRange.end) : Promise.resolve(null),
    fetchSalesReversals(site, start, end),
    wantYoy ? fetchSalesReversals(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchSalesReversals(site, momRange.start, momRange.end) : Promise.resolve(null),
    fetchCostOfGoodsSold(site, start, end),
    wantYoy ? fetchCostOfGoodsSold(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchCostOfGoodsSold(site, momRange.start, momRange.end) : Promise.resolve(null),
    fetchTopReturnsByProduct(site, start, end),
    fetchTopReturnsByProduct(site, ytdStart, end, 250),
    fetchCountryBreakdown(site, start, end),
    wantYoy ? fetchCountryBreakdown(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchCountryBreakdown(site, momRange.start, momRange.end) : Promise.resolve(null),
    fetchSalesSummary(site, start, end),
    wantYoy ? fetchSalesSummary(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchSalesSummary(site, momRange.start, momRange.end) : Promise.resolve(null),
    // New vs. returning customers (added 2026-09-06) — see
    // fetchCustomerAcquisition in src/shopify.js for why this is a plain
    // ShopifyQL aggregate call (same cheap shape as salesSummary/reversals/
    // COGS above) needing no new OAuth scope, unlike the Net Sales-by-tier
    // feature's Shopify order fetch.
    fetchCustomerAcquisition(site, start, end),
    wantYoy ? fetchCustomerAcquisition(site, yoyRange.start, yoyRange.end) : Promise.resolve(null),
    wantMom ? fetchCustomerAcquisition(site, momRange.start, momRange.end) : Promise.resolve(null),
    RETAIL_COGS_SITES[site] != null ? fetchProductRetailPrices(site) : Promise.resolve(null),
    fetchChannelPerformance(site, start, end).catch((err) => {
      console.error(`fetchChannelPerformance threw for site=${site}:`, err.message);
      return null;
    }),
    fetchPnlSheetChannels(site, start).catch((err) => {
      console.error(`fetchPnlSheetChannels threw for site=${site}:`, err.message);
      return null;
    }),
    fetchPnlSheetOtherCosts(site, start).catch((err) => {
      console.error(`fetchPnlSheetOtherCosts threw for site=${site}:`, err.message);
      return null;
    }),
    // pnlSheetTotalCost (added 2026-09-07) covers the sheet's own "Total
    // Cost" row directly — see the big comment on fetchPnlSheetTotalCost in
    // src/googlesheets.js for why Profit/Profit Margin need this instead of
    // reconstructing a total from Section 7 + Section 4's channel spend
    // (that reconstruction double-counts for EU/IL, whose Other Costs list
    // includes categories COM keeps Section-4-only). Independent try/catch,
    // same reasoning as pnlSheetOtherCosts above.
    fetchPnlSheetTotalCost(site, start).catch((err) => {
      console.error(`fetchPnlSheetTotalCost threw for site=${site}:`, err.message);
      return null;
    }),
    // pnlSheetTotalCostMom (added 2026-09-07, alongside pnlSheetMarketingSpend
    // below) — Profit/Profit Margin's MoM change needs the PRIOR month's own
    // Total Cost, not just this month's (already covered by pnlSheetTotalCost
    // above). Reuses the exact same fetchPnlSheetTotalCost function with
    // momRange.start instead of start — findActualColIdx locates whichever
    // month that date falls in, no separate function needed (see that
    // function's comments in src/googlesheets.js). Only fetched when
    // wantMom, same conditional pattern as every other mom-only call above.
    // Deliberately no YoY equivalent: the sheet only has 2026 columns (no
    // prior-year tab exists anywhere in this spreadsheet — confirmed live
    // 2026-09-07), so that call would always return { no_data: true } and
    // isn't worth the extra CSV fetch.
    wantMom
      ? fetchPnlSheetTotalCost(site, momRange.start).catch((err) => {
          console.error(`fetchPnlSheetTotalCost (mom) threw for site=${site}:`, err.message);
          return null;
        })
      : Promise.resolve(null),
    // pnlSheetMarketingSpend / pnlSheetMarketingSpendMom (added 2026-09-07)
    // — makes Section 1's "Blended ROAS" tile live for the first time (it
    // previously had NO live-sync path at all, current month included — see
    // the big comment on fetchPnlSheetMarketingSpend in src/googlesheets.js
    // for why this needs its own sheet read rather than reusing Section 4's
    // Triple Whale channel data: the sheet's own Blended ROAS definition is
    // Gross Sales ÷ a specific 15-line marketing-cost subset, not attributed
    // per-channel revenue ÷ spend). Same no-YoY reasoning as
    // pnlSheetTotalCostMom above.
    fetchPnlSheetMarketingSpend(site, start).catch((err) => {
      console.error(`fetchPnlSheetMarketingSpend threw for site=${site}:`, err.message);
      return null;
    }),
    wantMom
      ? fetchPnlSheetMarketingSpend(site, momRange.start).catch((err) => {
          console.error(`fetchPnlSheetMarketingSpend (mom) threw for site=${site}:`, err.message);
          return null;
        })
      : Promise.resolve(null),
    // pnlSheetShopPpc (added 2026-09-10) — see the big comment on
    // fetchPnlSheetShopPpc in src/googlesheets.js for the full story: Triple
    // Whale's "Shop App" channel (channelPerformance above) always reports
    // $0 spend, which was silently overwriting Section 4's real Shop PPC
    // spend on every sync. Only the current period is needed — Section 4
    // channel rows show spend/revenue "actual" only, no MoM/YoY comparison
    // view for this section. Same independent try/catch as every other
    // sheet-backed call above.
    // 2026-11-22 (Tomer: "Shop PPC ... pull directly"): Shopify's own Shop
    // campaigns spend for the exact period (fetchShopCampaignSpend); the
    // sheet's Shop PPC row only if Shopify's report can't be read.
    fetchShopCampaignSpend(site, start, end)
      .then((v) => ({ no_data: false, actual: v, source: 'shopify' }))
      .catch((err) => {
        console.error(`fetchShopCampaignSpend failed for site=${site}, using the P&L sheet:`, err.message);
        return fetchPnlSheetShopPpc(site, start).catch((e) => {
          console.error(`fetchPnlSheetShopPpc threw for site=${site}:`, e.message);
          return null;
        });
      }),
    // RTB House spend from the sheet's "RTB House Ads" row (2026-10-18) —
    // only for periods from October 2026, when RTB House replaced Criteo
    // (before that the same sheet row holds Criteo's cost).
    start >= RTB_HOUSE_FROM
      // 2026-11-22 (Tomer: "RTB House Ads ... directly from Triple Whale"):
      // Triple Whale's custom ad spend for the exact period
      // (fetchCustomAdSpend); the sheet's row only if Triple Whale fails.
      ? fetchCustomAdSpend(site, start, end).then((v) => (v !== null ? { no_data: false, actual: v, source: 'triple_whale' }
        : fetchPnlSheetRtbHouseSpend(site, start).catch((err) => {
          console.error(`fetchPnlSheetRtbHouseSpend threw for site=${site}:`, err.message);
          return null;
        })))
      : Promise.resolve(null),
  ]));

  // fetchCountryBreakdown now returns { rows, groupedBy, fallbackReason? }
  // instead of a bare array — added 2026-08-25 when Tomer asked for Sales by
  // Country to use the shipping address instead of billing (see the big
  // comment on fetchCountryBreakdown in src/shopify.js for why this needs a
  // try-shipping/fall-back-to-billing shape rather than a straight rename).
  // Unwrap here so the rest of this function reads exactly like before.
  const currentCountry = currentCountryResult.rows;
  const yoyCountry = yoyCountryResult ? yoyCountryResult.rows : null;
  const momCountry = momCountryResult ? momCountryResult.rows : null;

  // Sale programs / bundle tags for the Discounts Breakdown's SALES box, from
  // the "Evergreen Discounts Tags" sheet (cached an hour; built-in copy when
  // the sheet can't be read) — src/discount-tags.js.
  const discountTags = await fetchDiscountTags(site).catch((err) => { console.error('fetchDiscountTags threw:', err.message); return null; });
  const voidedOrders = await voidedOrdersP;
  const current = applySalesReversals(applySalesSummary(aggregate(orders, { discountTags, splitExtraOrders: voidedOrders, site }), currentSalesSummary), currentReversals);
  current.kpis.cogs = resolveCogs(site, current.top_products, retailPrices, currentCogs);
  // Pick & Pack (2026-12-23, Tomer: "the number of orders fulfilled by Mainfreight is 10452"): the Fulfillments report's count (by fulfillment date)
  // replaces the order scan's count (by order date); the scan's figure stays as orders_created.
  current.chatgpt_ads = await chatgptP;
  const mainfreightOrders = await mainfreightP;
  if (mainfreightOrders !== null && mainfreightOrders !== undefined) {
    const pp = current.pick_pack || {};
    const rate = pp.rate || 1.8;
    current.pick_pack = Object.assign({}, pp, { location: 'Mainfreight Warehouse', orders_created: pp.orders || 0, orders: mainfreightOrders, rate, cost: mainfreightOrders * rate, orders_basis: 'fulfilled' });
  }
  // New vs. returning customers (added 2026-09-06) — see fetchCustomerAcquisition
  // in src/shopify.js. Attached the same way COGS is above: a plain field on
  // kpis, read by the frontend's LIVE_KPI_MAP ('New Users'/'Returning Users').
  current.kpis.new_customers = currentAcquisition.new_customers;
  current.kpis.returning_customers = currentAcquisition.returning_customers;
  // Gross Sales by new / returning customer (2026-11-18).
  current.kpis.new_customers_gross = currentAcquisition.new_customers_gross;
  current.kpis.returning_customers_gross = currentAcquisition.returning_customers_gross;
  const result = { site, start, end, ...current };

  // Attach each period-ranked product's YTD return ratio by matching on
  // exact product title against the YTD list above — same "no stable ID"
  // caveat as attachChangeByKey below. A product with no YTD returns match
  // (brand new this period, or a title that doesn't appear in the YTD list
  // for some other reason) gets null rather than a misleading number.
  const ytdReturnsByTitle = new Map((ytdTopReturns || []).map((r) => [r.title, r]));
  result.top_returns = topReturns.map((r) => {
    const ytd = ytdReturnsByTitle.get(r.title);
    return {
      ...r,
      return_ratio_ytd: ytd && ytd.gross_sales ? ytd.return_value / ytd.gross_sales : null,
    };
  });
  // Reassigned below as YoY/MoM per-product comparisons are computed —
  // starts as the current period's own top_products list.
  let topProducts = current.top_products;

  // Overrides aggregate()'s code-only, returns-less by_country with the
  // ShopifyQL-sourced breakdown — see the Promise.all comment above.
  let byCountry = currentCountry.map((c) => ({
    country: c.country,
    orders: c.orders,
    gross_sales: c.gross_sales,
    net_sales: c.net_sales,
    aov: c.orders ? c.net_sales / c.orders : null,
    return_rate: c.gross_sales ? c.return_value / c.gross_sales : null,
  }));

  if (wantYoy) {
    const yoyAgg = applySalesReversals(applySalesSummary(aggregate(yoyOrders), yoySalesSummary), yoyReversals);
    const yoyCogsFinal = resolveCogs(site, yoyAgg.top_products, retailPrices, yoyCogs);
    result.yoy = {
      range: yoyRange,
      gross_sales_change: pctChange(current.kpis.gross_sales, yoyAgg.kpis.gross_sales),
      net_sales_change: pctChange(current.kpis.net_sales, yoyAgg.kpis.net_sales),
      orders_change: pctChange(current.kpis.orders, yoyAgg.kpis.orders),
      aov_change: pctChange(current.kpis.average_order_value, yoyAgg.kpis.average_order_value),
      cogs_change: pctChange(current.kpis.cogs, yoyCogsFinal),
      new_customers_change: pctChange(current.kpis.new_customers, yoyAcquisition.new_customers),
      returning_customers_change: pctChange(current.kpis.returning_customers, yoyAcquisition.returning_customers),
      // Added 2026-09-07 per Tomer's report ("no data for YOY and MOM" on
      // Discounts / % Discount Ratio / Returns / % Returns Ratio / Units
      // Sold / Units Returned). discounts_total (via applySalesSummary),
      // returns_total (via applySalesReversals) and units_sold (via
      // aggregate()'s per-line-item `quantity`, present on the lighter
      // ORDERS_QUERY_LIGHT used for yoy/mom too — see that query's comments
      // in src/shopify.js) are all real, authoritative figures for EVERY
      // one of the current/yoy/mom periods already — the only thing missing
      // was actually diffing them here, same as every other _change field
      // on this object. The two ratio tiles derive their own yoy/mom
      // client-side from discounts_change/returns_change plus
      // gross_sales_change (see dashboard_v2.html's mergeLiveIntoMonthData),
      // the same technique already used for AOV's yoy/mom.
      //
      // units_returned_change added the same day, once ORDERS_QUERY_LIGHT
      // started fetching refund line item quantities too (see that query's
      // comments in src/shopify.js for why this was deliberately left out
      // originally, and what was added instead of a full revert to
      // ORDERS_QUERY's heavier refund shape).
      discounts_change: pctChange(current.kpis.discounts_total, yoyAgg.kpis.discounts_total),
      returns_change: pctChange(current.kpis.returns_total, yoyAgg.kpis.returns_total),
      units_sold_change: pctChange(current.kpis.units_sold, yoyAgg.kpis.units_sold),
      units_returned_change: pctChange(current.kpis.units_returned, yoyAgg.kpis.units_returned),
    };
    topProducts = attachChangeByKey(topProducts, yoyAgg.top_products, 'title', 'gross_sales_yoy_change');
    byCountry = attachChangeByKey(byCountry, yoyCountry, 'country', 'gross_sales_yoy_change');
    // Bundle Products YoY (2026-11-16): each bundle's gross (VAT left in) a
    // year earlier — null when the comparison orders have no bundle data.
    if (Array.isArray(yoyAgg.bundle_sales)) result.bundle_sales_yoy = Object.fromEntries(yoyAgg.bundle_sales.map((b) => [b.title, b.gross_plain]));
  }

  if (wantMom) {
    const momAgg = applySalesReversals(applySalesSummary(aggregate(momOrders), momSalesSummary), momReversals);
    const momCogsFinal = resolveCogs(site, momAgg.top_products, retailPrices, momCogs);
    result.mom = {
      range: momRange,
      gross_sales_change: pctChange(current.kpis.gross_sales, momAgg.kpis.gross_sales),
      net_sales_change: pctChange(current.kpis.net_sales, momAgg.kpis.net_sales),
      orders_change: pctChange(current.kpis.orders, momAgg.kpis.orders),
      aov_change: pctChange(current.kpis.average_order_value, momAgg.kpis.average_order_value),
      cogs_change: pctChange(current.kpis.cogs, momCogsFinal),
      new_customers_change: pctChange(current.kpis.new_customers, momAcquisition.new_customers),
      returning_customers_change: pctChange(current.kpis.returning_customers, momAcquisition.returning_customers),
      // See the matching comment in the result.yoy block above.
      discounts_change: pctChange(current.kpis.discounts_total, momAgg.kpis.discounts_total),
      returns_change: pctChange(current.kpis.returns_total, momAgg.kpis.returns_total),
      units_sold_change: pctChange(current.kpis.units_sold, momAgg.kpis.units_sold),
      units_returned_change: pctChange(current.kpis.units_returned, momAgg.kpis.units_returned),
    };
    topProducts = attachChangeByKey(topProducts, momAgg.top_products, 'title', 'gross_sales_mom_change');
    byCountry = attachChangeByKey(byCountry, momCountry, 'country', 'gross_sales_mom_change');
    if (Array.isArray(momAgg.bundle_sales)) result.bundle_sales_mom = Object.fromEntries(momAgg.bundle_sales.map((b) => [b.title, b.gross_plain]));

    // Profit/Profit Margin and Blended ROAS MoM (added 2026-09-07) — the
    // PRIOR month's own Total Cost / marketing spend, read live from the
    // sheet the same way this month's already is below. The frontend
    // (mergeLiveIntoMonthData in dashboard_v2.html) reconstructs the prior
    // month's Net Sales/Gross Sales from net_sales_change/gross_sales_change
    // above (same technique already used for AOV's yoy/mom) and combines
    // them with these two totals to derive real Profit/Profit Margin/
    // Blended ROAS MoM — no YoY equivalent for either (see
    // pnlSheetTotalCostMom's Promise.all comment above for why).
    if (pnlSheetTotalCostMom && !pnlSheetTotalCostMom.no_data) {
      result.mom.pnl_total_cost_actual = pnlSheetTotalCostMom.actual;
    }
    if (pnlSheetMarketingSpendMom && !pnlSheetMarketingSpendMom.no_data) {
      result.mom.blended_marketing_spend_actual = pnlSheetMarketingSpendMom.actual;
    }
  }

  result.top_products = topProducts;
  result.by_country = byCountry;
  // Tells the frontend which address ShopifyQL actually grouped by — the
  // shipping-country query can fall back to billing (see fetchCountryBreakdown
  // in src/shopify.js), and Tomer should see an honest label either way
  // instead of Section 5 silently mislabeling billing-address data as
  // shipping-address data.
  result.by_country_grouped_by = currentCountryResult.groupedBy;

  // Section 4 (Marketing & Sales Channel Performance) live sync — Triple
  // Whale (added 2026-08-31) plus the P&L Google Sheet (added 2026-09-03,
  // see src/googlesheets.js) as a fallback for the channels Triple Whale
  // can't cover at all. `channelPerformance`/`pnlSheetChannels` are each
  // independently null when their credentials aren't configured yet, the
  // relevant source has nothing for this range, or the request failed
  // (already logged above) — mergeChannelSources handles any combination of
  // both being present, either, or neither. When both end up null we omit
  // `channels` entirely and the frontend keeps showing the existing
  // P&L-sheet snapshot for Section 4, same as before either feature
  // existed.
  // Hidden Triple Whale entries (e.g. 'Organic (Triple Whale)') are only for
  // /api/channels-change, never their own Section 4 row.
  const mergedChannels = mergeChannelSources(channelPerformance && channelPerformance.filter((c) => !c.hidden), pnlSheetChannels);
  // Shop App spend patch (added 2026-09-10) — mergeChannelSources above
  // always keeps Triple Whale's "Shop App" row wholesale once it isn't
  // no_data, so the sheet's real Shop PPC spend never gets a chance to fill
  // in via the normal by-label merge (that only fires when the winning
  // source left a label as no_data). Patch it in directly here instead: keep
  // Triple Whale's live revenue (accurate), but replace its permanently-0
  // spend field with the sheet's real Shop PPC actual whenever the sheet has
  // one. Only `spend_actual` needs patching — no channel source (Triple
  // Whale or the P&L sheet) ever sets `roas`/`revenue_ratio` at this layer;
  // both are derived fields the frontend (mergeLiveIntoMonthData in
  // dashboard_v2.html) always recomputes itself from spend_actual/
  // revenue_actual, so they'll pick up the corrected spend automatically.
  // See the big comment on fetchPnlSheetShopPpc in src/googlesheets.js for
  // the full root-cause writeup.
  if (mergedChannels && pnlSheetShopPpc && !pnlSheetShopPpc.no_data) {
    const shopAppIdx = mergedChannels.findIndex((c) => c.label === 'Shop App' && !c.no_data);
    if (shopAppIdx !== -1) {
      mergedChannels[shopAppIdx] = {
        ...mergedChannels[shopAppIdx],
        spend_actual: pnlSheetShopPpc.actual,
        spend_source: pnlSheetShopPpc.source === 'shopify' ? 'shopify' : 'pnl_sheet',
      };
    }
  }
  // RTB House spend patch (2026-10-18, Tomer: "the RTB HOUSE ADS Spend you
  // pull from the spreadsheet") — same idea as Shop App above: Triple Whale
  // keeps the revenue (channel "rtbhouse"), the sheet's "RTB House Ads" row
  // supplies the spend. If Triple Whale has no RTB House revenue yet but
  // the sheet has spend, the row is added with that spend and $0 revenue.
  if (pnlSheetRtbHouse && !pnlSheetRtbHouse.no_data) {
    const list = mergedChannels || [];
    const i = list.findIndex((c) => c.label === 'RTB House' && !c.no_data);
    if (i !== -1) list[i] = { ...list[i], spend_actual: pnlSheetRtbHouse.actual, spend_source: pnlSheetRtbHouse.source === 'triple_whale' ? 'triple_whale' : 'pnl_sheet' };
    else if (pnlSheetRtbHouse.actual) {
      const j = list.findIndex((c) => c.label === 'RTB House');
      const row = { label: 'RTB House', no_data: false, spend_actual: pnlSheetRtbHouse.actual, revenue_actual: 0, orders: 0, cv_source: 'pixel', spend_source: pnlSheetRtbHouse.source === 'triple_whale' ? 'triple_whale' : 'pnl_sheet' };
      if (j !== -1) list[j] = row; else list.push(row);
    }
    if (!mergedChannels && list.length) result.channels = list;
  }
  // ChatGPT Ads revenue (2026-12-23, Tomer: "you are pulling the data from the
  // Orichi ChatGPT Ads Pixel app in Shopify under Performance under Campaigns
  // pull the total revenue. then for the spend you pulling from triple whale
  // under spend"): the Orichi app's Campaigns total = the period's orders it
  // marks as ChatGPT (see fetchChatgptAdsRevenue); Triple Whale keeps the
  // spend. A site with no ChatGPT-marked orders in the period (no Orichi pixel
  // there, or no ChatGPT sales yet) keeps Triple Whale's own number.
  if (current.chatgpt_ads && current.chatgpt_ads.orders > 0) {
    const cg = current.chatgpt_ads;
    const list = mergedChannels || [];
    const i = list.findIndex((c) => c.label === 'ChatGPT Ads');
    if (i !== -1) {
      const tw = list[i];
      list[i] = { ...tw, no_data: false, spend_actual: tw.no_data ? 0 : (tw.spend_actual || 0), revenue_actual: cg.revenue, revenue_triple_whale: tw.no_data ? null : tw.revenue_actual, orders: cg.orders, revenue_source: 'orichi' };
    } else {
      list.push({ label: 'ChatGPT Ads', no_data: false, spend_actual: 0, revenue_actual: cg.revenue, orders: cg.orders, cv_source: 'channel', revenue_source: 'orichi', spend_source: 'triple_whale' });
    }
    if (!mergedChannels && list.length) result.channels = list;
  }
  if (mergedChannels) {
    result.channels = mergedChannels;
  }

  // Section 7 (Other Costs) live sync — P&L Google Sheet (added 2026-09-03,
  // see fetchPnlSheetOtherCosts in src/googlesheets.js), all 3 sites. Unlike
  // Section 4 above there's only one source here, so no merge step — just
  // attach it when the sheet actually returned something (null when the
  // sheet fetch failed or the site/month wasn't found; already logged in
  // googlesheets.js). The frontend (mergeLiveIntoMonthData in
  // dashboard_v2.html) is responsible for overriding the "Product Cost"
  // line with the live Shopify COGS figure (see the COGS KPI added
  // 2026-08-24) rather than trusting the sheet for that one line, and for
  // recomputing the Profit/Profit Margin KPIs from Net Sales and this
  // total — none of that happens here, this endpoint just hands over the
  // raw sheet-sourced line items.
  if (pnlSheetOtherCosts) {
    result.other_costs = pnlSheetOtherCosts;
  }

  // Profit/Profit Margin's true cost figure (added 2026-09-07) — see the
  // big comment on fetchPnlSheetTotalCost in src/googlesheets.js. Attached
  // separately from `other_costs` above: Section 7 still displays only its
  // own curated line-item subset (unchanged), while the frontend's Profit
  // calc (mergeLiveIntoMonthData in dashboard_v2.html) now prefers this
  // total_cost_actual figure over total_other_costs_actual when present,
  // falling back to the old Section-7-only total if the sheet's "Total
  // Cost" row couldn't be read this sync.
  if (pnlSheetTotalCost && !pnlSheetTotalCost.no_data) {
    result.pnl_total_cost_actual = pnlSheetTotalCost.actual;
  }

  // Blended ROAS (added 2026-09-07) — this KPI tile previously had NO
  // live-sync path at all, unlike every other Section 1 tile: it stayed
  // frozen at the embedded P&L-sheet snapshot even for the CURRENT month.
  // See the big comment on fetchPnlSheetMarketingSpend in
  // src/googlesheets.js for the full rationale (there's no single "Blended
  // ROAS"/"Marketing Spend" row to read directly — it's Gross Sales ÷ a sum
  // of 15 specific cost lines, same formula build_dashboard_data.py
  // originally hand-computed once for the snapshot). The frontend
  // (mergeLiveIntoMonthData, same derivedRatios branch as % Discount Ratio/
  // % Returns Ratio) divides live.kpis.gross_sales (already live) by this
  // figure to get the actual live Blended ROAS.
  if (pnlSheetMarketingSpend && !pnlSheetMarketingSpend.no_data) {
    result.kpis.blended_marketing_spend = pnlSheetMarketingSpend.actual;
  }

  const tiktokShop = await tiktokShopPromise;
  if (tiktokShop) result.tiktok_shop = tiktokShop;
  // Sources that came back empty (an outage at sync time) — a closed month
  // stored like this is re-pulled later instead of kept forever (2026-10-29
  // code review; see src/month-cache.js).
  const partial = [];
  if (!result.channels) partial.push('channels');
  // The P&L sheet only has 2026 columns (src/googlesheets.js reads "Mon-26"),
  // so other years have nothing to wait for — flagging them re-pulled every
  // 2025 month once a day, forever (2026-11-05 code check).
  if (!pnlSheetOtherCosts && start.slice(0, 4) === '2026') partial.push('pnl_sheet');
  // 2026-11-05 code check: these outages used to be stored as complete —
  // Triple Whale down (channels then came from the P&L sheet alone), the
  // TikTok Shop block missing, or the voided orders (Discounts total) missing.
  if (process.env.TRIPLEWHALE_API_KEY && channelPerformance === null) partial.push('triple_whale');
  if (site === 'com' && process.env.TRIPLEWHALE_API_KEY && !tiktokShop) partial.push('tiktok_shop');
  if (voidedOrders === null) partial.push('voided_orders');
  if (partial.length) result.partial_sources = partial;
  const slow = Object.entries(timing.parts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, ms]) => `${k} ${(ms / 1000).toFixed(1)}s`).join(', ');
  console.log(`sync timing site=${site} ${start}..${end}: total ${((Date.now() - timing.t0) / 1000).toFixed(1)}s — slowest: ${slow}`);
  return result;
}

// Names of the buildDataResponse Promise.all results, in order (for timing).
const SYNC_PARTS = ['orders', 'yoyOrders', 'momOrders', 'currentReversals', 'yoyReversals', 'momReversals', 'currentCogs', 'yoyCogs', 'momCogs', 'topReturns', 'ytdTopReturns', 'currentCountryResult', 'yoyCountryResult', 'momCountryResult', 'currentSalesSummary', 'yoySalesSummary', 'momSalesSummary', 'currentAcquisition', 'yoyAcquisition', 'momAcquisition', 'retailPrices', 'channelPerformance', 'pnlSheetChannels', 'pnlSheetOtherCosts', 'pnlSheetTotalCost', 'pnlSheetTotalCostMom', 'pnlSheetMarketingSpend', 'pnlSheetMarketingSpendMom', 'pnlSheetShopPpc', 'pnlSheetRtbHouse'];
// Wraps each promise so its time-to-settle is recorded under its name.
function timeParts(timing, names, promises) {
  return promises.map((p, i) => {
    const t = Date.now();
    const done = () => { timing.parts[names[i] || ('part' + i)] = Date.now() - t; };
    return Promise.resolve(p).then((v) => { done(); return v; }, (e) => { done(); throw e; });
  });
}

// Combines Section 4 channel data from Triple Whale and the P&L Google
// Sheet into one array, keyed by the dashboard-facing `label` both sources
// already use (see CHANNEL_MAP in src/triplewhale.js and CHANNEL_ROWS in
// src/googlesheets.js). Triple Whale wins whenever it actually has data for
// a label — it's live for any date range, while the sheet is only as fresh
// as the last manual/skill update — the sheet only fills in a label Triple
// Whale left as `no_data: true` or never mentioned at all. Returns null
// only when there's truly nothing from either source, so callers can keep
// their existing "omit `channels` if falsy" behavior unchanged.
// First day RTB House replaced Criteo (see CHANNEL_MAP in src/triplewhale.js).
const RTB_HOUSE_FROM = '2026-10-01';

function mergeChannelSources(twChannels, sheetChannels) {
  if (!twChannels && !sheetChannels) return null;
  const byLabel = new Map();
  (twChannels || []).forEach((c) => byLabel.set(c.label, c));
  (sheetChannels || []).forEach((c) => {
    const existing = byLabel.get(c.label);
    if (!existing || existing.no_data) byLabel.set(c.label, c);
  });
  const merged = Array.from(byLabel.values());
  return merged.length ? merged : null;
}

// Added 2026-08-24 per Tomer's request ("Top 15 selling products, the YOY
// and MOM does not pulling data" on the live Sync path); generalized the
// same day to also serve the Sales by Country YoY/MoM fix (was named
// attachProductChange, keyed only on `title` — renamed/parameterized rather
// than duplicated, since the country version is identical except for which
// field identifies a matching row). Matches each current-period row (product
// or country) to the SAME `key` value in a comparison period's list and
// computes a gross-sales % change, same formula as the store-wide
// pctChange() above. A row with no match in the comparison period (a
// brand-new product/a country with zero orders that period, or a renamed
// product) gets `null` for this field rather than a misleading number —
// matching is by exact string equality, there's no stable ID carried through
// aggregate() or fetchCountryBreakdown for either dimension.
function attachChangeByKey(currentRows, comparisonRows, key, field) {
  const comparisonByKey = new Map(
    (comparisonRows || []).map((r) => [r[key], r.gross_sales])
  );
  return currentRows.map((r) => ({
    ...r,
    [field]: pctChange(r.gross_sales, comparisonByKey.get(r[key])),
  }));
}

// Overrides an aggregate() result's gross_sales/discounts_total/orders with
// Shopify's own authoritative "FROM sales" ShopifyQL totals (see
// fetchSalesSummary in src/shopify.js for the full rationale — this replaces
// the earlier approach of reconstructing these 3 figures by including/
// excluding individual orders via search-query filters, which produced a
// wrong-direction fix twice in one day on 2026-08-25). net_sales is NOT
// pulled directly here — it's still derived downstream by
// applySalesReversals() from these corrected gross_sales/discounts_total
// values plus the separately-sourced sales_reversals figure, so there's
// exactly one source of truth per figure and the on-page arithmetic (Gross
// Sales - Discounts - Returns = Net Sales) can never disagree with itself.
//
// Section 6's per-tag discount breakdown and its Total row denominator
// (discounts_total_gross/discounts_total_abs, both read by the frontend) are
// rescaled against the new authoritative discounts_total so Section 1's
// Discounts tile and Section 6's own percentages stay consistent with each
// other — otherwise Section 6's tag rows (still built from aggregate()'s
// order-derived total) would sum to a slightly different total than what
// Section 1 now shows.
//
// Deliberately NOT touched here: top_products, by_country (already
// overridden separately by fetchCountryBreakdown), units_sold,
// units_returned — `FROM sales` has no per-order/per-product dimension to
// replace those with; they still come from the Orders API via aggregate().
function applySalesSummary(aggResult, summary) {
  const { kpis, discounts } = aggResult;
  const newDiscountsTotal = summary.discounts_total;
  const rescaledDiscounts = discounts.map((d) => ({
    ...d,
    pct_of_total_discounts: newDiscountsTotal ? d.discount_value / newDiscountsTotal : null,
  }));
  return {
    ...aggResult,
    kpis: {
      ...kpis,
      gross_sales: summary.gross_sales,
      discounts_total: newDiscountsTotal,
      orders: summary.orders,
      shopify_aov: summary.average_order_value,
      // Same basis as the figures above: Shopify's report includes voided orders.
      ...(summary.units_ordered != null && summary.units_ordered > 0 ? { units_sold: summary.units_ordered } : {}),
    },
    discounts: rescaledDiscounts,
    discounts_total_gross: summary.gross_sales,
    discounts_total_abs: newDiscountsTotal,
    discounts_total_orders: summary.orders,
  };
}

// Overrides an aggregate() result's returns_total with Shopify's own
// sales_reversals figure (see fetchSalesReversals in src/shopify.js), and
// recomputes the two KPIs that are derived from it: net_sales and
// average_order_value. units_returned is left as aggregate() computed it
// (order-created-date based) — Tomer's request was specifically about the
// Returns dollar figure, and Shopify's ShopifyQL sales_reversals metric
// doesn't expose a units figure to replace it with.
function applySalesReversals(aggResult, reversals) {
  // fetchSalesReversals returns { value, units } since 2026-10-29 (units =
  // ShopifyQL quantity_returned, by refund date — replaces aggregate()'s
  // order-created-date count, which skewed Units Returned YoY).
  const salesReversals = reversals && typeof reversals === 'object' ? reversals.value : reversals;
  if (reversals && typeof reversals === 'object' && reversals.units !== null && reversals.units !== undefined) {
    aggResult = { ...aggResult, kpis: { ...aggResult.kpis, units_returned: reversals.units } };
  }
  const { kpis } = aggResult;
  const netSales = kpis.gross_sales - kpis.discounts_total - salesReversals;
  // AOV = Shopify's own average_order_value (2026-10-19, Tomer: "you should
  // take Shopify data for AOV"): (gross sales − discounts) ÷ orders, returns
  // not taken off. Same formula as a fallback if Shopify didn't return it.
  const aov = kpis.shopify_aov != null ? kpis.shopify_aov
    : (kpis.orders ? (kpis.gross_sales - kpis.discounts_total) / kpis.orders : 0);
  return {
    ...aggResult,
    kpis: {
      ...kpis,
      returns_total: salesReversals,
      net_sales: netSales,
      average_order_value: aov,
      aov_basis: 'shopify',
    },
  };
}

// Attentive revenue from Triple Whale (2026-10-20 — see attentiveRevenueKeys
// in src/triplewhale.js). Applied to every /api/data and /api/sync response
// AFTER the closed-month cache, so months cached before this change pick it
// up too and the cache itself keeps the P&L sheet's figures. Only the rows
// Triple Whale can split get its revenue (revenue_source 'triple_whale',
// revenue_sheet keeps the sheet's figure); spend and goals stay on the sheet.
// The split is one small SQL query per site and period, cached in memory.
const attentiveSplitCache = new BoundedMap(40);
function getAttentiveSplitCached(site, start, end) {
  const key = [site, start, end].join('|');
  const hit = attentiveSplitCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.promise;
  const promise = fetchAttentiveSplit(site, start, end).catch((err) => {
    console.error(`attentive split (site=${site} ${start}..${end}) failed:`, err.message);
    return null;
  });
  const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
  attentiveSplitCache.set(key, { promise, expires: Date.now() + (ended ? 6 * 3600 : 10 * 60) * 1000 });
  promise.then((v) => { if (!v) attentiveSplitCache.delete(key); });
  if (attentiveSplitCache.size > 500) attentiveSplitCache.delete(attentiveSplitCache.keys().next().value);
  return promise;
}
// Closed months = the P&L sheet (2026-11-22, Tomer: "the numbers should be
// equal and the sources should be the same"; he chose "Sheet for closed
// months"). For a whole calendar month that has ended, every Marketing &
// Sales Channel row's revenue and spend and every Other Costs line are the
// sheet's Actual figures (fetchPnlSheetMonthActuals), so Section 4 — Organic
// included — and Other Costs equal the sheet exactly. The current month stays
// live. Applied last, on every response (stored months too).
async function applyPnlClosedMonth(payload, site, start, end) {
  try {
    if (!payload || !['com', 'eu', 'il'].includes(site)) return payload;
    if (!/^\d{4}-\d{2}-01$/.test(String(start)) || !/^\d{4}-\d{2}-01$/.test(String(end))) return payload;
    const next = new Date(`${start}T00:00:00Z`);
    next.setUTCMonth(next.getUTCMonth() + 1);
    if (next.toISOString().slice(0, 10) !== end || end > new Date().toISOString().slice(0, 10)) return payload;
    const s = await fetchPnlSheetMonthActuals(site, start);
    if (!s) return payload;
    const list = Array.isArray(payload.channels) ? payload.channels.slice() : [];
    Object.entries(s.channels).forEach(([label, v]) => {
      const i = list.findIndex((c) => c.label === label);
      if (i === -1 && !v.revenue && !v.spend) return;
      const base = i === -1 ? { label } : list[i];
      const row = {
        ...base,
        no_data: false,
        revenue_actual: v.revenue !== null ? v.revenue : (base.no_data ? 0 : base.revenue_actual || 0),
        spend_actual: v.spend !== null ? v.spend : (base.no_data ? 0 : base.spend_actual || 0),
        revenue_live: base.no_data ? null : base.revenue_actual,
        spend_live: base.no_data ? null : base.spend_actual,
        revenue_source: v.revenue !== null ? 'pnl_sheet' : base.revenue_source,
        spend_source: v.spend !== null ? 'pnl_sheet' : base.spend_source,
        closed_sheet: true,
      };
      if (i === -1) list.push(row); else list[i] = row;
    });
    return {
      ...payload,
      channels: list,
      other_costs: s.other_costs.some((o) => !o.no_data) ? s.other_costs : payload.other_costs,
      pnl_closed: { month: start.slice(0, 7), gross: s.gross, product_cost: s.product_cost, total_cost: s.total_cost, updated: s.updated },
    };
  } catch (err) {
    console.error(`applyPnlClosedMonth (site=${site}) failed:`, err.message);
    return payload;
  }
}
// Attentive costs from Attentive itself (2026-11-22 — see fetchAttentiveCosts
// in src/googlesheets.js): the 4 Attentive rows' spend comes from the daily
// Attentive feed instead of the P&L sheet, for whole-month periods the feed
// covers. Applied on every response, like the revenue below.
async function applyAttentiveCost(payload, site, start, end) {
  try {
    if (!payload || !Array.isArray(payload.channels) || !['com', 'eu', 'il'].includes(site)) return payload;
    const feed = await fetchAttentiveCosts(site, start, end);
    if (!feed) return payload;
    const channels = payload.channels.map((c) => {
      if (!(c.label in feed.costs)) return c;
      const v = feed.costs[c.label];
      if (c.no_data && !v) return c;
      return { ...c, no_data: false, revenue_actual: c.no_data ? 0 : c.revenue_actual, spend_actual: v, spend_sheet: c.no_data ? null : c.spend_actual, spend_source: 'attentive', spend_through: feed.through };
    });
    return { ...payload, channels };
  } catch (err) {
    console.error(`applyAttentiveCost (site=${site}) failed:`, err.message);
    return payload;
  }
}
async function applyAttentiveRevenue(payload, site, start, end) {
  try {
    if (!payload || !Array.isArray(payload.channels) || !['com', 'eu', 'il'].includes(site)) return payload;
    if (!US_STATES_DATE.test(start || '') || !US_STATES_DATE.test(end || '')) return payload;
    if (site === 'il') return payload; // ND.IL keeps the sheet (see attentiveRevenueKeys)
    const split = await getAttentiveSplitCached(site, start, end);
    const keys = attentiveRevenueKeys(site, split);
    if (!keys.length) return payload;
    const channels = payload.channels.map((c) => {
      const k = ATTENTIVE_LABEL_KEYS[c.label];
      if (!k || !keys.includes(k)) return c;
      // A row the sheet leaves empty (no_data, e.g. ND.EU SMS Campaign in
      // Sep 2026) still gets Triple Whale's revenue when there is some.
      if (c.no_data && !split[k].revenue) return c;
      const sheet = c.revenue_source === 'triple_whale' ? c.revenue_sheet : (c.no_data ? null : c.revenue_actual);
      return { ...c, no_data: false, spend_actual: c.spend_actual || 0, revenue_actual: split[k].revenue, revenue_sheet: sheet, revenue_source: 'triple_whale', attentive_orders: split[k].orders };
    });
    return { ...payload, channels };
  } catch (err) {
    console.error(`applyAttentiveRevenue (site=${site}) failed:`, err.message);
    return payload;
  }
}

// TikTok discounts split by who paid (2026-11-15, Tomer: "yes split the
// TikTok discount"). The Discounts Breakdown's "TikTok seller discounts" item
// holds every non-sample discount on TikTok orders in Shopify — ND's seller
// discounts AND TikTok's platform vouchers, which Shopify receives as one
// discount. TikTok's own order data (fetchDiscountFunding) says how much of
// each the period had; the item is split in that proportion into "TikTok
// seller discounts (ND pays)" and "TikTok platform discounts (TikTok pays)".
// Orders and gross follow TikTok's share of orders / product price with each
// kind of discount. The bucket and the Total don't change. Applied on every
// response (closed months from the month cache too); if TikTok's data isn't
// back within FUNDING_WAIT_MS the line stays whole, labelled as both.
// Months stored while the "Evergreen Discounts Tags" sheet couldn't be read
// were split with the built-in copy of the tags (sale_tags_source
// 'built-in'), so the page said "the sheet couldn't be read". Once the sheet
// reads again and its sales / bundles are exactly the copy's, those months'
// numbers are what the sheet gives — they're marked as from the sheet
// (2026-11-15 QA, after the sheet was shared). If the sheet has changed, the
// label stays and the log says which store to re-sync.
const tagSig = (t) => t ? JSON.stringify([(t.sales || []).map((x) => x.tag), (t.bundles || []).map((x) => x.tag)]) : '';
async function applySaleTagsSource(payload, site) {
  try {
    const sp = payload && payload.discount_split;
    if (!sp || sp.sale_tags_source !== 'built-in' || !DISCOUNT_TAGS_COPY[site]) return payload;
    const tags = await fetchDiscountTags(site).catch(() => null);
    if (!tags || tags.source !== 'sheet') return payload;
    if (tagSig(tags) !== tagSig(classifyDiscountTags(DISCOUNT_TAGS_COPY[site], 'built-in'))) {
      console.error(`discount-tags: the sheet's sales / bundles for site=${site} differ from the built-in copy — Sync the stored months to split them with the sheet`);
      return payload;
    }
    return { ...payload, discount_split: { ...sp, sale_tags_source: 'sheet' } };
  } catch (err) {
    return payload;
  }
}

const FUNDING_WAIT_MS = 25000;
const TT_COMBINED_LABEL = 'TikTok discounts (seller + platform)';
async function applyTikTokFunding(payload, site, start, end) {
  try {
    const sp = payload && payload.discount_split;
    if (!sp || !Array.isArray(sp.buckets) || site !== 'com') return payload;
    const bi = sp.buckets.findIndex((b) => Array.isArray(b.items) && b.items.some((i) => i.key === 'tiktok_seller'));
    if (bi < 0) return payload;
    const bucket = sp.buckets[bi];
    const ii = bucket.items.findIndex((i) => i.key === 'tiktok_seller');
    const item = bucket.items[ii];
    let f = null;
    if (Math.abs(item.discount_value || 0) >= 0.005 && US_STATES_DATE.test(start || '') && US_STATES_DATE.test(end || '')) {
      const pending = fetchDiscountFunding(start, end).catch((err) => { console.error(`tiktok funding ${start}..${end} failed:`, err.message); return null; });
      f = await Promise.race([pending, new Promise((r) => setTimeout(() => r('timeout'), FUNDING_WAIT_MS))]);
    }
    const ok = f && f !== 'timeout' && (f.seller + f.platform) > 0;
    let items;
    if (!ok) {
      items = bucket.items.map((i, k) => (k === ii ? { ...i, label: TT_COMBINED_LABEL } : i));
    } else {
      const share = f.seller / (f.seller + f.platform);
      const part = (sh, oSh, gSh) => ({
        discount_value: (item.discount_value || 0) * sh,
        order_value: typeof item.order_value === 'number' ? item.order_value * sh : undefined,
        orders: Math.round((item.orders || 0) * oSh),
        discounted_gross: typeof item.discounted_gross === 'number' ? item.discounted_gross * gSh : item.discounted_gross,
        orders_gross: typeof item.orders_gross === 'number' ? item.orders_gross * gSh : item.orders_gross,
      });
      const oS = f.any_orders ? f.seller_orders / f.any_orders : share, oP = f.any_orders ? f.platform_orders / f.any_orders : 1 - share;
      const gS = f.any_original ? f.seller_original / f.any_original : share, gP = f.any_original ? f.platform_original / f.any_original : 1 - share;
      const seller = { ...item, ...part(share, oS, gS), label: 'TikTok seller discounts (ND pays)' };
      const platform = { ...item, ...part(1 - share, oP, gP), key: 'tiktok_platform', label: 'TikTok platform discounts (TikTok pays)' };
      let gap = null; // [price line, cancelled line]
      // 2026-11-19 (Tomer: "for TikTok platform discounts (TikTok pays) change
      // for all the tiktok orders from seller central, summarize all SKU
      // platform discount without cancel orders"): the platform line is
      // TikTok's own total — every order's platform discount (the sum of its
      // SKUs'), cancelled orders left out — and its orders are the orders that
      // had one. The seller line is the rest of Shopify's TikTok discount, so
      // the two still add up to it.
      if (typeof f.platform_live === 'number') {
        const total = item.discount_value || 0;
        const pv = Math.min(Math.max(0, f.platform_live), Math.max(0, total));
        platform.discount_value = pv;
        platform.order_value = pv;
        platform.orders = f.platform_live_orders;
        platform.source = 'seller_center_skus_no_cancelled';
        seller.discount_value = total - pv;
        if (typeof item.order_value === 'number') seller.order_value = item.order_value - pv;
        // 2026-11-22 (Tomer chose "option 2"): the seller line is TikTok's own
        // seller discount (every non-cancelled order's, from Seller Center)
        // instead of the rest of Shopify's figure. What Shopify has on top of
        // TikTok's two figures (cancelled orders' discounts, retail-price
        // valuation) gets its own line, so the bucket and the Total still
        // equal Shopify's discounts.
        if (typeof f.seller_live === 'number') {
          const sv = Math.min(Math.max(0, f.seller_live), Math.max(0, total - pv));
          seller.discount_value = sv;
          seller.order_value = sv;
          seller.orders = f.seller_live_orders;
          seller.source = 'seller_center_no_cancelled';
          const gapV = total - pv - sv;
          // 2026-11-23 (Tomer: "yes" to splitting the gap; matched order by
          // order with /api/diag/tiktok-discount-gap — Nov 1–22: $34,170 on
          // 1,664 orders where TikTok's listing price was below Shopify's
          // price, $6,253 on 284 cancelled orders, −$496 time-zone dating,
          // $150 retail valuation): two lines instead of one gap line.
          //  - "Cancelled TikTok orders": the discounts on TikTok orders
          //    cancelled in Shopify (aggregate tiktok_cancelled); TikTok's own
          //    figures leave cancelled orders out. Months stored before it:
          //    TikTok's cancelled-order discounts instead.
          //  - "TikTok product price discounts (ND pays)": the rest — the
          //    TikTok listing price below the Shopify price, which Shopify
          //    books as discount and TikTok's seller / platform figures don't
          //    include.
          if (Math.abs(gapV) >= 0.5) {
            const tc = sp.tiktok_cancelled;
            const ttCanc = Math.max(0, (f.seller || 0) - (f.seller_live || 0)) + Math.max(0, (f.platform || 0) - (f.platform_live || 0));
            const cv = Math.max(0, Math.min(gapV, tc && typeof tc.discount_value === 'number' ? tc.discount_value : ttCanc));
            const prV = gapV - cv;
            gap = [];
            if (Math.abs(prV) >= 0.5) gap.push({ key: 'tiktok_price', label: 'TikTok product price discounts (ND pays)', discount_value: prV, order_value: prV, orders: null, discounted_gross: null, orders_gross: null });
            if (cv >= 0.5) gap.push({ key: 'tiktok_cancelled', label: 'Cancelled TikTok orders', discount_value: cv, order_value: cv, orders: tc && typeof tc.orders === 'number' ? tc.orders : f.cancelled_orders, discounted_gross: null, orders_gross: null, source: tc ? 'shopify_cancelled' : 'tiktok_cancelled' });
          }
        }
      }
      // Orders with a platform voucher only (no seller discount) — 2026-11-16,
      // Tomer: the Discounts Breakdown leaves the platform discounts out, so
      // these orders (and their gross) come off the Regular bucket and Total.
      const oOnly = f.any_orders ? Math.max(0, f.any_orders - (f.seller_orders || 0)) / f.any_orders : 1 - share;
      const gOnly = f.any_original ? Math.max(0, f.any_original - (f.seller_original || 0)) / f.any_original : 1 - share;
      platform.only_orders = Math.round((item.orders || 0) * oOnly);
      platform.only_orders_gross = typeof item.orders_gross === 'number' ? item.orders_gross * gOnly : null;
      platform.only_discounted_gross = typeof item.discounted_gross === 'number' ? item.discounted_gross * gOnly : null;
      items = bucket.items.slice(0, ii).concat([seller].concat(gap || [], [platform]), bucket.items.slice(ii + 1));
    }
    const buckets = sp.buckets.map((b, k) => (k === bi ? { ...b, items } : b));
    const funding = ok ? { source: 'tiktok_orders', seller: f.seller, platform: f.platform, platform_live: f.platform_live, seller_live: f.seller_live, cancelled_orders: f.cancelled_orders, orders: f.orders } : { source: f === 'timeout' ? 'pending' : 'unavailable' };
    return { ...payload, discount_split: { ...sp, buckets, tiktok_funding: funding } };
  } catch (err) {
    console.error(`applyTikTokFunding (site=${site}) failed:`, err.message);
    return payload;
  }
}

// GET /api/data?site=com&start=2026-08-01&end=2026-08-21&compare=yoy,mom
// Optional &refresh=1 forces a fresh Shopify pull for a closed month instead
// of the cached copy (see src/month-cache.js — added 2026-10-04 so a month
// that just ended is never left empty and doesn't take ~100s on every load).
app.get('/api/data', async (req, res) => {
  const compare = String(req.query.compare || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  // orders=fresh (2026-11-25): ignore the stored per-day orders (src/order-day-cache.js)
  // for this request — a full manual re-pull straight from Shopify.
  const run = req.query.orders === 'fresh' ? withFreshOrders : (fn) => fn();
  try {
    const { payload, cache, fetchedAt } = await run(() => getWithMonthCache(
      { site: req.query.site, start: req.query.start, end: req.query.end, compare, refresh },
      () => buildDataResponse({ ...req.query, compare })
    ));
    res.set('X-Month-Cache', cache);
    if (fetchedAt) res.set('X-Month-Cache-Fetched-At', new Date(fetchedAt).toISOString());
    const out = await applySaleTagsSource(await applyTikTokFunding(await applyAttentiveCost(await applyAttentiveRevenue(payload, req.query.site, req.query.start, req.query.end), req.query.site, req.query.start, req.query.end), req.query.site, req.query.start, req.query.end), req.query.site);
    // live=1 (2026-11-25, P&L sheet feed): the dashboard's own figures even for
    // a closed month — the feed writes them INTO the sheet, so reading the
    // sheet back here would only copy the sheet onto itself.
    res.json(req.query.live === '1' ? out : await applyPnlClosedMonth(out, req.query.site, req.query.start, req.query.end));
  } catch (err) {
    console.error(err);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// POST /api/sync — same thing, POST-shaped for the dashboard's "Sync" button
// (body: { site, start, end, compare: ["yoy","mom"] }).
app.post('/api/sync', async (req, res) => {
  const { site, start, end, compare = [] } = req.body || {};
  try {
    const result = await buildDataResponse({ site, start, end, compare });
    res.json(await applyPnlClosedMonth(await applySaleTagsSource(await applyTikTokFunding(await applyAttentiveCost(await applyAttentiveRevenue(result, site, start, end), site, start, end), site, start, end), site), site, start, end));
  } catch (err) {
    console.error(err);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// --- Section 8 (Yotpo Loyalty) — added 2026-09-06 ---
//
// See src/yotpo.js's file header for the full architecture rationale.
// Short version: Yotpo has no bulk reporting API, so instead Yotpo pushes
// us webhook events in real time and we accumulate them in our own
// Postgres database — these 2 routes are the receiving end (Yotpo calling
// us) and the reading end (the dashboard calling us), same request/response
// shape conventions as every other route in this file.
//
// POST /api/yotpo/webhook/:site?token=<YOTPO_WEBHOOK_SECRET>
//
// The `token` query param is NOT part of Yotpo's own auth — it's a shared
// secret WE chose (set as YOTPO_WEBHOOK_SECRET in Render's env vars) and
// baked into the callback URL when the webhook target is registered (see
// scripts/register-yotpo-webhooks.js), so a stranger who finds this URL
// can't feed garbage into the database. Always return 200 quickly (Yotpo
// will retry/disable a target that errors or times out repeatedly) even
// when the event couldn't be fully parsed — recordYotpoEvent() itself
// already never throws for a recognition miss, only for a genuine
// infrastructure problem (e.g. the database being unreachable), which is
// the one case worth surfacing as a real error.
app.post('/api/yotpo/webhook/:site', async (req, res) => {
  const site = req.params.site;
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(404).json({ error: `Unknown site "${site}"` });
  }
  // 2026-10-29 review: without the secret the route accepted anyone's events.
  const expected = process.env.YOTPO_WEBHOOK_SECRET;
  if (!expected) {
    console.error('yotpo webhook: YOTPO_WEBHOOK_SECRET is not set — delivery refused');
    return res.status(503).json({ error: 'Webhook secret not configured' });
  }
  if (req.query.token !== expected) {
    return res.status(403).json({ error: 'Invalid or missing token' });
  }
  try {
    const topic = req.body && req.body.topic;
    const r = await recordYotpoEvent(site, topic, req.body || {});
    res.json({ ok: true, duplicate: !!(r && r.duplicate) });
  } catch (err) {
    console.error(`yotpo webhook (site=${site}) failed:`, err.message);
    // 503 (2026-10-29 review; was 200): Yotpo retries the delivery instead of
    // the event being lost — safe now that repeats are de-duplicated.
    res.status(503).json({ ok: false, error: 'Temporarily unable to save the event' });
  }
});

// Net Sales by Yotpo tier (Section 8) — added 2026-09-06 per Tomer, only
// requested by the current-period fetch (include_revenue=1).
//
// 2026-10-08 (Tomer: "Yotpo Loyalty section not showing net sales"): a full
// month now takes 45–50 s to page through every Shopify order, past the old
// 25 s budget, so closed months always showed "—", and quarters / YTD were
// never computed (old 35-day cap). Now handled by src/yotpo-tier-revenue.js:
// each calendar month is computed once in the background and cached in
// Postgres, quarters / YTD are the sum of their months, and closed months
// are pre-computed at startup. The request waits up to
// YOTPO_TIER_REVENUE_WAIT_MS; if a month is still being computed the
// response carries revenue_pending and the dashboard asks again shortly.
const YOTPO_TIER_REVENUE_WAIT_MS = 15000;

// GET /api/pnl-goals?site=com — every 2026 month's goals from the site's P&L
// sheet tab (added 2026-10-12 per Tomer, who chose to read goals live
// instead of the copies built into index.html). See fetchPnlSheetGoals in
// src/googlesheets.js for the shape. Cached there for 5 minutes.
app.get('/api/pnl-goals', async (req, res) => {
  const { site } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  try {
    const goals = await fetchPnlSheetGoals(site);
    if (!goals) return res.status(502).json({ error: 'Could not read the P&L sheet (is it still shared as "Anyone with the link"?)' });
    res.set('Cache-Control', 'no-store');
    res.json(goals);
  } catch (err) {
    console.error(`pnl-goals (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/channels-change?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=]
// Section 4 (Marketing & Sales Channel Performance) YoY / MoM (QoQ) for
// Spend, Revenue and ROAS, plus AOV — added 2026-10-08 per Tomer ("add MOM
// YOY, and AOV"; he chose YoY/MoM on Revenue, Spend and ROAS). Triple Whale
// channels only (fetchChannelPerformance, same SQL / CV choice as the
// section itself, now also returning orders on the same basis as revenue).
// Channels that come from the P&L sheet aren't in Triple Whale, so the
// dashboard handles those itself. Returns { channels: { label: { cur, yoy,
// prev } } } with { spend, revenue, orders } each (null if not requested
// or Triple Whale has no row), plus collabs: { cur, yoy, prev } (Collabs
// creator-code orders, added 2026-10-08). Cached like /api/us-states.
const channelsChangeCache = new BoundedMap(40);
const channelsChangeInFlight = new Map();
const CHANNELS_KV = 'channels_change_v2';
const channelsChangeTtlMs = (end) => (new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now() ? 6 * 3600 : 15 * 60) * 1000;
// Builds one channels-change payload (no caching here; see getChannelsChange).
// `missing` = a comparison that was asked for failed, so it isn't kept.
async function buildChannelsChange({ site, start, end, yoy_start, yoy_end, prev_start, prev_end }) {
  // Started alongside the rest (used for the profitability columns below).
  const refundsP = fetchChannelRefunds(site, start, end).catch(() => null);
  const [cur, yoy, prev] = await Promise.all([
    fetchChannelPerformance(site, start, end),
    yoy_start ? fetchChannelPerformance(site, yoy_start, yoy_end) : Promise.resolve(null),
    prev_start ? fetchChannelPerformance(site, prev_start, prev_end) : Promise.resolve(null),
  ]);
  if (!cur) { const e = new Error('Triple Whale returned no data (check TRIPLEWHALE_API_KEY / logs)'); e.status = 502; throw e; }
  const pick = (list, label) => {
    const r = list && list.find((x) => x.label === label);
    return r && !r.no_data ? { spend: r.spend_actual || 0, revenue: r.revenue_actual || 0, orders: r.orders || 0 } : null;
  };
  const channels = {};
  cur.forEach((c) => {
    if (c.no_data) return;
    channels[c.label] = { cur: pick(cur, c.label), yoy: yoy ? pick(yoy, c.label) : null, prev: prev ? pick(prev, c.label) : null, cv_source: c.cv_source };
  });
  // ChatGPT Ads (2026-12-23): revenue and orders are the Orichi pixel's marked
  // orders, for the current period and both comparisons, so the changes compare
  // Orichi with Orichi; spend stays Triple Whale's. A period with no marked
  // orders has no comparison (null). Skipped when the current period has none.
  const cgFor = (s, e) => fetchChatgptAdsRevenue(site, s, e).catch((err) => {
    console.error(`channels-change chatgpt (site=${site} ${s}..${e}) failed:`, err.message);
    return null;
  });
  const [cgCur, cgYoy, cgPrev] = await Promise.all([
    cgFor(start, end),
    yoy_start ? cgFor(yoy_start, yoy_end) : Promise.resolve(null),
    prev_start ? cgFor(prev_start, prev_end) : Promise.resolve(null),
  ]);
  if (cgCur && cgCur.orders > 0) {
    const on = (cg, tw) => (cg && cg.orders > 0 ? { spend: tw ? tw.spend : 0, revenue: cg.revenue, orders: cg.orders } : null);
    const base = channels['ChatGPT Ads'] || { cur: null, yoy: null, prev: null, cv_source: 'channel' };
    channels['ChatGPT Ads'] = { cur: on(cgCur, base.cur), yoy: yoy ? on(cgYoy, base.yoy) : null, prev: prev ? on(cgPrev, base.prev) : null, cv_source: base.cv_source };
  }
  // Collabs Affiliate comes from the P&L sheet (no order count there), so
  // its Avg order uses the orders that used a Collabs creator code (see
  // fetchCollabsCodeSales). Never fails the request: until the store's
  // token carries read_discounts this is null and the cell shows "—".
  const collabsFor = (s, e) => fetchCollabsCodeSales(site, s, e).catch((err) => {
    console.error(`channels-change collabs (site=${site} ${s}..${e}) failed:`, err.message);
    return null;
  });
  const [collabsCur, collabsYoy, collabsPrev] = await Promise.all([
    collabsFor(start, end),
    yoy_start ? collabsFor(yoy_start, yoy_end) : Promise.resolve(null),
    prev_start ? collabsFor(prev_start, prev_end) : Promise.resolve(null),
  ]);
  const collabs = { cur: collabsCur, yoy: collabsYoy, prev: collabsPrev };
  // Attentive's 4 channels (journeys / campaigns × SMS / Email) from Triple
  // Whale's order UTM tags, for the Attentive rows' Avg order (2026-10-20 —
  // see fetchAttentiveSplit). Current period only; null if it fails.
  // Revenue YoY / MoM for the rows that take Triple Whale revenue: the same
  // split for the comparison periods; revenue_keys = which rows those are.
  const [attentive, attentiveYoy, attentivePrev] = await Promise.all([
    getAttentiveSplitCached(site, start, end),
    yoy_start ? getAttentiveSplitCached(site, yoy_start, yoy_end) : Promise.resolve(null),
    prev_start ? getAttentiveSplitCached(site, prev_start, prev_end) : Promise.resolve(null),
  ]);
  // Copies — the split objects are shared through the in-memory cache.
  const attSplit = (v) => v && { sms_journey: v.sms_journey, email_journey: v.email_journey, sms_campaign: v.sms_campaign, email_campaign: v.email_campaign, email_combined: v.email_combined };
  const attentiveOut = attentive && { ...attSplit(attentive), revenue_keys: attentiveRevenueKeys(site, attentive), yoy: attSplit(attentiveYoy), prev: attSplit(attentivePrev) };
  // Refunds by channel for the profitability columns (2026-11-16) — current
  // period only; null when Triple Whale fails (the page then uses the
  // store's return rate).
  const refunds = await refundsP;
  const payload = { site, start, end, has_yoy: !!yoy, has_prev: !!prev, channels, collabs, attentive: attentiveOut, refunds };
  // A comparison that was asked for and failed isn't cached (2026-11-05).
  const missing = (yoy_start && !yoy) || (prev_start && !prev);
  return { payload, missing };
}
// A saved copy is served at once (2026-11-30, Tomer: shorter loading time);
// past its expiry it is served and refreshed in the background. Memory first,
// then Postgres (src/kv-cache.js), then a live build.
function channelsChangeRefresh(key, params) {
  if (channelsChangeInFlight.has(key)) return channelsChangeInFlight.get(key);
  const p = buildChannelsChange(params).then(({ payload, missing }) => {
    if (!missing) {
      const ttl = channelsChangeTtlMs(params.end);
      channelsChangeCache.set(key, { payload, expires: Date.now() + ttl });
      if (channelsChangeCache.size > 500) channelsChangeCache.delete(channelsChangeCache.keys().next().value);
      writeKv(CHANNELS_KV, key, payload, ttl);
    }
    return payload;
  }).finally(() => channelsChangeInFlight.delete(key));
  channelsChangeInFlight.set(key, p);
  return p;
}
async function getChannelsChange(params) {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end } = params;
  const key = [site, start, end, yoy_start, yoy_end, prev_start, prev_end].join('|');
  const hit = channelsChangeCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.payload;
  const saved = await readKv(CHANNELS_KV, key);
  if (saved && saved.payload) {
    if (saved.expiresAt > Date.now()) {
      channelsChangeCache.set(key, { payload: saved.payload, expires: saved.expiresAt });
      return saved.payload;
    }
    channelsChangeRefresh(key, params).catch((err) => console.error(`channels-change refresh (${site} ${start}) failed:`, err.message));
    return saved.payload;
  }
  return channelsChangeRefresh(key, params);
}
app.get('/api/channels-change', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ok = (a, b) => US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '');
  if (!ok(start, end) || ((yoy_start || yoy_end) && !ok(yoy_start, yoy_end)) || ((prev_start || prev_end) && !ok(prev_start, prev_end))) {
    return res.status(400).json({ error: 'Invalid date range' });
  }
  try {
    res.json(await getChannelsChange({ site, start, end, yoy_start, yoy_end, prev_start, prev_end }));
  } catch (err) {
    console.error(`channels-change (site=${site}) failed:`, err.message);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /api/top-products?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=]
// Top 15 products by gross sales from Shopify's analytics for a whole period
// (added 2026-10-21 for Year to Date / quarters — see fetchTopProductsAnalytics
// in src/shopify.js), with each product's gross sales in the comparison
// periods (a longer list there, so a product outside last year's top 15 still
// matches) and the store's gross sales for % of total. Cached like
// /api/us-states.
const topProductsCache = new BoundedMap(40);
app.get('/api/top-products', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ok = (a, b) => US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '');
  if (!ok(start, end) || ((yoy_start || yoy_end) && !ok(yoy_start, yoy_end)) || ((prev_start || prev_end) && !ok(prev_start, prev_end))) {
    return res.status(400).json({ error: 'Invalid date range' });
  }
  const key = [site, start, end, yoy_start, yoy_end, prev_start, prev_end].join('|');
  const hit = topProductsCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const priorList = (s, e) => (s ? fetchTopProductsAnalytics(site, s, e, 500).catch((err) => {
      console.error(`top-products prior (site=${site} ${s}..${e}) failed:`, err.message);
      return null;
    }) : Promise.resolve(null));
    const [cur, summary, yoy, prev] = await Promise.all([
      fetchTopProductsAnalytics(site, start, end, 250), // 250 (2026-11-11): Top 10 + the full list behind "+"
      fetchSalesSummary(site, start, end).catch(() => null),
      priorList(yoy_start, yoy_end),
      priorList(prev_start, prev_end),
    ]);
    const byTitle = (list) => (list ? new Map(list.map((p) => [p.title, p.gross_sales])) : null);
    const yMap = byTitle(yoy), pMap = byTitle(prev);
    const products = cur.map((p) => ({
      ...p,
      yoy_gross: yMap ? (yMap.get(p.title) ?? 0) : null,
      prev_gross: pMap ? (pMap.get(p.title) ?? 0) : null,
    }));
    const payload = { site, start, end, source: 'shopify_analytics', total_gross: summary ? summary.gross_sales : null, products, has_yoy: !!yMap, has_prev: !!pMap };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    if (!((yoy_start && !yMap) || (prev_start && !pMap) || !summary)) topProductsCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (topProductsCache.size > 300) topProductsCache.delete(topProductsCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`top-products (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/bundle-products?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=]
// Bundle products (2026-11-16, Tomer: "create new section under best selling
// products section and add the bundles products to that section"; he chose
// products "bought with a bundle discount"). The Evergreen Discounts Tags
// sheet's bundle / set tags (HY-GLAM Collection Bundle, Natasha's
// Recommended Sets, Collection Bundles …): Shopify's sales report by product
// for the orders carrying one of those tags, keeping the lines whose discount
// is the bundle's own "-15%"-style discount (or titled bundle / set) — the
// same rule as the Discounts Breakdown's "Bundles & sets" (orders with a sale
// tag are left out — they're the sale's there too). Per product: gross
// sales, bundle discount, net sales, units, and gross sales in the comparison
// periods; per bundle (tag): the same totals. Cached like /api/top-products.
const BUNDLE_LINE_RE = /^\s*-?\s*\d+(\.\d+)?\s*%\s*(off)?\s*$|bundle|\bsets?\b/i;
const bundleProductsCache = new BoundedMap(40);
app.get('/api/bundle-products', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ok = (a, b) => US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '');
  if (!ok(start, end) || ((yoy_start || yoy_end) && !ok(yoy_start, yoy_end)) || ((prev_start || prev_end) && !ok(prev_start, prev_end))) {
    return res.status(400).json({ error: 'Invalid date range' });
  }
  const key = [site, start, end, yoy_start, yoy_end, prev_start, prev_end].join('|');
  const hit = bundleProductsCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const tagInfo = (await fetchDiscountTags(site).catch(() => null)) || classifyDiscountTags(DISCOUNT_TAGS_COPY[site] || [], 'built-in');
    const bundles = (tagInfo.bundles || []).filter((b) => b && b.tag);
    const tags = [...new Set(bundles.map((b) => b.tag))];
    // Orders with a sale tag are the sale's, as in the Discounts Breakdown.
    const saleTags = [...new Set((tagInfo.sales || []).map((x) => x.tag).filter(Boolean))];
    const keep = (rows) => (rows || []).filter((r) => BUNDLE_LINE_RE.test(r.discount_title || ''));
    const byProduct = (rows) => {
      const m = new Map();
      keep(rows).forEach((r) => {
        const a = m.get(r.title) || { title: r.title, gross_sales: 0, discounts: 0, net_sales: 0, units_sold: 0 };
        a.gross_sales += r.gross_sales; a.discounts += r.discounts; a.net_sales += r.net_sales; a.units_sold += r.units_sold;
        m.set(r.title, a);
      });
      return m;
    };
    const sumRows = (rows) => keep(rows).reduce((t, r) => ({ gross_sales: t.gross_sales + r.gross_sales, discounts: t.discounts + r.discounts, net_sales: t.net_sales + r.net_sales, units_sold: t.units_sold + r.units_sold }), { gross_sales: 0, discounts: 0, net_sales: 0, units_sold: 0 });
    const prior = (s, e) => (s && tags.length ? fetchSalesByProductForTags(site, s, e, tags, saleTags).catch((err) => {
      console.error(`bundle-products prior (site=${site} ${s}..${e}) failed:`, err.message);
      return null;
    }) : Promise.resolve(s ? [] : null));
    const [cur, summary, yoy, prev, perTag] = await Promise.all([
      tags.length ? fetchSalesByProductForTags(site, start, end, tags, saleTags) : Promise.resolve([]),
      fetchSalesSummary(site, start, end).catch(() => null),
      prior(yoy_start, yoy_end),
      prior(prev_start, prev_end),
      Promise.all(bundles.map((b) => fetchSalesByProductForTags(site, start, end, [b.tag], saleTags).then((rows) => ({ name: b.name, tag: b.tag, ...sumRows(rows) })).catch(() => ({ name: b.name, tag: b.tag, error: true })))),
    ]);
    const curMap = byProduct(cur);
    const yMap = yoy ? byProduct(yoy) : null, pMap = prev ? byProduct(prev) : null;
    const products = [...curMap.values()].sort((a, b) => b.gross_sales - a.gross_sales).map((p) => ({
      ...p,
      yoy_gross: yMap ? ((yMap.get(p.title) || {}).gross_sales || 0) : null,
      prev_gross: pMap ? ((pMap.get(p.title) || {}).gross_sales || 0) : null,
    }));
    const total = products.reduce((t, p) => ({ gross_sales: t.gross_sales + p.gross_sales, discounts: t.discounts + p.discounts, net_sales: t.net_sales + p.net_sales, units_sold: t.units_sold + p.units_sold }), { gross_sales: 0, discounts: 0, net_sales: 0, units_sold: 0 });
    const sumMap = (m) => (m ? [...m.values()].reduce((t, p) => t + p.gross_sales, 0) : null);
    const payload = {
      site, start, end, source: 'shopify_analytics', tags_source: tagInfo.source || null,
      bundles: perTag, products, total, total_gross: summary ? summary.gross_sales : null,
      yoy_total_gross: sumMap(yMap), prev_total_gross: sumMap(pMap), has_yoy: !!yMap, has_prev: !!pMap,
    };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    if (!((yoy_start && !yMap) || (prev_start && !pMap) || !summary || perTag.some((b) => b.error))) bundleProductsCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (bundleProductsCache.size > 300) bundleProductsCache.delete(bundleProductsCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`bundle-products (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/returns-change?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=]
// YoY / MoM (QoQ) for Section 3's Top 15 Return Products — added 2026-10-08
// per Tomer ("on the Top 15 Return Products sections add YOY and MOM").
// Return $ value (|sales_reversals|) per product for the selected range and
// each comparison range, from the same ShopifyQL query the section's own list
// uses (fetchTopReturnsByProduct), but for every product (LIMIT 1000) so the
// dashboard can match any row by title. Returns { products: { title:
// [current, yoy, prev] } } — null where that comparison wasn't requested.
// Cached like /api/us-states.
const returnsChangeCache = new BoundedMap(40);
// 2026-10-22: also returns `top` — the period's top 15 products by return
// value from the same Shopify pull (gross sales, return value, units
// returned, return ratio for the period and Jan 1 → period end), plus
// `returns_total` — used by Top 15 Return Products for Year to Date and
// quarters (Tomer: "כן תתקן את זה"), which used to merge only the months that
// had their own list (Aug–Oct). Optional ytd_start / ytd_end: the
// year-to-date range for the YTD ratio when the period isn't already YTD.
// GET /api/refund-split?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=][&ytd_start=&ytd_end=]
// Top 10 Return Products / Top 10 Refunded Products (2026-11-11, Tomer:
// "separate between refunds to returns"; split "By refund note" — see
// fetchRefundSplitByProduct in src/shopify.js). Every product with a return
// (or a refund) in the period, with its gross sales, $ value, units, the
// same figures for the YTD range (Return Ratio YTD) and the YoY / prior
// period values. Each range is read month by month; a closed month is kept
// 12 h, the month in progress 15 min.
const refundSliceCache = new BoundedMap(40); // site|start|end -> { at, ttl, promise }
function refundSplitSlice(site, start, end) {
  const key = [site, start, end].join('|');
  const hit = refundSliceCache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.promise;
  const closed = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
  const promise = fetchRefundSplitByProduct(site, start, end);
  refundSliceCache.set(key, { at: Date.now(), ttl: closed ? 12 * 3600000 : 15 * 60000, promise });
  promise.catch(() => refundSliceCache.delete(key));
  if (refundSliceCache.size > 600) refundSliceCache.delete(refundSliceCache.keys().next().value);
  return promise;
}
async function refundSplitRange(site, start, end) {
  const slices = [];
  let cur = start;
  while (cur < end) {
    const d = new Date(cur + 'T00:00:00Z');
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    slices.push([cur, next < end ? next : end]);
    cur = next;
  }
  const parts = [];
  for (let i = 0; i < slices.length; i += 3) {
    parts.push(...await Promise.all(slices.slice(i, i + 3).map(([a, b]) => refundSplitSlice(site, a, b))));
  }
  const out = { returns: {}, refunds: {}, totals: { returns: 0, refunds: 0 } };
  // ND.IL (2026-11-11): returns from Shopify Returns — see ilReturnSplit.
  if (parts.length && parts.every((p) => p.source === 'shopify_returns')) {
    out.source = 'shopify_returns';
    out.return_count = parts.reduce((t, p) => t + (p.return_count || 0), 0);
    out.exchange_count = parts.reduce((t, p) => t + (p.exchange_count || 0), 0);
  }
  parts.forEach((p) => ['returns', 'refunds'].forEach((k) => {
    out.totals[k] += p.totals[k];
    Object.entries(p[k]).forEach(([t, v]) => { const a = out[k][t] || (out[k][t] = { value: 0, units: 0 }); a.value += v.value; a.units += v.units; });
  }));
  return out;
}
const refundSplitCache = new BoundedMap(40);
app.get('/api/refund-split', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end, ytd_start, ytd_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ok = (a, b) => US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '') && a < b;
  const opt = (a, b) => !(a || b) || ok(a, b);
  if (!ok(start, end) || !opt(yoy_start, yoy_end) || !opt(prev_start, prev_end) || !opt(ytd_start, ytd_end)) return res.status(400).json({ error: 'Invalid date range' });
  const key = [site, start, end, yoy_start, prev_start, ytd_start, ytd_end].join('|');
  const hit = refundSplitCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const sameYtd = ytd_start === start && ytd_end === end;
    const [cur, yoy, prev, ytd, gross, ytdGross] = await Promise.all([
      refundSplitRange(site, start, end),
      yoy_start ? refundSplitRange(site, yoy_start, yoy_end) : null,
      prev_start ? refundSplitRange(site, prev_start, prev_end) : null,
      ytd_start && !sameYtd ? refundSplitRange(site, ytd_start, ytd_end) : null,
      fetchTopReturnsByProduct(site, start, end, 1000),
      ytd_start && !sameYtd ? fetchTopReturnsByProduct(site, ytd_start, ytd_end, 1000) : null,
    ]);
    const ytdSplit = sameYtd ? cur : ytd;
    const grossOf = new Map(gross.map((p) => [p.title, p.gross_sales]));
    const ytdGrossOf = sameYtd ? grossOf : (ytdGross ? new Map(ytdGross.map((p) => [p.title, p.gross_sales])) : null);
    const list = (kind) => Object.entries(cur[kind]).map(([title, v]) => ({
      title, value: v.value, units: v.units,
      gross_sales: grossOf.has(title) ? grossOf.get(title) : null,
      yoy_value: yoy ? ((yoy[kind][title] || {}).value || 0) : null,
      prev_value: prev ? ((prev[kind][title] || {}).value || 0) : null,
      ytd_value: ytdSplit ? ((ytdSplit[kind][title] || {}).value || 0) : null,
      ytd_gross: ytdGrossOf && ytdGrossOf.has(title) ? ytdGrossOf.get(title) : null,
    })).sort((a, b) => b.value - a.value);
    const payload = {
      site, start, end, rule: 'refund note mentions a return (rtn, RMA, swap, return, exchange) → return; any other refund → refund',
      has_yoy: !!yoy, has_prev: !!prev, has_ytd: !!ytdSplit,
      totals: cur.totals, yoy_totals: yoy ? yoy.totals : null, prev_totals: prev ? prev.totals : null,
      returns: list('returns'), refunds: list('refunds'),
      returns_source: cur.source || 'refund_notes', return_count: cur.return_count, exchange_count: cur.exchange_count,
    };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    refundSplitCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (refundSplitCache.size > 300) refundSplitCache.delete(refundSplitCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`refund-split (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/product-images?site=com — { images: { product title: small image
// URL } } for the product tables (UI pass 4, 2026-11-15). Cached 12 h; a
// failed pull is retried on the next request.
const productImagesCache = new BoundedMap(40); // site -> { at, payload }
app.get('/api/product-images', async (req, res) => {
  const { site } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const hit = productImagesCache.get(site);
  if (hit && Date.now() - hit.at < 12 * 3600 * 1000) { res.set('Cache-Control', 'public, max-age=3600'); return res.json(hit.payload); }
  try {
    const images = await fetchProductImages(site);
    const payload = { site, images };
    productImagesCache.set(site, { at: Date.now(), payload });
    res.set('Cache-Control', 'public, max-age=3600');
    res.json(payload);
  } catch (err) {
    console.error(`product-images (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/sales-trend?site=com&start=&end=&grain=day|month — Shopify's gross
// sales, net sales and orders per day / month for the trend charts under the
// Goal Tracker (UI pass 2, 2026-11-12). Cached 6 h for an ended range, 15 min
// otherwise.
const salesTrendCache = new BoundedMap(40);
app.get('/api/sales-trend', async (req, res) => {
  const { site, start, end } = req.query;
  const grain = req.query.grain === 'month' ? 'month' : 'day';
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  if (!US_STATES_DATE.test(start || '') || !US_STATES_DATE.test(end || '') || end <= start) return res.status(400).json({ error: 'Invalid date range' });
  const key = [site, start, end, grain].join('|');
  const hit = salesTrendCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const rows = await fetchSalesTimeseries(site, start, end, grain);
    const payload = { site, start, end, grain, rows };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    salesTrendCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (salesTrendCache.size > 400) salesTrendCache.delete(salesTrendCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`sales-trend (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/retention?site=com|eu|il|all&start=&end= — the Goal Tracker's
// Retention Rate (2026-11-16, see fetchRetention): customers of the 12 months
// before the period who bought again in it. All Sites adds the three stores'
// customers up (a customer of two stores counts in each). Cached 12 h for an
// ended range, 30 min otherwise.
const retentionCache = new BoundedMap(40);
const retentionPending = new Map();
app.get('/api/retention', async (req, res) => {
  const { site, start, end } = req.query;
  if (!['com', 'eu', 'il', 'all'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  if (!US_STATES_DATE.test(start || '') || !US_STATES_DATE.test(end || '') || end <= start) return res.status(400).json({ error: 'Invalid date range' });
  const one = (s) => {
    const key = [s, start, end].join('|');
    const hit = retentionCache.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.payload);
    if (retentionPending.has(key)) return retentionPending.get(key);
    const p = fetchRetention(s, start, end).then((payload) => {
      const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
      retentionCache.set(key, { payload, expires: Date.now() + (ended ? 12 * 3600 : 30 * 60) * 1000 });
      if (retentionCache.size > 400) retentionCache.delete(retentionCache.keys().next().value);
      return payload;
    }).finally(() => retentionPending.delete(key));
    retentionPending.set(key, p);
    return p;
  };
  try {
    const parts = await Promise.all((site === 'all' ? ['com', 'eu', 'il'] : [site]).map(one));
    const base = parts.reduce((a, p) => a + p.base_customers, 0), retained = parts.reduce((a, p) => a + p.retained, 0);
    res.json({ site, start, end, base_start: parts[0].base_start, base_customers: base, period_customers: parts.reduce((a, p) => a + p.period_customers, 0), retained, rate: base ? retained / base : null, sites: site === 'all' ? parts : undefined });
  } catch (err) {
    console.error(`retention (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/country-sessions?site=eu&start=&end= — sessions and completed
// checkouts by visitor country, for Sales by Country's Conversion Rate
// (2026-11-11). Cached 6 h for an ended range, 15 min otherwise.
const countrySessionsCache = new BoundedMap(40);
app.get('/api/country-sessions', async (req, res) => {
  const { site, start, end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  if (!US_STATES_DATE.test(start || '') || !US_STATES_DATE.test(end || '') || end <= start) return res.status(400).json({ error: 'Invalid date range' });
  const key = [site, start, end].join('|');
  const hit = countrySessionsCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    // 2026-11-11 (Tomer): Triple Whale's Conversion Rate (Pixel purchases ÷
    // Pixel sessions) by country instead of Shopify's sessions report.
    // `completed` keeps the field the page reads; it holds Triple Whale's orders.
    const tw = await fetchCountryConversion(site, start, end);
    const countries = tw.map((c) => ({ country: c.country, sessions: c.sessions, completed: c.orders }));
    const payload = { site, start, end, source: 'triple_whale', countries };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    countrySessionsCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (countrySessionsCache.size > 300) countrySessionsCache.delete(countrySessionsCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`country-sessions (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

app.get('/api/returns-change', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end, ytd_start, ytd_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ok = (a, b) => US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '');
  if (!ok(start, end) || ((yoy_start || yoy_end) && !ok(yoy_start, yoy_end)) || ((prev_start || prev_end) && !ok(prev_start, prev_end)) || ((ytd_start || ytd_end) && !ok(ytd_start, ytd_end))) {
    return res.status(400).json({ error: 'Invalid date range' });
  }
  const key = [site, start, end, yoy_start, yoy_end, prev_start, prev_end, ytd_start, ytd_end].join('|');
  const hit = returnsChangeCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const [cur, yoy, prev, ytd] = await Promise.all([
      fetchTopReturnsByProduct(site, start, end, 1000),
      yoy_start ? fetchTopReturnsByProduct(site, yoy_start, yoy_end, 1000) : Promise.resolve(null),
      prev_start ? fetchTopReturnsByProduct(site, prev_start, prev_end, 1000) : Promise.resolve(null),
      ytd_start ? fetchTopReturnsByProduct(site, ytd_start, ytd_end, 1000).catch(() => null) : Promise.resolve(null),
    ]);
    const toMap = (list) => (list ? new Map(list.map((r) => [r.title, r.return_value])) : null);
    const yoyMap = toMap(yoy), prevMap = toMap(prev);
    const products = {};
    cur.forEach((r) => {
      if (!r.return_value) return;
      products[r.title] = [r.return_value, yoyMap ? (yoyMap.get(r.title) || 0) : null, prevMap ? (prevMap.get(r.title) || 0) : null];
    });
    // 2026-11-05: a failed YTD pull leaves the YTD figures empty (it used to
    // show the period's own ratio labelled YTD).
    const ytdList = ytd_start ? (ytd || []) : cur;
    const ytdMap = new Map(ytdList.map((r) => [r.title, r]));
    const returnsTotal = cur.reduce((t, r) => t + (r.return_value || 0), 0);
    const top = cur.filter((r) => r.return_value > 0).sort((a, b) => b.return_value - a.return_value).slice(0, 25).map((r) => { // 25: room for samples the dashboard leaves out
      const y = ytdMap.get(r.title);
      return { ...r, return_ratio_month: r.gross_sales ? r.return_value / r.gross_sales : null, return_ratio_ytd: y && y.gross_sales ? y.return_value / y.gross_sales : null,
        ytd_gross_sales: y ? y.gross_sales : null, ytd_return_value: y ? y.return_value : null };
    });
    const payload = { site, start, end, has_yoy: !!yoy, has_prev: !!prev, products, top, returns_total: returnsTotal };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    if (!(ytd_start && !ytd)) returnsChangeCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (returnsChangeCache.size > 500) returnsChangeCache.delete(returnsChangeCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`returns-change (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/us-states?site=com&start=&end=[&yoy_start=&yoy_end=][&prev_start=&prev_end=]
// US sales by state for Section 5's United States row (added 2026-10-08).
// One ShopifyQL query per range (about a second), so any period works —
// month, quarter or YTD — with no snapshot to bake. The dashboard passes the
// comparison ranges it already uses elsewhere (same dates last year; prior
// month / prior quarter). All dates YYYY-MM-DD, end exclusive. Cached in
// memory: 6 h for ranges that have ended, 15 min for one still in progress.
const usStatesCache = new BoundedMap(40);
const US_STATES_DATE = /^\d{4}-\d{2}-\d{2}$/;
app.get('/api/us-states', async (req, res) => {
  const { site, start, end, yoy_start, yoy_end, prev_start, prev_end } = req.query;
  if (!['com', 'eu', 'il'].includes(site)) return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  const ranges = { cur: [start, end], yoy: [yoy_start, yoy_end], prev: [prev_start, prev_end] };
  for (const [k, [a, b]] of Object.entries(ranges)) {
    if (k === 'cur' ? !(US_STATES_DATE.test(start || '') && US_STATES_DATE.test(end || '')) : ((a || b) && !(US_STATES_DATE.test(a || '') && US_STATES_DATE.test(b || '')))) {
      return res.status(400).json({ error: `Invalid ${k} date range` });
    }
  }
  const key = [site, start, end, yoy_start, yoy_end, prev_start, prev_end].join('|');
  const hit = usStatesCache.get(key);
  if (hit && hit.expires > Date.now()) return res.json(hit.payload);
  try {
    const [cur, yoy, prev] = await Promise.all([
      fetchUsStateBreakdown(site, start, end),
      yoy_start ? fetchUsStateBreakdown(site, yoy_start, yoy_end) : Promise.resolve(null),
      prev_start ? fetchUsStateBreakdown(site, prev_start, prev_end) : Promise.resolve(null),
    ]);
    const prior = (list) => (list ? new Map(list.map((r) => [r.state, r.gross_sales])) : null);
    const yoyMap = prior(yoy), prevMap = prior(prev);
    const change = (m, s, g) => (m && m.get(s) ? (g - m.get(s)) / Math.abs(m.get(s)) : null);
    const states = cur.map((r) => ({
      state: r.state,
      orders: r.orders,
      gross_sales: r.gross_sales,
      net_sales: r.net_sales,
      aov: r.orders ? r.net_sales / r.orders : null,
      return_rate: r.gross_sales ? r.return_value / r.gross_sales : null,
      yoy: change(yoyMap, r.state, r.gross_sales),
      mom: change(prevMap, r.state, r.gross_sales),
    }));
    const payload = { site, start, end, states, has_yoy: !!yoy, has_prev: !!prev };
    const ended = new Date(`${end}T00:00:00Z`).getTime() + 86400000 <= Date.now();
    usStatesCache.set(key, { payload, expires: Date.now() + (ended ? 6 * 3600 : 15 * 60) * 1000 });
    if (usStatesCache.size > 500) usStatesCache.delete(usStatesCache.keys().next().value);
    res.json(payload);
  } catch (err) {
    console.error(`us-states (site=${site}) failed:`, err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/yotpo/summary?site=com&start=2026-09-01&end=2026-09-06[&include_revenue=1]
// TikTok Shop Seller Center breakdown (ND.COM, phase 2 — added 2026-10-07).
// Pulled from Windsor.ai (src/windsor-tiktok.js). Separate from /api/data on
// purpose: a Windsor pull takes 1–3 minutes, so the dashboard loads this in
// the background after the section renders instead of making Sync wait.
// start/end are YYYY-MM-DD, end exclusive. refresh=1 skips the cache.
// Days in [from, end) — up to today in New York, the shop's day — with no
// TikTok analytics figure, grouped into runs and estimated from TikTok's order
// data (fetchGmvEstimate).
const NY_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
async function gmvFill(perfDays, from, end) {
  const plus = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  // TikTok's own days are GMT-8 (Seller Center analytics, 2026-10-29).
  const tomorrow = plus(new Intl.DateTimeFormat('en-CA', { timeZone: 'Etc/GMT+8', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()), 1);
  const last = end < tomorrow ? end : tomorrow;
  const have = new Set(perfDays);
  const runs = [];
  for (let d = from; d < last; d = plus(d, 1)) {
    if (have.has(d)) continue;
    const r = runs[runs.length - 1];
    if (r && r.end === d) r.end = plus(d, 1); else runs.push({ start: d, end: plus(d, 1) });
  }
  if (runs.length > 12) throw new Error(`${runs.length} separate gaps in TikTok's analytics — not filled`);
  const est = await Promise.all(runs.map((r) => fetchGmvEstimate('com', r.start, r.end)));
  if (est.some((e) => !e)) throw new Error('Triple Whale isn\'t configured');
  const days = runs.reduce((a, r) => a + Math.round((Date.parse(r.end) - Date.parse(r.start)) / 86400000), 0);
  // units / refunds (2026-11-18): for the Units Sold and Refunds tiles, which
  // now show Seller Center's figures + these filled days. refunds is null if
  // any run's refunds couldn't be read.
  const refunds = est.some((e) => e.refunds === null || e.refunds === undefined) ? null : est.reduce((a, e) => a + e.refunds, 0);
  return { gmv: est.reduce((a, e) => a + e.gmv, 0), orders: est.reduce((a, e) => a + e.orders, 0), units: est.reduce((a, e) => a + (e.units || 0), 0), refunds, days, runs: est };
}
// TikTok order-data units / refunds / GMV for a list of days (YYYY-MM-DD),
// grouped into runs of consecutive days (2026-11-18).
async function daysFill(daysList) {
  const plus = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const runs = [];
  [...new Set(daysList)].sort().forEach((d) => {
    const r = runs[runs.length - 1];
    if (r && r.end === d) r.end = plus(d, 1); else runs.push({ start: d, end: plus(d, 1) });
  });
  if (runs.length > 12) throw new Error(`${runs.length} separate days without units — not filled`);
  const est = await Promise.all(runs.map((r) => fetchGmvEstimate('com', r.start, r.end)));
  if (est.some((e) => !e)) throw new Error('Triple Whale isn\'t configured');
  const refunds = est.some((e) => e.refunds === null || e.refunds === undefined) ? null : est.reduce((a, e) => a + e.refunds, 0);
  return { units: est.reduce((a, e) => a + (e.units || 0), 0), refunds, days: new Set(daysList).size, runs: est };
}
app.get('/api/tiktok-shop/seller-center', async (req, res) => {
  try {
    const { start, end } = req.query;
    const out = await getSellerCenter(String(start || ''), String(end || ''), { refresh: req.query.refresh === '1' });
    // Month to date (2026-10-14, Tomer: "it need to be month to date"):
    // TikTok's analytics run about two days behind, so the days after the
    // last day TikTok has (perf_through) are filled from TikTok's order data
    // in Triple Whale on the same GMV formula. Computed on every request (not
    // cached) so today's orders keep coming in.
    let gap = null, fill = null;
    const p = out.payload || {};
    let fillFrom = null;
    if (Array.isArray(p.perf_days) || p.perf_error) {
      // 2026-10-28 (Tomer: "the GMV isn't up to date"): every day TikTok's
      // analytics have no figure for — the latest days, and any day Windsor
      // never returned (Oct 10 2026) — is filled from TikTok's order data in
      // Triple Whale on the same GMV formula, run by run.
      // 2026-11-02 (Tomer: "is all TikTok data year to date correct?"): the
      // fill now starts at the PERIOD start, so the months before TikTok's
      // analytics begin in Windsor (May 1 2026) — and any period with no
      // analytics at all — come from the order data too. That formula
      // (GMT-8 created_at, unpaid orders out) matches Seller Center to the
      // cent day by day, so Year to Date / quarters are no longer an estimate.
      fillFrom = String(start);
      fill = await gmvFill(!p.perf_error && Array.isArray(p.perf_days) ? p.perf_days : [], fillFrom, String(end)).catch((err) => { console.error('seller-center fill failed:', err.message); return { error: err.message }; });
    } else {
      // Older cached copies (no perf_days): fill only the days after the last one.
      const gapStart = p.perf_through ? new Date(Date.parse(p.perf_through + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10) : null;
      if (gapStart && !p.perf_error && gapStart < String(end)) {
        gap = await fetchGmvEstimate('com', gapStart, String(end)).catch((err) => { console.error('seller-center gap fill failed:', err.message); return null; });
      }
    }
    // Units / refunds for the days TikTok has a GMV for but no units /
    // refunds (2026-11-18: days kept from an earlier pull, before these were
    // pulled) — from TikTok's order data, like the fill.
    let unitsFill = null;
    if (Array.isArray(p.units_missing_days) && p.units_missing_days.length) {
      unitsFill = await daysFill(p.units_missing_days).catch((err) => { console.error('seller-center units fill failed:', err.message); return { error: err.message }; });
    }
    res.json({ ...p, gap, fill, fill_from: fillFrom, units_fill: unitsFill, cache: out.cache });
  } catch (err) {
    console.error('seller-center failed:', err.message);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /api/tiktok-shop/gifting?start=2026-10-01&end=2026-10-27 (ND.COM)
// TikTok Gifting cost = product cost of the $0 TikTok-channel orders (creator
// samples) — see fetchGifting in src/tiktokshop.js. Added 2026-10-26.
// ---- TikTok Shop Open API (2026-10-28): Creator-attributed GMV ----------
// See src/tiktok-api.js. Setup routes are behind ADMIN_SETUP_TOKEN; the
// callback checks the one-time state it handed out. Tokens stay server-side.
const adminOk = (req) => !!process.env.ADMIN_SETUP_TOKEN && req.query.token === process.env.ADMIN_SETUP_TOKEN;
const escHtml = (v) => String(v === null || v === undefined ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
app.get('/admin/tiktok/connect', (req, res) => {
  if (!adminOk(req)) return res.status(403).send('Forbidden — add ?token=<ADMIN_SETUP_TOKEN>');
  if (!tiktokApi.configured()) return res.status(503).send('Set TIKTOK_APP_KEY, TIKTOK_APP_SECRET and TIKTOK_SERVICE_ID in Render first.');
  try { res.redirect(tiktokApi.authorizeUrl()); } catch (err) { res.status(500).send(escHtml(err.message)); }
});
app.get('/tiktok-shop/callback', async (req, res) => {
  const { code, state } = req.query;
  if (!code) return res.status(400).send('Missing code — start again at /admin/tiktok/connect.');
  if (!tiktokApi.checkState(state)) return res.status(400).send('This authorization link has expired or wasn\'t started here — start again at /admin/tiktok/connect.');
  try {
    const a = await tiktokApi.exchangeCode(String(code));
    res.send(`<!doctype html><html><body style="font-family:sans-serif;max-width:640px;margin:60px auto;line-height:1.5">
      <h2>TikTok Shop connected</h2>
      <p>Seller: <b>${escHtml(a && a.seller_name)}</b> · shop: <b>${escHtml(a && a.shop_name)}</b> (${escHtml(a && a.shop_region)})</p>
      <p>Scopes: ${escHtml((a && a.granted_scopes || []).join(', '))}</p>
      <p>The dashboard now takes TikTok Affiliates revenue from TikTok's Affiliate Center data. You can close this tab.</p>
    </body></html>`);
  } catch (err) {
    console.error('tiktok callback failed:', err.message);
    res.status(500).send(escHtml(err.message));
  }
});
// GET /admin/tiktok/status?token=…[&start=2026-10-01&end=2026-10-26]
app.get('/admin/tiktok/status', async (req, res) => {
  if (!adminOk(req)) return res.status(403).json({ error: 'Forbidden' });
  const out = { status: await tiktokApi.status() };
  if (req.query.start && req.query.end) {
    out.creator_gmv = await tiktokApi.getCreatorGmv(String(req.query.start), String(req.query.end)).catch((err) => ({ error: err.message }));
  }
  res.json(out);
});
// GET /api/tiktok-shop/creator-gmv?start=2026-10-01&end=2026-10-29 (GMT-8 days, end exclusive)
app.get('/api/tiktok-shop/creator-gmv', async (req, res) => {
  try {
    res.json(await tiktokApi.getCreatorGmv(String(req.query.start || ''), String(req.query.end || '')));
  } catch (err) {
    if (!err.status || err.status >= 500) console.error('creator-gmv failed:', err.message);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /api/tiktok-shop/creator-gmv/diag?start=2026-10-21&end=2026-10-28 — flat
// SKU rows (numbers / enums only) for matching TikTok's Affiliate Center figure.
app.get('/api/tiktok-shop/creator-gmv/diag', async (req, res) => {
  try {
    // raw=1 (order ids, creator handles) only with the admin token.
    if (req.query.raw === '1' && !adminOk(req)) return res.status(403).json({ error: 'raw=1 needs ?token=<ADMIN_SETUP_TOKEN>' });
    res.json(await tiktokApi.diagRows(String(req.query.start || ''), String(req.query.end || ''), req.query.raw === '1'));
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /api/diag/tiktok-discount-gap?start=2026-11-01&end=2026-11-23 (ND.COM)
// — where the Discounts Breakdown's "TikTok discounts: Shopify vs TikTok gap"
// comes from (2026-11-23, Tomer asked for the exact breakdown). Every Shopify
// TikTok order of the period (voided ones too, as the Discounts Breakdown
// reads them) is matched to TikTok's own order (tag "TikTokOrderID:…") and
// its non-sample discount compared with TikTok's seller + platform discount.
// Runs in the background (≈8k orders); call again until status is "done".
// Aggregates and Shopify order numbers only — no customer data.
const ttGapJobs = new Map();
const TT_GAP_QUERY = `
  query TtGap($cursor: String, $q: String!) {
    orders(first: 50, after: $cursor, query: $q, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        displayFinancialStatus
        cancelledAt
        tags
        customAttributes { key value }
        discountApplications(first: 15) { nodes { index ... on ManualDiscountApplication { title } ... on AutomaticDiscountApplication { title } ... on ScriptDiscountApplication { title } ... on DiscountCodeApplication { code } } }
        lineItems(first: 40) { nodes { discountAllocations { allocatedAmountSet { shopMoney { amount } } discountApplication { index } } } }
      }
    }
  }
`;
async function runTtGap(start, end) {
  const last = new Date(Date.parse(`${end}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const days = [];
  for (let d = start; d <= last; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86400000).toISOString().slice(0, 10)) days.push(d);
  const shop = [];
  let i = 0;
  await Promise.all([0, 1, 2].map(async () => {
    while (i < days.length) {
      const d = days[i++];
      let cursor = null, more = true;
      while (more) {
        const data = await shopifyGraphql('com', TT_GAP_QUERY, { cursor, q: `source_name:tiktok created_at:>=${d} created_at:<=${d}` });
        data.orders.nodes.forEach((o) => shop.push(o));
        more = data.orders.pageInfo.hasNextPage;
        cursor = data.orders.pageInfo.endCursor;
      }
    }
  }));
  const tt = new Map((await fetchFundingRows(start, end)).map((r) => [r.id, r]));
  const money = (v) => Math.abs(Number(String(v || '').replace(/[^0-9.-]/g, '')) || 0);
  const cats = {};
  const add = (k, o, shopDisc, ttDisc, extra) => {
    const c = cats[k] || (cats[k] = { orders: 0, shopify_discount: 0, tiktok_discount: 0, gap: 0, examples: [] });
    c.orders++; c.shopify_discount += shopDisc; c.tiktok_discount += ttDisc; c.gap += shopDisc - ttDisc;
    if (o && c.examples.length < 6 && Math.abs(shopDisc - ttDisc) >= 0.01) c.examples.push(extra ? `${o.name} (${extra})` : o.name);
  };
  const titlesGap = {};
  const seenTt = new Set();
  let shopTotal = 0;
  for (const o of shop) {
    const apps = new Map((o.discountApplications.nodes || []).map((a) => [a.index, a.title || a.code || '']));
    let disc = 0;
    const titles = new Set();
    for (const li of o.lineItems.nodes || []) for (const al of li.discountAllocations || []) {
      const t = apps.get(al.discountApplication && al.discountApplication.index) || '';
      if (/free\s*sample/i.test(t)) continue;
      const v = money(al.allocatedAmountSet && al.allocatedAmountSet.shopMoney && al.allocatedAmountSet.shopMoney.amount);
      if (!v) continue;
      disc += v; titles.add(t || '(no title)');
    }
    shopTotal += disc;
    const tag = (o.tags || []).find((x) => /^TikTokOrderID:/i.test(x));
    const id = tag ? tag.split(':')[1].trim() : null;
    const m = id ? tt.get(id) : null;
    if (m) seenTt.add(id);
    const attr = (k) => { const a = (o.customAttributes || []).find((x) => x.key === k); return a ? money(a.value) : null; };
    if (!disc && (!m || (!m.sd && !m.pd))) { add('no discount either side', o, 0, 0); continue; }
    if (!m) { add(id ? 'Shopify order, no TikTok order found' : 'Shopify order without a TikTok order ID (e.g. replacement / manual)', o, disc, 0, o.displayFinancialStatus); continue; }
    if (m.sample) { add('TikTok sample order (TikTok counts no discount)', o, disc, 0); continue; }
    if (m.status === 'CANCELLED') { add('Cancelled in TikTok (left out of TikTok’s figures)', o, disc, 0, o.displayFinancialStatus); continue; }
    if (!m.day || m.day < start || m.day >= end) { add('TikTok dates the order in another period', o, disc, 0, m.day); continue; }
    const ttd = m.sd + m.pd;
    if (Math.abs(disc - ttd) < 0.05) { add('Matched, same discount', o, disc, ttd); continue; }
    const at = (attr('TikTok Shop Discount') || 0) + (attr('Seller Discount') || 0);
    const key = [...titles].sort().join(' + ') || '(none)';
    const k2 = Math.abs(disc - at) < 0.05 ? 'Shopify = its TikTok attributes, TikTok data differs' : 'Shopify ≠ its TikTok attributes';
    add(`Matched, different discount — ${k2}`, o, disc, ttd, `Shopify ${disc.toFixed(2)} vs TikTok ${ttd.toFixed(2)}; ${key}`);
    const tg = titlesGap[key] || (titlesGap[key] = { orders: 0, gap: 0 });
    tg.orders++; tg.gap += disc - ttd;
  }
  for (const [id, m] of tt) {
    if (seenTt.has(id) || m.sample || m.status === 'CANCELLED' || !m.day || m.day < start || m.day >= end || (!m.sd && !m.pd)) continue;
    add('TikTok order in the period, not in Shopify’s period', null, 0, m.sd + m.pd);
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  Object.values(cats).forEach((c) => { c.shopify_discount = r2(c.shopify_discount); c.tiktok_discount = r2(c.tiktok_discount); c.gap = r2(c.gap); });
  Object.values(titlesGap).forEach((c) => { c.gap = r2(c.gap); });
  return { start, end, shopify_orders: shop.length, tiktok_orders: tt.size, shopify_discount: r2(shopTotal), gap: r2(Object.values(cats).reduce((t, c) => t + c.gap, 0)), categories: cats, matched_diff_by_shopify_titles: titlesGap };
}
app.get('/api/diag/tiktok-discount-gap', (req, res) => {
  const start = String(req.query.start || ''), end = String(req.query.end || '');
  if (!US_STATES_DATE.test(start) || !US_STATES_DATE.test(end) || end <= start) return res.status(400).json({ error: 'start and end as YYYY-MM-DD' });
  const key = `${start}|${end}`;
  let job = ttGapJobs.get(key);
  if (!job || (job.status === 'error' && Date.now() - job.at > 60000)) {
    job = { status: 'running', at: Date.now() };
    ttGapJobs.set(key, job);
    runTtGap(start, end).then((r) => { job.status = 'done'; job.result = r; }).catch((err) => { job.status = 'error'; job.error = err.message; console.error('tiktok-discount-gap failed:', err.message); });
  }
  res.json({ status: job.status, error: job.error, seconds: Math.round((Date.now() - job.at) / 1000), result: job.result });
});

// GET /api/tiktok-shop/payouts?start=2026-10-01&end=2026-11-01 (ND.COM) —
// TikTok Shop payouts paid in the period (2026-11-04, Tomer: TikTok Shop Net
// Sales = the payout amounts from TikTok Seller Center).
app.get('/api/tiktok-shop/payouts', async (req, res) => {
  try {
    const start = String(req.query.start || ''), end = String(req.query.end || '');
    if (!US_STATES_DATE.test(start) || !US_STATES_DATE.test(end) || end <= start) return res.status(400).json({ error: 'start and end (YYYY-MM-DD) are required' });
    // A cold pull of a whole month can take longer than Render's 100 s
    // request limit (QA 2026-11-15: 502s on Jan 2025/2026 and Nov 2025). After
    // 80 s the page gets 202 "still working" and asks again; the pull carries
    // on and is shared by the next request (fetchPayouts keeps it in flight).
    const pull = fetchPayouts(start, end);
    pull.catch(() => {});
    const out = await Promise.race([pull, new Promise((r) => setTimeout(() => r('pending'), 80000))]);
    if (out === 'pending') return res.status(202).json({ pending: true, start, end });
    if (!out) return res.status(503).json({ error: 'Windsor isn\'t configured' });
    res.json(out);
  } catch (err) {
    console.error('tiktok payouts failed:', err.message);
    res.status(502).json({ error: err.message });
  }
});
// GET /api/tiktok-shop/products?start=&end= (ND.COM) — every TikTok Shop
// product of the period, bundles flagged (2026-11-16, see fetchAllProducts).
app.get('/api/tiktok-shop/products', async (req, res) => {
  const { start, end } = req.query;
  if (!US_STATES_DATE.test(start || '') || !US_STATES_DATE.test(end || '') || end <= start) return res.status(400).json({ error: 'Invalid date range' });
  try {
    const out = await fetchAllProducts('com', start, end);
    if (!out) return res.status(503).json({ error: 'TikTok Shop data isn\'t configured' });
    res.json(out);
  } catch (err) {
    console.error('tiktok products failed:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tiktok-shop/order-status?start=&end= (ND.COM) — cancelled and
// refunded TikTok Shop orders of the period (2026-11-16, see fetchOrderStatus).
app.get('/api/tiktok-shop/order-status', async (req, res) => {
  try {
    const start = String(req.query.start || ''), end = String(req.query.end || '');
    if (!US_STATES_DATE.test(start) || !US_STATES_DATE.test(end) || end <= start) return res.status(400).json({ error: 'start and end (YYYY-MM-DD) are required' });
    const out = await fetchOrderStatus('com', start, end);
    if (!out) return res.status(503).json({ error: 'Triple Whale isn\'t configured' });
    res.json(out);
  } catch (err) {
    console.error('tiktok order-status failed:', err.message);
    res.status(502).json({ error: err.message });
  }
});
app.get('/api/tiktok-shop/gifting', async (req, res) => {
  try {
    const start = String(req.query.start || ''), end = String(req.query.end || '');
    if (!US_STATES_DATE.test(start) || !US_STATES_DATE.test(end) || end <= start) return res.status(400).json({ error: 'start and end (YYYY-MM-DD) are required' });
    const out = await fetchGifting('com', start, end);
    if (!out) return res.status(503).json({ error: 'Triple Whale isn\'t configured' });
    res.json(out);
  } catch (err) {
    console.error('tiktok gifting failed:', err.message);
    res.status(502).json({ error: err.message });
  }
});

// GET /api/yotpo/diag?site=com&start=2026-10-01&end=2026-10-30 (2026-10-29,
// Tomer: "check it" — points used per redemption looked far too low).
// Aggregates only, no emails / names: redemption events by topic and source
// (live webhook vs CSV backfill) with their points, per-day counts, how many
// payloads repeat exactly, and which fields the live payloads carry (field
// names + count / sum of numeric values) so the points field can be found.
app.get('/api/yotpo/diag', async (req, res) => {
  const { site, start, end } = req.query;
  if (!YOTPO_VALID_SITES.includes(site) || !/^\d{4}-\d{2}-\d{2}$/.test(String(start)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(end)) || end <= start
    || (Date.parse(end) - Date.parse(start)) / 86400000 > 120) {
    return res.status(400).json({ error: 'site, start, end (YYYY-MM-DD, at most 120 days) required' });
  }
  const pool = getYotpoPool();
  if (!pool) return res.status(503).json({ error: 'DATABASE_URL not configured' });
  try {
    const byTopic = await pool.query(
      `SELECT topic, event_type, COUNT(*)::int AS n, COUNT(points)::int AS with_points,
              COUNT(*) FILTER (WHERE points = 0)::int AS zero_points, COALESCE(SUM(points), 0)::float AS points,
              COUNT(DISTINCT md5(raw_payload::text))::int AS distinct_payloads,
              MIN(received_at) AS first_at, MAX(received_at) AS last_at
       FROM yotpo_events WHERE site = $1 AND received_at >= $2 AND received_at < $3
       GROUP BY topic, event_type ORDER BY n DESC`, [site, start, end]);
    const byDay = await pool.query(
      `SELECT to_char(received_at, 'YYYY-MM-DD') AS day, COUNT(*)::int AS n, COUNT(points)::int AS with_points, COALESCE(SUM(points), 0)::float AS points
       FROM yotpo_events WHERE site = $1 AND event_type = 'redemption' AND received_at >= $2 AND received_at < $3
       GROUP BY 1 ORDER BY 1`, [site, start, end]);
    const live = await pool.query(
      `SELECT topic, raw_payload FROM yotpo_events
       WHERE site = $1 AND event_type = 'redemption' AND topic NOT LIKE 'backfill:%' AND received_at >= $2 AND received_at < $3
       ORDER BY received_at DESC LIMIT 3000`, [site, start, end]);
    const PII = /email|phone|name|address|first|last|zip|city|ip|token|code|url|birth/i;
    const fields = {};
    const walk = (v, path, topic, depth) => {
      if (v && typeof v === 'object' && !Array.isArray(v) && depth < 4) { Object.entries(v).forEach(([k, x]) => walk(x, path ? path + '.' + k : k, topic, depth + 1)); return; }
      const key = topic + ' :: ' + path;
      const f = fields[key] || (fields[key] = { present: 0, numeric: 0, sum: 0, nonzero: 0 });
      f.present++;
      const n = typeof v === 'number' ? v : (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 10 ? Number(v) : null);
      if (n !== null && !PII.test(path) && !/(^|\.)id$|_id$/.test(path)) { f.numeric++; f.sum += n; if (n) f.nonzero++; }
    };
    live.rows.forEach((r) => walk(r.raw_payload || {}, '', r.topic, 0));
    const fieldList = Object.entries(fields).sort((a, b) => b[1].present - a[1].present).slice(0, 120)
      .map(([k, f]) => ({ field: k, present: f.present, numeric: f.numeric, nonzero: f.nonzero, sum: Math.round(f.sum) }));
    res.json({ site, start, end, by_topic: byTopic.rows, redemptions_by_day: byDay.rows, live_sampled: live.rows.length, live_fields: fieldList });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/yotpo/summary', async (req, res) => {
  const { site, start, end, include_revenue } = req.query;
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  }
  // 2026-10-29 review: missing dates used to return all-zero data as if real,
  // and a huge range queued years of Shopify order paging.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(start)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(end)) || end <= start
    || (Date.parse(end) - Date.parse(start)) / 86400000 > 400) {
    return res.status(400).json({ error: 'start and end (YYYY-MM-DD, end after start, at most 400 days) are required' });
  }
  try {
    const summary = await getYotpoSummary(site, start, end);
    if (!summary) return res.json({ site, start, end, no_data: true });

    if (include_revenue === '1' && !summary.no_data) {
      try {
        const rev = await getYotpoTierRevenue(site, start, end, { waitMs: YOTPO_TIER_REVENUE_WAIT_MS });
        if (rev.complete) {
          const revenueByTier = new Map(Object.entries(rev.by_tier));
          const seenTiers = new Set();
          summary.redemptions_by_tier = summary.redemptions_by_tier.map((r) => {
            seenTiers.add(r.tier);
            return { ...r, net_sales: revenueByTier.get(r.tier) || 0 };
          });
          // A tier can have Net Sales this period with zero redemptions (a
          // member who bought something but didn't redeem points) — don't let
          // that revenue silently vanish just because it has no row yet.
          for (const [tier, netSales] of revenueByTier.entries()) {
            if (!seenTiers.has(tier)) {
              summary.redemptions_by_tier.push({ tier, redemptions: 0, uses: 0, points_used: 0, points_value: 0, net_sales: netSales });
            }
          }
          summary.revenue_included = true;
          summary.revenue_computed_at = rev.computed_at;
        } else if (rev.error) {
          summary.revenue_error = rev.error;
          summary.revenue_pending = true; // the failed month is retried on the next request
        } else {
          summary.revenue_pending = true;
          summary.revenue_error =
            `Net Sales by tier is still being calculated for this period (${rev.ready} of ${rev.total} ` +
            `month${rev.total === 1 ? '' : 's'} ready) — it will appear here automatically in a minute or two.`;
        }
      } catch (err) {
        console.error(`yotpo tier revenue (site=${site}) failed:`, err.message);
        summary.revenue_error = err.message;
      }
    }

    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /admin/yotpo/inspect?site=com&start=2025-01-01&end=2025-02-01&token=<ADMIN_SETUP_TOKEN>[&event_type=redemption][&sample=3]
//
// Temporary diagnostic endpoint — added 2026-09-06 to investigate why
// ND.COM's BACKFILLED (historical CSV import) redemption events show ~0%
// Glow/Glam for all of 2025 despite the loyalty program running since 2023
// (Tomer confirmed 2026-09-06 this isn't organic growth — the low/zero
// Glow/Glam count for 2025 is unexpected). Live/webhook data since ~Sept
// 2026 correctly shows a real Bronze/Glow/Glam mix, so this is specific to
// the historical import's tier approximation (see parseRedemptionsCsv /
// importYotpoHistory in src/yotpo-import.js — backfilled redemptions are
// tagged with each customer's CURRENT tier as of the Customers CSV export,
// not their tier at the time of the historical redemption).
//
// Read-only, doesn't touch or fix any data. Returns the DISTINCT raw
// tier_at_event values actually stored for the requested window (with
// counts) plus a few raw_payload samples per distinct value — the
// raw_payload is the exact original CSV row for a backfilled event, so this
// shows precisely what the historical export recorded (a real tier name, an
// unrecognized raw ID, blank/null, etc.) without needing direct Postgres
// access. Safe to delete once the mismatch is diagnosed.
app.get('/admin/yotpo/inspect', async (req, res) => {
  const token = req.query.token;
  const adminToken = process.env.ADMIN_SETUP_TOKEN;
  if (!adminToken || token !== adminToken) {
    return res.status(403).send('Invalid or missing token.');
  }
  const { site, start, end } = req.query;
  const eventType = req.query.event_type || 'redemption';
  const sampleSize = Math.min(Number(req.query.sample) || 3, 10);
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  }
  if (!start || !end) {
    return res.status(400).json({ error: 'start and end query params are required (YYYY-MM-DD)' });
  }
  const pool = getYotpoPool();
  if (!pool) return res.status(503).json({ error: 'DATABASE_URL not configured' });
  try {
    const distinctRes = await pool.query(
      `SELECT tier_at_event, COUNT(*) AS n
       FROM yotpo_events
       WHERE site = $1 AND event_type = $2 AND received_at >= $3 AND received_at < $4
       GROUP BY tier_at_event
       ORDER BY n DESC`,
      [site, eventType, start, end]
    );
    const tiers = distinctRes.rows.map((r) => ({ tier_at_event: r.tier_at_event, count: Number(r.n) }));

    // One small sample per distinct value, including raw_payload (the
    // original CSV row for a backfilled event, or the original webhook body
    // for a live event) — this is what actually pins down the root cause.
    const samples = {};
    for (const t of tiers) {
      const sampleRes = await pool.query(
        `SELECT email, tier_at_event, points, received_at, topic, raw_payload
         FROM yotpo_events
         WHERE site = $1 AND event_type = $2 AND received_at >= $3 AND received_at < $4
           AND tier_at_event IS NOT DISTINCT FROM $5
         ORDER BY received_at ASC
         LIMIT $6`,
        [site, eventType, start, end, t.tier_at_event, sampleSize]
      );
      samples[t.tier_at_event === null ? '__NULL__' : t.tier_at_event] = sampleRes.rows;
    }

    // Optional: also look up specific email(s) directly in yotpo_customers —
    // added alongside this endpoint to answer the exact next question once
    // tier_at_event=null turned out to be the whole story: is the customer
    // simply ABSENT from yotpo_customers (never matched during the Customers
    // CSV import at all — tierByEmail.get() returns undefined), or present
    // with a null/blank current_tier (matched, but the CSV's own tier column
    // was empty for them)? Those are different root causes needing different
    // fixes. Comma-separated, case-insensitively matched (same normalization
    // importYotpoHistory uses: email.toLowerCase().trim()).
    let customerLookup = null;
    if (req.query.lookup_email) {
      const emails = String(req.query.lookup_email)
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
      const lookupRes = await pool.query(
        `SELECT email, current_tier, first_seen_at, updated_at
         FROM yotpo_customers
         WHERE site = $1 AND email = ANY($2::text[])`,
        [site, emails]
      );
      const foundByEmail = new Map(lookupRes.rows.map((r) => [r.email, r]));
      customerLookup = emails.map((e) => foundByEmail.get(e) || { email: e, found: false });
    }

    // Aggregate-only match-rate check — added so this can be checked WITHOUT
    // ever putting a real customer email in a URL (lookup_email above is
    // left in for Tomer's own direct browser use, but shouldn't be
    // constructed by the assistant itself — no personal data in URL query
    // strings). Answers the exact open question from the null-tier finding:
    // of the distinct emails behind this window's events, how many have ANY
    // row at all in yotpo_customers (regardless of that row's current_tier
    // value)? A low/zero match rate means these customers were never
    // matched during the Customers CSV import (a join miss); a high match
    // rate with tier_at_event still null would instead mean they ARE in
    // yotpo_customers but with a blank/null current_tier — a different root
    // cause (the CSV's own tier column was empty for them).
    const matchRes = await pool.query(
      `SELECT
         COUNT(DISTINCT e.email) AS distinct_emails,
         COUNT(DISTINCT e.email) FILTER (WHERE c.email IS NOT NULL) AS matched_in_yotpo_customers,
         COUNT(DISTINCT e.email) FILTER (WHERE c.email IS NOT NULL AND c.current_tier IS NOT NULL) AS matched_with_nonnull_tier
       FROM yotpo_events e
       LEFT JOIN yotpo_customers c ON c.site = e.site AND c.email = e.email
       WHERE e.site = $1 AND e.event_type = $2 AND e.received_at >= $3 AND e.received_at < $4 AND e.email IS NOT NULL`,
      [site, eventType, start, end]
    );
    const matchRow = matchRes.rows[0];
    const customerMatchRate = {
      distinct_emails: Number(matchRow.distinct_emails),
      matched_in_yotpo_customers: Number(matchRow.matched_in_yotpo_customers),
      matched_with_nonnull_tier: Number(matchRow.matched_with_nonnull_tier),
    };

    res.json({ site, start, end, event_type: eventType, distinct_tier_at_event_values: tiers, samples, customer_lookup: customerLookup, customer_match_rate: customerMatchRate });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// GET /admin/yotpo/register-webhooks?site=com&token=<ADMIN_SETUP_TOKEN>
//
// One-time-per-site setup — visit this URL once in a browser (same
// convention as the existing /auth/:route Shopify setup flow above) after
// YOTPO_STORE_ID_<SITE>/YOTPO_SECRET_<SITE>/YOTPO_WEBHOOK_SECRET are set in
// Render. `token` here must match ADMIN_SETUP_TOKEN (a separate secret you
// choose) — this route can create real subscriptions on your live Yotpo
// account, so it's gated the same way the webhook receiver above is,
// just with its own token rather than reusing YOTPO_WEBHOOK_SECRET.
// Re-running it for a site that's already registered will surface Yotpo's
// own 409 "already exists" error, which is expected and harmless — see
// src/yotpo-setup.js's file header for the full picture, including why
// this step specifically is the most likely one to need a manual tweak.
app.get('/admin/yotpo/register-webhooks', async (req, res) => {
  const { site } = req.query;
  const adminToken = process.env.ADMIN_SETUP_TOKEN;
  if (!adminToken || req.query.token !== adminToken) {
    return res.status(403).json({ error: 'Invalid or missing token' });
  }
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  }
  const upper = site.toUpperCase();
  const base = process.env.BACKEND_PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
  const callbackUrl = `${base}/api/yotpo/webhook/${site}?token=${encodeURIComponent(process.env.YOTPO_WEBHOOK_SECRET || '')}`;
  try {
    const result = await registerYotpoWebhooksForSite(site, {
      storeId: process.env[`YOTPO_STORE_ID_${upper}`],
      secret: process.env[`YOTPO_SECRET_${upper}`],
      callbackUrl,
    });
    res.json({ ok: true, site, ...result });
  } catch (err) {
    console.error(`yotpo webhook registration (site=${site}) failed:`, err.message);
    res.status(err.status || 502).json({ ok: false, error: err.message, body: err.body });
  }
});

// GET /admin/yotpo/add-topics?site=com&token=<ADMIN_SETUP_TOKEN>
//
// 2026-10-08: subscribes an already-registered site to the loyalty/opt_in
// event (counted as a new loyalty member — see classifyTopic in
// src/yotpo.js). Safe to open more than once: it does nothing if the
// subscription already exists, and it never touches the original filter, so
// redemptions / tier changes are never delivered twice.
app.get('/admin/yotpo/add-topics', async (req, res) => {
  const { site } = req.query;
  const adminToken = process.env.ADMIN_SETUP_TOKEN;
  if (!adminToken || req.query.token !== adminToken) {
    return res.status(403).json({ error: 'Invalid or missing token' });
  }
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(400).json({ error: `Unknown or missing site "${site}"` });
  }
  const upper = site.toUpperCase();
  try {
    const result = await addYotpoTopicsForSite(site, {
      storeId: process.env[`YOTPO_STORE_ID_${upper}`],
      secret: process.env[`YOTPO_SECRET_${upper}`],
    });
    console.log(`yotpo add-topics (site=${site}):`, JSON.stringify(result).slice(0, 500));
    res.json({ ok: true, site, ...result });
  } catch (err) {
    console.error(`yotpo add-topics (site=${site}) failed:`, err.message);
    res.status(err.status || 502).json({ ok: false, error: err.message, body: err.body });
  }
});

// GET /admin/yotpo/import?site=com&token=<ADMIN_SETUP_TOKEN>
// POST /admin/yotpo/import?token=<ADMIN_SETUP_TOKEN>  (multipart: site, customers_csv, redemptions_csv)
//
// One-time-per-site historical backfill for Section 8 — added 2026-09-06.
// See src/yotpo-import.js's file header for the full picture: what can and
// can't be backfilled, the tier-approximation decision, and why re-running
// this is safe (it replaces the prior backfill for the site, never
// duplicates). This exists because Yotpo's webhooks only cover events from
// whenever registration went live — everything before that has to come
// from Yotpo's own manual CSV exports (Loyalty & Referrals admin →
// Analytics → Reports → Customers / Redemptions History), which Tomer
// downloads there and uploads here. Gated by the same ADMIN_SETUP_TOKEN as
// the webhook-registration route above, since this writes real historical
// data into the database.
app.get('/admin/yotpo/import', (req, res) => {
  const { site, token } = req.query;
  const adminToken = process.env.ADMIN_SETUP_TOKEN;
  if (!adminToken || token !== adminToken) {
    return res.status(403).send('Invalid or missing token.');
  }
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res
      .status(400)
      .send(`Unknown or missing site "${site}" — use ?site=com, ?site=eu, or ?site=il.`);
  }
  res.send(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Yotpo history import — ${site}</title>
<style>
  body { font-family: -apple-system, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 20px; color: #222; }
  h1 { font-size: 20px; }
  label { display: block; margin: 18px 0 6px; font-weight: 600; }
  input[type=file] { display: block; }
  button { margin-top: 24px; padding: 10px 20px; font-size: 15px; cursor: pointer; }
  p.note { color: #555; font-size: 14px; }
</style>
</head>
<body>
  <h1>Import historical Yotpo Loyalty data — site: ${site}</h1>
  <p class="note">Export these two reports from Yotpo's Loyalty &amp; Referrals admin (Analytics → Reports) for the <strong>${site}</strong> account, then upload both CSV files here. New members and redemptions will be backfilled; tier movement can't be backfilled (Yotpo doesn't export tier-change history) — see the message on the result page for details.</p>
  <form method="POST" action="/admin/yotpo/import?token=${encodeURIComponent(token)}" enctype="multipart/form-data">
    <input type="hidden" name="site" value="${site}">
    <label for="customers_csv">Customers report (CSV)</label>
    <input type="file" id="customers_csv" name="customers_csv" accept=".csv" required>
    <label for="redemptions_csv">Redemptions History report (CSV)</label>
    <input type="file" id="redemptions_csv" name="redemptions_csv" accept=".csv" required>
    <button type="submit">Import</button>
  </form>
</body>
</html>`);
});

// Token checked BEFORE multer reads up to 50 MB into memory (2026-10-29 review).
const adminTokenFirst = (req, res, next) => {
  const t = process.env.ADMIN_SETUP_TOKEN;
  if (!t || req.query.token !== t) return res.status(403).send('Invalid or missing token.');
  next();
};
app.post('/admin/yotpo/import', adminTokenFirst, yotpoUpload.fields([{ name: 'customers_csv', maxCount: 1 }, { name: 'redemptions_csv', maxCount: 1 }]), async (req, res) => {
  const adminToken = process.env.ADMIN_SETUP_TOKEN;
  if (!adminToken || req.query.token !== adminToken) {
    return res.status(403).send('Invalid or missing token.');
  }
  const site = req.body && req.body.site;
  if (!YOTPO_VALID_SITES.includes(site)) {
    return res.status(400).send(`Unknown or missing site "${site}".`);
  }
  const customersFile = req.files && req.files.customers_csv && req.files.customers_csv[0];
  const redemptionsFile = req.files && req.files.redemptions_csv && req.files.redemptions_csv[0];
  if (!customersFile || !redemptionsFile) {
    return res.status(400).send('Both the Customers CSV and Redemptions History CSV are required.');
  }
  const pool = getYotpoPool();
  if (!pool) {
    return res.status(503).send('DATABASE_URL is not configured yet — nothing to import into.');
  }
  try {
    await ensureYotpoSchema();
    const summary = await importYotpoHistory(pool, site, {
      customersBuffer: customersFile.buffer,
      redemptionsBuffer: redemptionsFile.buffer,
    });
    res.send(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Import complete — ${site}</title>
<style>body { font-family: -apple-system, sans-serif; max-width: 640px; margin: 40px auto; padding: 0 20px; color: #222; } li { margin: 6px 0; } .warn { background: #fff8e1; border: 1px solid #f0d878; padding: 12px 16px; border-radius: 6px; margin-top: 20px; }</style>
</head>
<body>
  <h1>Import complete — ${site}</h1>
  <ul>
    <li>Customers with a known tier seeded: <strong>${summary.customers_seeded}</strong></li>
    <li>Historical new members imported: <strong>${summary.new_members_imported}</strong></li>
    <li>Historical redemptions imported: <strong>${summary.redemptions_imported}</strong></li>
    <li>Date range covered: <strong>${summary.earliest_date || 'n/a'}</strong> to <strong>${summary.latest_date || 'n/a'}</strong></li>
  </ul>
  <div class="warn">Redemptions above are grouped by each customer's <em>current</em> Yotpo tier (Yotpo doesn't export what tier they were on historically). Tier movement itself still can't be backfilled — Section 6 will only show real tier-change history from when the live webhook went live forward.</div>
  <p><a href="/admin/yotpo/import?site=${site}&token=${encodeURIComponent(req.query.token)}">Import again for ${site}</a> (replaces this import, doesn't duplicate) &nbsp;|&nbsp; <a href="/">Back to dashboard</a></p>
</body>
</html>`);
  } catch (err) {
    console.error(`yotpo history import (site=${site}) failed:`, err.message);
    res.status(500).send(`<pre>Import failed: ${String(err.message).replace(/</g, '&lt;')}</pre><p><a href="javascript:history.back()">Go back and try again</a></p>`);
  }
});

app.listen(PORT, () => {
  console.log(`ND dashboard backend listening on port ${PORT}`);
  // Pre-compute Net Sales by Yotpo tier for this year's closed months (see
  // src/yotpo-tier-revenue.js). Delayed so it doesn't compete with startup.
  setTimeout(() => prewarmYotpoTierRevenue(YOTPO_VALID_SITES), 60000);
  // Every closed month of this year on the current Discounts Breakdown method
  // (2026-10-28, Tomer: "make all months use the new calculation"): stored
  // months below the current discounts_version (5 since 2026-11-02) are re-pulled one at a time, and months
  // never stored are pulled once — so nothing waits for someone to open it.
  setTimeout(() => upgradeClosedMonths().catch((err) => console.error('month upgrade sweep failed:', err.message)), 120000);
  startOpenMonthWarmer();
});

// 2026-11-25 (loading time): the month in progress is re-pulled in the background
// — once shortly after boot, then every 10 minutes while it is daytime in
// Jerusalem (06:00–23:00) — so the first person to open the dashboard in the
// morning, or after a deploy, gets a copy that is minutes old instead of waiting
// for a cold pull. Results land in the same open-period cache (memory + Postgres)
// the page reads. One site at a time, never two rounds at once.
const WARM_EVERY_MS = 10 * 60 * 1000;
let warmerRunning = false;
function jerusalemNow() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).reduce((o, p) => { o[p.type] = p.value; return o; }, {});
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}
const addDaysISO = (iso, n) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
async function warmOpenMonthOnce(reason) {
  if (warmerRunning) return;
  warmerRunning = true;
  const t0 = Date.now();
  try {
    const { date } = jerusalemNow();
    const start = date.slice(0, 8) + '01';
    // The page asks for end = tomorrow (by the viewer's own date, end-exclusive),
    // so the open month runs through today (2026-12-10, Tomer). Jerusalem's today is
    // what the team sees; a viewer in another time zone is served from the
    // stored copy of the same site/start/compare (src/month-cache.js).
    const end = addDaysISO(date, 1);
    for (const site of VALID_SITES) {
      try {
        await getWithMonthCache(
          { site, start, end, compare: ['yoy', 'mom'], refresh: true },
          () => buildDataResponse({ site, start, end, compare: ['yoy', 'mom'] })
        );
      } catch (err) {
        console.error(`open-month warmer (${reason}, site=${site} ${start}..${end}): ${err.message}`);
      }
    }
    // Channel changes and TikTok payouts for the same open month (2026-11-30,
    // Tomer: shorter loading time). Same ranges the page asks for — this
    // month, the same month last year, and the month before — pulled live and
    // saved (memory + Postgres), so the page reads them at once.
    const yoyR = shiftDateRange(start, end, { years: 1 });
    const prevR = shiftDateRange(start, end, { months: 1 });
    for (const site of VALID_SITES) {
      try {
        await channelsChangeRefresh(
          [site, start, end, yoyR.start, yoyR.end, prevR.start, prevR.end].join('|'),
          { site, start, end, yoy_start: yoyR.start, yoy_end: yoyR.end, prev_start: prevR.start, prev_end: prevR.end }
        );
      } catch (err) {
        console.error(`open-month warmer (${reason}, channels-change site=${site}): ${err.message}`);
      }
    }
    try {
      await pullPayoutsNow(start, end);
    } catch (err) {
      console.error(`open-month warmer (${reason}, payouts): ${err.message}`);
    }
    console.log(`open-month warmer (${reason}): ${VALID_SITES.length} sites in ${Math.round((Date.now() - t0) / 1000)}s`);
  } finally {
    warmerRunning = false;
  }
}
function startOpenMonthWarmer() {
  if (process.env.OPEN_MONTH_WARMER === 'off') return;
  setTimeout(() => warmOpenMonthOnce('boot').catch((err) => console.error('open-month warmer failed:', err.message)), 25000);
  setInterval(() => {
    const { hour } = jerusalemNow();
    if (hour < 6 || hour >= 23) return;
    warmOpenMonthOnce('timer').catch((err) => console.error('open-month warmer failed:', err.message));
  }, WARM_EVERY_MS).unref();
}

async function upgradeClosedMonths() {
  const now = new Date();
  const year = now.getUTCFullYear();
  const months = [];
  const todayUTC = now.toISOString().slice(0, 10);
  for (let m = 0; m < now.getUTCMonth(); m++) {
    const start = new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(year, m + 1, 1)).toISOString().slice(0, 10);
    if (end < todayUTC) months.push([start, end]); // the 1st itself: not over everywhere yet
  }
  let pulled = 0;
  // Newest months first: those are the ones people look at.
  for (const [start, end] of months.reverse()) {
    for (const site of VALID_SITES) {
      try {
        const { cache } = await getWithMonthCache(
          { site, start, end, compare: ['yoy', 'mom'], refresh: false },
          () => buildDataResponse({ site, start, end, compare: ['yoy', 'mom'] })
        );
        if (cache === 'miss') pulled++;
      } catch (err) {
        console.error(`month upgrade sweep (site=${site} ${start}): ${err.message}`);
      }
    }
  }
  console.log(`month upgrade sweep: checked ${months.length * VALID_SITES.length} site-months, pulled ${pulled} new; outdated ones are being re-pulled in the background`);
}
