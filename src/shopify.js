// Shopify Admin API access via the standard Authorization Code Grant, plus
// a small GraphQL request helper with basic throttle-retry handling.
//
// Each store (com / eu / il) is configured through environment variables —
// see .env.example / README.md for the exact names.
//
// WHY NOT client_credentials? That grant is what the backend originally
// used, and it's documented by Shopify's own developer community as
// unreliable for paid/production stores: token issuance can succeed while
// the `orders` field itself still comes back ACCESS_DENIED, regardless of
// which scopes are configured on the app. This is a known rough edge in the
// still-new (as of 2026) Dev-Dashboard custom-app model. The Authorization
// Code Grant below is what Shopify's own docs recommend for backend/server
// apps, doesn't have that problem, and produces a token that never expires
// — so there's no 24h refresh logic to maintain either.
//
// One-time setup per store: visit GET /auth/<site> in a browser while
// logged into that store's Shopify admin, approve the scopes, and you'll
// land on /auth/callback showing a permanent access token. Copy that into
// Render as SHOPIFY_<SITE>_ACCESS_TOKEN. See README.md.

const orderDayCache = require('./order-day-cache');

const API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-07';
// read_reports added 2026-08-24 for fetchSalesReversals() (shopifyqlQuery) —
// re-authorizing each store (visit /auth/<site> again) is required to mint a
// new token carrying this scope; the old tokens only have the first three.
// shopifyqlQuery also requires Shopify's separate Level 2 protected customer
// data approval on the app itself — see README.md.
//
// read_customers added 2026-09-06 for fetchOrdersForTierRevenue() (Section
// 8's Net Sales-by-tier column) — the Order.customer.email field is
// ACCESS_DENIED without it. Same deal as read_reports above: every store's
// token predates this scope, so all 3 (com/eu/il) need re-authorizing again
// (visit /auth/<site>, approve, paste the new token into Render) before this
// feature can work — tokens minted before this change will get ACCESS_DENIED
// on the `customer` field specifically, not a hard failure of the whole
// query. customer.email also counts as Shopify's protected customer data
// (same category as read_reports/ShopifyQL needed) — if the already-granted
// Level 2 approval on the app doesn't cover this field, Shopify's OAuth
// consent screen or a later API response will say so explicitly.
// read_discounts added 2026-10-08 for fetchCollabsCodeSales() (Section 4's
// Collabs Affiliate Avg order): it lists the Shopify Collabs creator codes.
// Same deal as above — each store's token has to be re-authorized (visit
// /auth/<site>, approve, paste the new token into Render) before it works;
// until then that one figure shows "—" and nothing else is affected.
const SCOPES = 'read_orders,read_products,read_inventory,read_reports,read_customers,read_discounts';

function getSiteConfig(site) {
  const key = site.toUpperCase();
  const domain = process.env[`SHOPIFY_${key}_DOMAIN`];
  const clientId = process.env[`SHOPIFY_${key}_CLIENT_ID`];
  const clientSecret = process.env[`SHOPIFY_${key}_CLIENT_SECRET`];
  const accessToken = process.env[`SHOPIFY_${key}_ACCESS_TOKEN`];
  if (!domain || !clientId || !clientSecret) {
    throw new Error(
      `Missing Shopify app config for site "${site}". Expected env vars ` +
        `SHOPIFY_${key}_DOMAIN, SHOPIFY_${key}_CLIENT_ID, SHOPIFY_${key}_CLIENT_SECRET.`
    );
  }
  return { site, domain, clientId, clientSecret, accessToken };
}

// Builds the URL to send the merchant to for the one-time authorization.
function getAuthorizeUrl(site, redirectUri) {
  const { domain, clientId } = getSiteConfig(site);
  const url = new URL(`https://${domain}/admin/oauth/authorize`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('scope', SCOPES);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', site);
  return url.toString();
}

// Exchanges the one-time `code` from the callback for a permanent
// (non-expiring) offline access token.
async function exchangeCodeForToken(site, code) {
  const { domain, clientId, clientSecret } = getSiteConfig(site);
  const res = await fetch(`https://${domain}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Token exchange failed for "${site}" (${res.status}): ${text}`);
  }

  const data = await res.json();
  return data.access_token;
}

async function graphql(site, query, variables = {}, attempt = 0) {
  const { domain, accessToken } = getSiteConfig(site);

  if (!accessToken) {
    const key = site.toUpperCase();
    throw new Error(
      `No access token on file for site "${site}". Visit /auth/${site} once, approve the ` +
        `Shopify authorization screen, then add the resulting token to Render as ` +
        `SHOPIFY_${key}_ACCESS_TOKEN.`
    );
  }

  // 2026-10-29 review: a 90 s timeout per request, and a transient network
  // error / 5xx is retried a few times instead of failing the whole sync.
  let res;
  try {
    res = await fetch(`https://${domain}/admin/api/${API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': accessToken,
      },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(90000),
    });
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      return graphql(site, query, variables, attempt + 1);
    }
    throw err;
  }
  if (res.status >= 500 && attempt < 3) {
    await res.text().catch(() => {});
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    return graphql(site, query, variables, attempt + 1);
  }

  if (res.status === 429 && attempt < 5) {
    const retryAfter = Number(res.headers.get('Retry-After') || '1');
    await new Promise((r) => setTimeout(r, retryAfter * 1000));
    return graphql(site, query, variables, attempt + 1);
  }

  // Read as text first, not res.json() directly — a non-2xx response from
  // Shopify (or an intermediary proxy) isn't guaranteed to be JSON, and
  // res.json() throwing here produces an opaque "Unexpected token" crash
  // that hides the real problem. Fixed 2026-09-06 after that exact failure
  // mode surfaced (see the .some() fix below for the other half of it).
  const rawText = await res.text();
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    throw new Error(
      `Shopify returned a non-JSON response for "${site}" (status ${res.status}): ${rawText.slice(0, 300)}`
    );
  }

  if (body.errors) {
    // body.errors is normally an array of {message, extensions} objects, but
    // Shopify (and proxies in front of it) can return it as a plain string
    // for some error classes (auth failures, malformed requests) — that
    // shape broke `.some()` here outright (TypeError: body.errors.some is
    // not a function), which masked the real underlying Shopify error
    // message entirely. Fixed 2026-09-06 by normalizing to an array first.
    const errorsArray = Array.isArray(body.errors)
      ? body.errors
      : [{ message: typeof body.errors === 'string' ? body.errors : JSON.stringify(body.errors) }];
    const throttled = errorsArray.some((e) => e && e.extensions && e.extensions.code === 'THROTTLED');
    if (throttled && attempt < 8) {
      // Wait for the points this query needs to restore (Shopify reports
      // both in extensions.cost) rather than a fixed guess — matters now
      // that order pages are fetched several at a time (2026-10-19).
      const cost = body.extensions && body.extensions.cost;
      const ts = cost && cost.throttleStatus;
      let waitMs = 1000 * (attempt + 1);
      if (ts && ts.restoreRate > 0) {
        const need = (cost.requestedQueryCost || 0) - (ts.currentlyAvailable || 0);
        waitMs = Math.min(10000, Math.max(250, Math.ceil((need / ts.restoreRate) * 1000) + 150 * (attempt + 1)));
      }
      ordersStats.throttled++;
      await new Promise((r) => setTimeout(r, waitMs));
      return graphql(site, query, variables, attempt + 1);
    }
    // QA 2026-11-12: Shopify sometimes answers a valid query with a one-off
    // "Error executing query" / INTERNAL_SERVER_ERROR (seen on ND.IL's
    // returns) — retried twice before giving up.
    const internal = errorsArray.some((e) => e && (/Error executing query/i.test(e.message || '') || (e.extensions && e.extensions.code === 'INTERNAL_SERVER_ERROR')));
    if (internal && attempt < 2) {
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      return graphql(site, query, variables, attempt + 1);
    }
    throw new Error(`Shopify GraphQL error for "${site}": ${JSON.stringify(body.errors)}`);
  }

  return body.data;
}

// ---------------------------------------------------------------------------
// Faster order fetching (2026-10-19, Tomer: "how can we improve the loading
// time for syncing data?"). Order lists come 100 per page; ND.COM's month to
// date is ~70 pages, and they used to be requested strictly one after
// another (~68s per ND.COM sync, measured live Oct 19). The date range is
// now split into day chunks that are paged at the same time, with at most
// ORDER_PAGE_CONCURRENCY page requests in flight per store (shared by every
// order fetch — current period, YoY, MoM, Yotpo tier revenue). Each chunk
// keeps Shopify's own created_at sort and the chunks are joined in date
// order, so the result is the same list of orders as before, in the same
// order. Throttling is handled in graphql() above (waits for the points it
// needs, up to 8 tries).
const ORDER_PAGE_CONCURRENCY = Math.max(1, Number(process.env.SHOPIFY_ORDER_CONCURRENCY) || 6);
const MAX_ORDER_CHUNKS = 12;
const ordersStats = { throttled: 0 };
const orderSlots = new Map(); // site -> { active, waiting: [] }
async function withOrderSlot(site, fn) {
  let s = orderSlots.get(site);
  if (!s) { s = { active: 0, waiting: [] }; orderSlots.set(site, s); }
  if (s.active >= ORDER_PAGE_CONCURRENCY) await new Promise((r) => s.waiting.push(r));
  else s.active++;
  try {
    return await fn();
  } finally {
    const next = s.waiting.shift();
    if (next) next(); else s.active--;
  }
}
// [startISO, endISO) as consecutive [a, b) day chunks (plain YYYY-MM-DD).
function splitDateRange(startISO, endISO) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(startISO) || !re.test(endISO)) return [[startISO, endISO]];
  const day = 86400000;
  const a = Date.parse(startISO + 'T00:00:00Z'), b = Date.parse(endISO + 'T00:00:00Z');
  const days = Math.round((b - a) / day);
  if (!(days > 1)) return [[startISO, endISO]];
  const n = Math.min(MAX_ORDER_CHUNKS, days);
  const size = Math.ceil(days / n);
  const out = [];
  for (let t = a; t < b; t += size * day) {
    const u = Math.min(b, t + size * day);
    out.push([new Date(t).toISOString().slice(0, 10), new Date(u).toISOString().slice(0, 10)]);
  }
  return out;
}
// Shopify's order search reads a plain date in `created_at:<DATE` as "up to
// the END of DATE" (checked live 2026-10-19 on ND.COM: created_at:>=2026-10-01
// created_at:<2026-10-02 returned 1,222 orders = Oct 1 + Oct 2, while Oct 1
// alone is 633). So [start, end) is written as >= start and <= the day
// before end. This also fixes the old single query, which picked up the
// whole `end` day too (e.g. September's figures included Oct 1's orders).
function orderSearchQuery(startISO, endISO, voided = false) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const st = voided ? 'financial_status:voided' : '-financial_status:voided';
  if (!re.test(endISO)) return `created_at:>=${startISO} created_at:<${endISO} ${st}`;
  const last = new Date(Date.parse(endISO + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  return `created_at:>=${startISO} created_at:<=${last} ${st}`;
}
// Every order created in [startISO, endISO) (voided orders excluded), for
// the given orders query.
async function fetchOrdersRangeLive(site, query, startISO, endISO, label, { voided = false, quiet = false } = {}) {
  const t0 = Date.now();
  const thr0 = ordersStats.throttled;
  let pages = 0;
  const chunks = splitDateRange(startISO, endISO);
  const lists = await Promise.all(chunks.map(async ([a, b]) => {
    const searchQuery = orderSearchQuery(a, b, voided);
    const orders = [];
    let cursor = null;
    let hasNextPage = true;
    while (hasNextPage) {
      const data = await withOrderSlot(site, () => graphql(site, query, { cursor, searchQuery }));
      pages++;
      const { edges, pageInfo } = data.orders;
      for (const edge of edges) orders.push(edge.node);
      hasNextPage = pageInfo.hasNextPage;
      cursor = pageInfo.endCursor;
    }
    return orders;
  }));
  // Belt and braces: never count an order twice even if two chunks overlap.
  const seen = new Set();
  const all = [];
  for (const list of lists) for (const o of list) {
    if (o.id) { if (seen.has(o.id)) continue; seen.add(o.id); }
    all.push(o);
  }
  if (!quiet) console.log(`shopify orders ${label} site=${site} ${startISO}..${endISO}: ${all.length} orders, ${pages} pages, ${chunks.length} chunks, ${Date.now() - t0}ms (throttle retries during: ${ordersStats.throttled - thr0})`);
  return all;
}

// Same result as fetchOrdersRangeLive, but days that were pulled before are
// reused from the Postgres per-day cache (src/order-day-cache.js): the last few
// days and days too old to store are pulled live as before, older stored days
// are read from the database, and a stored day that has expired is pulled
// again (one query per day) and stored. Any database problem -> live pull.
async function fetchOrdersChunked(site, query, startISO, endISO, label, opts = {}) {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  if (!orderDayCache.enabled() || !re.test(startISO) || !re.test(endISO) || endISO <= startISO) {
    return fetchOrdersRangeLive(site, query, startISO, endISO, label, opts);
  }
  const days = orderDayCache.listDays(startISO, endISO);
  if (days.length > orderDayCache.MAX_RANGE_DAYS) return fetchOrdersRangeLive(site, query, startISO, endISO, label, opts);
  const t0 = Date.now();
  const kind = String(label);
  const qkey = orderDayCache.qkeyOf(query, !!opts.voided);
  const today = orderDayCache.todayISO();
  let stored;
  try {
    stored = orderDayCache.isFresh() ? new Map() : await orderDayCache.readDays(site, qkey, startISO, endISO);
  } catch (err) {
    console.error(`order-day-cache: read failed (${err.message}) — pulling from Shopify`);
    return fetchOrdersRangeLive(site, query, startISO, endISO, label, opts);
  }
  const quiet = { ...opts, quiet: true };
  const jobs = []; // in day order
  const counts = { cached: 0, pulled: 0, live: 0 };
  let liveRun = null;
  const flushLive = () => {
    if (!liveRun) return;
    const run = liveRun;
    counts.live += run.days.length;
    jobs.push(() => fetchOrdersRangeLive(site, query, run.days[0], orderDayCache.nextDay(run.days[run.days.length - 1]), label, quiet));
    liveRun = null;
  };
  for (const d of days) {
    const pol = orderDayCache.policyFor(kind, d, today);
    if (pol === 'live' || pol === 'skip') {
      if (!liveRun) liveRun = { days: [] };
      liveRun.days.push(d);
      continue;
    }
    flushLive();
    const row = stored.get(d);
    if (row && Date.now() - row.fetchedAt < pol) {
      counts.cached++;
      jobs.push(async () => row.orders);
    } else {
      counts.pulled++;
      jobs.push(async () => {
        const orders = await fetchOrdersRangeLive(site, query, d, orderDayCache.nextDay(d), label, quiet);
        orderDayCache.writeDay(site, qkey, kind, d, orders).catch((err) => console.error(`order-day-cache: write ${site} ${d} failed:`, err.message));
        return orders;
      });
    }
  }
  flushLive();
  const lists = await Promise.all(jobs.map((j) => j()));
  const seen = new Set();
  const all = [];
  for (const list of lists) for (const o of list) {
    if (o.id) { if (seen.has(o.id)) continue; seen.add(o.id); }
    all.push(o);
  }
  console.log(`shopify orders ${label} site=${site} ${startISO}..${endISO}: ${all.length} orders, days: ${counts.cached} from cache, ${counts.pulled} pulled+stored, ${counts.live} live, ${Date.now() - t0}ms`);
  orderDayCache.pruneOccasionally().catch(() => {});
  return all;
}

const ORDERS_QUERY = `
  query OrdersForRange($cursor: String, $searchQuery: String!) {
    orders(first: 100, after: $cursor, query: $searchQuery, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          createdAt
          cancelledAt
          tags
          sourceName
          sourceIdentifier
          taxesIncluded
          totalTaxSet { shopMoney { amount } }
          presentmentCurrencyCode
          currentSubtotalPriceSet { shopMoney { amount } }
          subtotalPriceSet { shopMoney { amount } }
          totalDiscountsSet { shopMoney { amount currencyCode } presentmentMoney { amount } }
          discountApplications(first: 30) {
            nodes {
              __typename
              index
              targetType
              ... on DiscountCodeApplication { code value { __typename ... on MoneyV2 { amount currencyCode } } }
              ... on AutomaticDiscountApplication { title }
              ... on ManualDiscountApplication { title }
              ... on ScriptDiscountApplication { title }
            }
          }
          shippingLines(first: 5) {
            nodes { discountAllocations { allocatedAmountSet { shopMoney { amount } } discountApplication { index } } }
          }
          shippingAddress { countryCode }
          fulfillmentOrders(first: 5) { nodes { assignedLocation { name } } }
          lineItems(first: 100) {
            edges {
              node {
                title
                quantity
                currentQuantity
                requiresShipping
                originalTotalSet { shopMoney { amount } }
                discountAllocations { allocatedAmountSet { shopMoney { amount } } discountApplication { index } }
                taxLines { rate priceSet { shopMoney { amount } } }
                variant { id price compareAtPrice }
                lineItemGroup { id title quantity }
              }
            }
          }
          refunds {
            createdAt
            refundLineItems(first: 100) {
              edges {
                node {
                  quantity
                  subtotalSet { shopMoney { amount } }
                  lineItem { title }
                }
              }
            }
          }
        }
      }
    }
  }
`;

// Fetches every order created in [startISO, endISO) for a site, following
// pagination. startISO/endISO are plain 'YYYY-MM-DD' dates.
//
// -status:cancelled (added 2026-08-24, NARROWED to -financial_status:voided
// on 2026-08-25 — read this note before touching this filter again):
//
// The original bug (Tomer: ND.EU's Gross Sales tile reading higher than
// Shopify's own Analytics home figure for the same range — dashboard sync:
// 633 orders / higher gross sales; Shopify's "Gross sales" panel for Aug
// 1-24, 2026: 623 orders / 71,583.46 EUR) was real: a handful of orders each
// period are Shopify order "swaps" created by a returns/exchange app (order
// notes carry `_swap-request-token`/`_swap-checkout-token`) that get
// immediately Voided (no payment ever captured) with a €0.00 net total.
// aggregate() (src/aggregate.js) sums each line item's `originalTotalSet` —
// the PRE-cancellation value — with no check on the order's status at all,
// so it kept counting these voided placeholder orders' full original value
// even though no sale ever actually happened.
//
// The FIRST fix (`-status:cancelled`) over-corrected: `status:cancelled` on
// Shopify also matches orders that were legitimately sold (payment
// captured, financial_status `refunded`/`partially_refunded`) and then
// cancelled — those orders' ORIGINAL sale amount is still counted in
// Shopify's own Gross Sales (the refund shows up separately, in "Sales
// reversals" — see fetchSalesReversals below, which server.js already uses
// as the authoritative Returns figure). Excluding ALL `status:cancelled`
// orders wholesale therefore threw away real, already-completed sales, not
// just the never-paid swap placeholders — confirmed 2026-08-25 when Tomer
// reported ND.COM's live Gross Sales reading LOWER than Shopify's own figure
// by $18,622.41 on a $489,596.45 base (Aug 1-25, 2026), the opposite
// direction from the original EU bug and a much bigger gap than a handful of
// swap orders could explain on COM's order volume — a sign real sales were
// being dropped, not just void placeholders.
//
// The fix: exclude by `financial_status:voided` instead of `status:
// cancelled`. A voided order never had a payment captured — it never became
// a completed sale, matching exactly what Shopify's own Gross Sales figure
// excludes. A cancelled-but-refunded order keeps its original gross value
// here (correct), with the refund still captured via fetchSalesReversals's
// separate sales_reversals pull — no double counting, since
// applySalesReversals() in server.js overrides aggregate()'s own
// refund-derived returns_total with that authoritative figure regardless of
// which orders this function returns. This applies to both the current
// period and the YoY/MoM comparison periods (see fetchOrdersLight below)
// since both use the same aggregate() gross_sales calculation.
async function fetchOrders(site, startISO, endISO) {
  return fetchOrdersWithLocations(site, startISO, endISO, 'full');
}
// Pick & Pack (2026-11-16): ORDERS_QUERY reads each order's fulfillment
// location (fulfillmentOrders), which needs the fulfillment-order read
// scopes. If a store's token doesn't have them, the orders are pulled
// without it (the dashboard then keeps the P&L sheet's Pick & Pack figure)
// instead of failing the whole sync. Second try (ND.EU / ND.IL's tokens
// have no fulfillment-order scopes, 2026-11-17): the location of each
// order's fulfillments (shipped orders only).
const FO_LINE = /\n\s*fulfillmentOrders\(first: 5\) \{ nodes \{ assignedLocation \{ name \} \} \}/;
const ORDERS_QUERY_FULFILLMENTS = ORDERS_QUERY.replace(FO_LINE, '\n          fulfillments(first: 5) { location { name } }');
const ORDERS_QUERY_NO_FO = ORDERS_QUERY.replace(FO_LINE, '');
const locationQueryLevel = new Map(); // site -> 0 fulfillmentOrders, 1 fulfillments, 2 none
const accessDenied = (err) => /access denied|ACCESS_DENIED|fulfillmentOrder|fulfillments/i.test(String(err && err.message));
async function fetchOrdersWithLocations(site, startISO, endISO, label, opts) {
  const queries = [ORDERS_QUERY, ORDERS_QUERY_FULFILLMENTS, ORDERS_QUERY_NO_FO];
  for (let lvl = locationQueryLevel.get(site) || 0; lvl < queries.length; lvl++) {
    try {
      const out = await fetchOrdersChunked(site, queries[lvl], startISO, endISO, label, opts);
      locationQueryLevel.set(site, lvl);
      return out;
    } catch (err) {
      if (lvl === queries.length - 1 || !accessDenied(err)) throw err;
      console.error(`shopify orders: ${lvl === 0 ? 'fulfillment orders' : 'fulfillment locations'} not readable for site=${site} (${String(err.message).slice(0, 200)}) — ${lvl === 0 ? 'trying fulfillments' : 'pulling without locations'}`);
    }
  }
  return fetchOrdersChunked(site, ORDERS_QUERY_NO_FO, startISO, endISO, label, opts);
}
// Only the voided orders of [startISO, endISO) — same full query. Used for the
// Discounts Breakdown's split only (2026-11-04): Shopify's sales report counts
// a voided order's discounts (then reverses the sale), so Key Metrics'
// Discounts includes them (ND.EU May 2026: report 1,137 orders = 1,118 + 19
// voided).
async function fetchVoidedOrders(site, startISO, endISO) {
  return fetchOrdersWithLocations(site, startISO, endISO, 'voided', { voided: true });
}

// Minimal per-order query for Section 8's Net Sales-by-tier column (added
// 2026-09-06) — needs exactly 3 things per order: the customer's email (to
// join against yotpo_customers.current_tier — see getYotpoCustomerTierMap in
// src/yotpo.js), lineItems' originalTotalSet (summed = gross sales, same
// definition aggregate() uses), and totalDiscountsSet (net = gross -
// discounts, again matching aggregate()'s definition exactly so this
// column's numbers mean the same thing as the rest of the dashboard's Net
// Sales). Deliberately excludes everything ORDERS_QUERY/ORDERS_QUERY_LIGHT
// fetch that isn't needed here (tags, refunds, shippingAddress, product
// titles/quantities) — this is a separate, isolated query so this new
// feature can't regress the existing (already carefully tuned, rate-limit-
// sensitive) order-fetching paths above.
//
// REQUIRES the read_customers scope (added to SCOPES above alongside this
// feature) — a store whose access token predates that scope will get
// ACCESS_DENIED specifically on the `customer` field. See the SCOPES comment
// above for the re-authorization steps needed per store.
const ORDERS_QUERY_TIER_REVENUE = `
  query OrdersForTierRevenue($cursor: String, $searchQuery: String!) {
    orders(first: 100, after: $cursor, query: $searchQuery, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          customer { email }
          totalDiscountsSet { shopMoney { amount } }
          lineItems(first: 100) {
            edges {
              node {
                originalTotalSet { shopMoney { amount } }
              }
            }
          }
        }
      }
    }
  }
`;

// Same date-range/pagination/voided-order filtering as fetchOrders above
// (see that function's long comment for why -financial_status:voided is the
// right exclusion) — kept as a separate function rather than a parameter on
// fetchOrders so callers of the existing function are never at risk of
// picking up this query's shape by accident.
async function fetchOrdersForTierRevenue(site, startISO, endISO) {
  return fetchOrdersChunked(site, ORDERS_QUERY_TIER_REVENUE, startISO, endISO, 'tier');
}

// ChatGPT Ads revenue (2026-12-23, Tomer: "you are pulling the data from the
// Orichi ChatGPT Ads Pixel app in Shopify under Performance under Campaigns
// pull the total revenue"). The Orichi app marks every order it attributes to
// ChatGPT on the order itself — a `_ocutm` note attribute holding JSON with
// src "chatgpt.com" — and its Campaigns
// total is the sum of those orders' total price (checked against its Orders
// tab: order total incl. shipping and tax, e.g. #343913 $52.63). Read the
// same marks here, so the dashboard's number is Orichi's number. Kept as its
// own light query (id, cancelledAt, totalPrice, note attributes) so it can't
// touch the tuned order-fetching paths above; the 'light' label also lets the
// per-day cache keep past days.
const ORDERS_QUERY_CHATGPT = `
  query OrdersForChatgptAds($cursor: String, $searchQuery: String!) {
    orders(first: 100, after: $cursor, query: $searchQuery, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          cancelledAt
          totalPriceSet { shopMoney { amount } }
          customAttributes { key value }
        }
      }
    }
  }
`;
const CHATGPT_SOURCE = /chatgpt|openai/i;
// Orichi's own mark: the `_ocutm` note attribute (JSON) its pixel writes on the
// order, with src "chatgpt.com". A bare `utm_source` attribute is NOT Orichi's
// (any ChatGPT link carries utm_source=chatgpt.com, and a store without the
// Orichi pixel has it too), so it is only counted for the log below.
function isOrichiChatgptOrder(order) {
  const attrs = Array.isArray(order && order.customAttributes) ? order.customAttributes : [];
  for (const a of attrs) {
    if (!a || a.key !== '_ocutm') continue;
    try {
      const j = JSON.parse(a.value);
      if (j && CHATGPT_SOURCE.test(String(j.src || ''))) return true;
    } catch (err) { /* malformed attribute: not marked */ }
  }
  return false;
}
function hasChatgptUtmSource(order) {
  const attrs = Array.isArray(order && order.customAttributes) ? order.customAttributes : [];
  return attrs.some((a) => a && a.key === 'utm_source' && CHATGPT_SOURCE.test(String(a.value || '')));
}
// { revenue, orders } of the period's Orichi-marked ChatGPT orders (cancelled
// orders left out). Zero orders on a site means the Orichi pixel isn't
// tracking there (or no ChatGPT sales yet) — the caller keeps Triple Whale's
// number in that case. Logs the Orichi-marked total next to the orders that
// only carry the generic utm_source, to check against the app's own total.
async function fetchChatgptAdsRevenue(site, startISO, endISO) {
  const orders = await fetchOrdersChunked(site, ORDERS_QUERY_CHATGPT, startISO, endISO, 'light');
  let revenue = 0, count = 0, utmRevenue = 0, utmCount = 0;
  for (const o of orders) {
    if (!o || o.cancelledAt) continue;
    const total = Number(o.totalPriceSet && o.totalPriceSet.shopMoney && o.totalPriceSet.shopMoney.amount) || 0;
    if (isOrichiChatgptOrder(o)) { revenue += total; count += 1; }
    else if (hasChatgptUtmSource(o)) { utmRevenue += total; utmCount += 1; }
  }
  console.log(`chatgpt ads site=${site} ${startISO}..${endISO}: Orichi-marked ${count} orders $${revenue.toFixed(2)}; utm_source only (not counted) ${utmCount} orders $${utmRevenue.toFixed(2)}`);
  return { revenue: Math.round(revenue * 100) / 100, orders: count };
}

// Slimmed-down version of ORDERS_QUERY for the YoY/MoM comparison periods.
// aggregate() in src/aggregate.js reads gross_sales/orders (via lineItems +
// totalDiscountsSet) AND per-product gross_sales (via lineItems.title) off
// the comparison periods' orders — by_country/units are computed but
// discarded by buildDataResponse() for yoy/mom (returns_total comes from
// fetchSalesReversals below, for all 3 periods, not from this query), so
// there's no reason to pay for shippingAddress/tags on those two fetches (and
// originally no reason to pay for refunds either — see the note on
// units_returned below for why that changed). Each excluded field adds real
// GraphQL query cost per order, and doing all 3 periods (current + yoy + mom)
// concurrently means they compete for the same per-shop rate-limit budget —
// the lighter this query, the less that concurrency causes THROTTLED
// retries. `title` was added 2026-08-24 to support real per-product YoY/MoM
// on Section 2 (see attachProductChange() in server.js) — it's a cheap
// scalar per line item, not the expensive part of the original full query
// (that was refunds/shippingAddress/tags), so this shouldn't meaningfully
// change the latency this lighter query was built to fix.
// (Fields left out here are simply undefined on the returned node;
// aggregate() already treats refunds/shippingAddress/tags as optional via
// `|| []` / `?.`, so it runs unmodified against these lighter objects.
// returnsTotal still comes out as 0 off this query even with refunds now
// fetched (see below) since `subtotalSet` still isn't requested — harmless,
// since server.js overrides returns_total with the true sales_reversals
// figure for every period and never reads a store-wide returns_total off a
// comparison period. unitsSold/per-product units_sold USED TO be 0/NaN here
// too before the `quantity` field below was added — see that note for why a
// comparison period's per-product unit counts are now needed.
//
// unitsReturned USED TO always come out as 0 here too (refunds weren't
// fetched at all) — added 2026-09-07 per Tomer's request to build live
// YoY/MoM for the "Units Returned" tile. See the `refunds` field below for
// exactly what was added and why it's still much lighter than reverting to
// ORDERS_QUERY's full refund shape.)
// `quantity` added 2026-08-25 alongside the ND.IL retail-price COGS feature
// (see fetchProductRetailPrices/RETAIL_COGS_SITES in server.js) — computing a
// period's implied retail value (units sold x current catalog price, per
// product) needs per-product UNIT COUNTS for the YoY/MoM comparison periods
// too, not just the current period (which already had quantity via the full
// ORDERS_QUERY). Same cheap-scalar reasoning as when `title` was added here
// on 2026-08-24: this is a plain per-line-item integer, not one of the
// expensive fields (refunds/shippingAddress/tags) that were stripped out to
// fix the original sync-timeout bug, so it shouldn't reintroduce that risk.
//
// `refunds { refundLineItems { quantity } }` added 2026-09-07 per Tomer's
// request to build live YoY/MoM for the "Units Returned" KPI tile. This was
// deliberately left out when this query was first built (see the comment
// block above this one) — a comparison period's units-returned always came
// back exactly 0 without it, which is why units_returned_change was
// deliberately NOT added to server.js's yoy/mom blocks alongside
// discounts_change/returns_change/units_sold_change earlier today. This is a
// narrower addition than reverting to the full ORDERS_QUERY though: only
// `quantity` per refund line item, no `subtotalSet`/`lineItem.title`/
// `createdAt` (this query only ever needs a store-wide unit COUNT for
// yoy/mom, never a $ value or per-product breakdown for those periods — see
// aggregate() in src/aggregate.js, which already discards everything else
// off a refund except quantity and subtotalSet, and returns_total gets
// overridden by the authoritative fetchSalesReversals figure regardless).
// Still meaningfully lighter than ORDERS_QUERY's full refund shape.
const ORDERS_QUERY_LIGHT = `
  query OrdersForRangeLight($cursor: String, $searchQuery: String!) {
    orders(first: 100, after: $cursor, query: $searchQuery, sortKey: CREATED_AT) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          totalDiscountsSet { shopMoney { amount } }
          lineItems(first: 100) {
            edges {
              node {
                title
                quantity
                originalTotalSet { shopMoney { amount } }
                lineItemGroup { id title quantity }
              }
            }
          }
          refunds {
            refundLineItems(first: 100) {
              edges {
                node {
                  quantity
                }
              }
            }
          }
        }
      }
    }
  }
`;

// Same as fetchOrders, but for callers (YoY/MoM comparisons) that only need
// gross/net sales + order count out of aggregate() — see ORDERS_QUERY_LIGHT.
// -financial_status:voided (narrowed from -status:cancelled 2026-08-25) —
// see the full note on fetchOrders above; comparison periods need the same
// exclusion so YoY/MoM % changes aren't comparing a voided-inclusive current
// period against a voided-inclusive (or differently-polluted) prior period.
async function fetchOrdersLight(site, startISO, endISO) {
  return fetchOrdersChunked(site, ORDERS_QUERY_LIGHT, startISO, endISO, 'light');
}

// Shopify's own "Sales reversals" figure (ShopifyQL), used as the
// authoritative Returns number instead of the Orders-API approximation
// above. Confirmed 2026-08-24 (Tomer: "you should pull the number from
// Shopify Sales reversals number") that the Orders-API approach — refunds
// attached to orders CREATED in the window — undercounts real returns by
// ~69% for a normal period, because Shopify attributes a sales reversal by
// the REFUND date, not the order's creation date. This queries that same
// figure Shopify itself reports.
//
// Requires the read_reports access scope AND Shopify's Level 2 protected
// customer data approval on the app (shopifyqlQuery touches customer/order
// data) — see README.md for the one-time setup Tomer needs to do in the
// Shopify Partner/Dev Dashboard before this will work. Until that's done,
// this will throw an ACCESS_DENIED-style GraphQL error.
async function fetchSalesReversals(site, startISO, endISOExclusive) {
  // ShopifyQL's UNTIL is inclusive of the given day (confirmed empirically);
  // this file's start/end convention is end-EXCLUSIVE (matches the
  // created_at:< filters above), so step back one day to convert.
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  // quantity_returned added 2026-10-29 (code review): Units Returned now comes
  // from here too, by refund date like the Returns $ figure — it used to count
  // refunds on orders CREATED in the period, so last year's orders (a year of
  // refunds) made Units Returned YoY read far too negative.
  const shopifyqlQueryString = `FROM sales SHOW sales_reversals, quantity_returned SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query SalesReversals($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  let data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
  let result = data.shopifyqlQuery;
  let withUnits = true;
  if (result.parseErrors && result.parseErrors.length) {
    // Safety net: if quantity_returned isn't accepted here, fall back to the
    // Returns $ figure alone (units then stay on the Orders-API count).
    const plain = `FROM sales SHOW sales_reversals SINCE ${startISO} UNTIL ${untilISO}`;
    console.error(`ShopifyQL rejected quantity_returned for "${site}" (${result.parseErrors.join('; ')}) — retrying without it`);
    data = await graphql(site, gqlQuery, { q: plain });
    result = data.shopifyqlQuery;
    withUnits = false;
    if (result.parseErrors && result.parseErrors.length) {
      throw new Error(`ShopifyQL parse error for "${site}" (query: ${plain}): ${result.parseErrors.join('; ')}`);
    }
  }
  const rows = result.tableData.rows;
  if (!rows || !rows.length) return { value: 0, units: withUnits ? 0 : null };
  // BUG FIXED 2026-08-24: `rows` is an array of ROW OBJECTS keyed by column
  // name (e.g. { "sales_reversals": "-23994.49" }), NOT an array of arrays —
  // confirmed against a live shopifyqlQuery call. The original `rows[0][0]`
  // silently read `undefined` off that object (array-index 0 on a plain
  // object), so Number(undefined) produced NaN, which JSON.stringify turns
  // into `null` on the wire — that's what showed up as returns_total/
  // net_sales/average_order_value all coming back null in production, with
  // no thrown error (since NaN propagates through arithmetic instead of
  // throwing). Reading via Object.values() rather than the literal column
  // name keeps this working even if Shopify ever aliases the column.
  // Shopify returns the value as a negative number (it reduces sales); this
  // file's convention is a positive "returns" figure that gets SUBTRACTED,
  // so flip the sign here rather than at every call site.
  const row = rows[0];
  const pick = (name, idx) => (Array.isArray(row) ? row[idx] : (name in row ? row[name] : Object.values(row)[idx]));
  const units = withUnits ? pick('quantity_returned', 1) : null;
  return {
    value: Math.abs(Number(pick('sales_reversals', 0))),
    units: units == null || units === '' || Number.isNaN(Number(units)) ? null : Math.abs(Number(units)),
  };
}

// Shopify's own Cost of Goods Sold figure (ShopifyQL), pulled the same way
// as fetchSalesReversals above. Added 2026-08-24 per Tomer's request ("the
// COGS number isn't correct, you should pull it from Shopify as well") — the
// dashboard's COGS tile previously came only from the P&L Google Sheet
// (a manually maintained figure), with no live-sync path at all. That was
// documented as something this backend "genuinely can't" supply, which was
// true for the plain Orders API (it doesn't expose per-item cost) but not
// for ShopifyQL's dedicated `cost_of_goods_sold` metric under `FROM sales`.
// Confirmed live via a test query
// (`FROM sales SHOW gross_sales, cost_of_goods_sold, gross_profit`) that
// this field exists and returns real data for this shop — it relies on each
// product variant's "cost per item" being set in Shopify; a variant with no
// cost set contributes $0 here, same limitation Shopify's own reports have.
async function fetchCostOfGoodsSold(site, startISO, endISOExclusive) {
  // Same UNTIL-is-inclusive conversion as fetchSalesReversals above.
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  const shopifyqlQueryString = `FROM sales SHOW cost_of_goods_sold SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query CostOfGoodsSold($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  const data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(
      `ShopifyQL parse error for "${site}" (query: ${shopifyqlQueryString}): ${result.parseErrors.join('; ')}`
    );
  }
  const rows = result.tableData.rows;
  if (!rows || !rows.length) return 0;
  // Same row-shape as fetchSalesReversals — an array of ROW OBJECTS keyed by
  // column name, not an array of arrays. Read via Object.values(), not
  // rows[0][0] (see the BUG FOUND & FIXED note on fetchSalesReversals above
  // — this is the exact mistake that caused a real production bug there).
  // Unlike sales_reversals, Shopify returns this as a plain positive cost
  // figure — no sign flip needed.
  const rawValue = Object.values(rows[0])[0];
  return Math.abs(Number(rawValue));
}

// Shop campaign ad spend (2026-11-22, Tomer: "Shop PPC ... pull directly"):
// Shopify's own Shop Campaigns spend, the same figure as the P&L sheet's
// "Shop PPC" row (checked: ND.COM Oct 2026 $42,817 both). Triple Whale's
// "shop_app" channel carries no spend, so the figure comes from Shopify's
// shop_campaign_insights report. Returns a number, 0 when the store has no
// Shop campaigns; throws if the report can't be read.
async function fetchShopCampaignSpend(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const q = `FROM shop_campaign_insights SHOW shop_campaign_ad_spend SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query ShopCampaignSpend($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;
  const data = await graphql(site, gqlQuery, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  }
  const rows = result.tableData && result.tableData.rows;
  if (!rows || !rows.length) return 0;
  const raw = Array.isArray(rows[0]) ? rows[0][0] : Object.values(rows[0])[0];
  const v = Number(raw);
  return Number.isFinite(v) ? Math.abs(v) : 0;
}

// Mainfreight orders (2026-12-23, Tomer: "the Pick & Pack number is not
// correct, the number of orders fulfilled by Mainfreight is 10452"): Shopify's
// Fulfillments report counted by FULFILLMENT date and location, the figure the
// P&L sheet uses. The order scan in aggregate.pickPack() counts by ORDER date
// and the location a fulfillment order was assigned to, which leaves out
// orders placed earlier (Black Friday backlog) that shipped in this period and
// counts orders placed but not yet shipped. ND.COM Dec 1-23 2026: report 10,452
// vs 5,726 from the scan. Returns the number of orders fulfilled from a
// location whose name contains "Mainfreight" (0 when none); throws when the
// report can't be read, and the caller keeps the scan's count.
async function fetchMainfreightOrdersFulfilled(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const q = `FROM fulfillments SHOW orders_fulfilled GROUP BY inventory_location_name SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query MainfreightOrders($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData { columns { name } rows }
      }
    }
  `;
  const data = await graphql(site, gqlQuery, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  }
  const rows = (result.tableData && result.tableData.rows) || [];
  let total = 0;
  for (const r of rows) {
    const name = Array.isArray(r) ? r[0] : r.inventory_location_name;
    const n = Number(Array.isArray(r) ? r[1] : r.orders_fulfilled);
    if (/mainfreight/i.test(String(name || '')) && Number.isFinite(n)) total += n;
  }
  return total;
}

// Per-product Returns breakdown (Section 3 "Top Return Products" on the
// dashboard), live via ShopifyQL — added 2026-08-24 after Tomer reported
// ND.EU's Top 15 Return Products section "doesn't show at all." That section
// previously had NO live-sync path whatsoever for any site — only ND.COM
// carried a one-time, manually-pulled year-to-date snapshot baked into the
// dashboard's embedded data, so every other site (and any future month)
// always showed a "you need to upload/re-authorize" placeholder no matter
// what was clicked.
//
// This deliberately does NOT reuse aggregate()'s existing per-order refund
// data (order.refunds[].refundLineItems), even though that data is already
// fetched by ORDERS_QUERY and already carries a lineItem.title — that
// approach attributes a refund by the CREATION date of the original order,
// the same approximation that was already found (2026-08-24, see
// fetchSalesReversals above) to undercount Shopify's own reported returns by
// ~69%, because Shopify attributes a sales reversal by the REFUND date
// instead. Using the Orders-API approximation here would make Section 3's
// per-product $ values inconsistent with the accurate store-wide Returns
// figure already shown in Section 1. Instead this calls the same accurate
// `sales_reversals` ShopifyQL metric, grouped by product — the same
// technique used for ND.COM's original snapshot, just made callable live for
// any site and date range.
//
// Ranks by the SELECTED period only (not year-to-date like the ND.COM
// snapshot) — reused as-is 2026-08-25 for a second, wider-range call to
// support Section 3's "Return Ratio (YTD)" column, see server.js.
async function fetchTopReturnsByProduct(site, startISO, endISOExclusive, limit = 15) {
  // Same UNTIL-is-inclusive conversion as fetchSalesReversals/fetchCostOfGoodsSold above.
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  // quantity_returned added 2026-10-21 (Tomer: "add to Top 15 Return Products
  // the number of units returned for each product") — Shopify's own returned
  // units per product, negative like sales_reversals.
  const shopifyqlQueryString = `FROM sales SHOW gross_sales, sales_reversals, quantity_returned GROUP BY product_title ORDER BY sales_reversals ASC SINCE ${startISO} UNTIL ${untilISO} LIMIT ${limit}`;
  const gqlQuery = `
    query TopReturnsByProduct($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  const data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(
      `ShopifyQL parse error for "${site}" (query: ${shopifyqlQueryString}): ${result.parseErrors.join('; ')}`
    );
  }

  // Same row-shape caveat as fetchSalesReversals/fetchCostOfGoodsSold: rows
  // come back as an array of ROW OBJECTS, not an array of arrays — but with
  // 3 columns here (product_title, gross_sales, sales_reversals) instead of
  // 1, read each row via the `columns` list rather than a hardcoded key name
  // (Object.values() ordering isn't a documented guarantee for a 3-column
  // row the way it's fine for the single-column queries above).
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  const rows = result.tableData.rows || [];
  return rows
    .map((row) => {
      const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
      const obj = {};
      colNames.forEach((name, i) => { obj[name] = values[i]; });
      return obj;
    })
    .filter((r) => r.product_title)
    .map((r) => ({
      title: r.product_title,
      gross_sales: Number(r.gross_sales) || 0,
      return_value: Math.abs(Number(r.sales_reversals) || 0),
      units_returned: r.quantity_returned == null || r.quantity_returned === '' ? null : Math.abs(Number(r.quantity_returned) || 0),
    }));
}

// Shopify's own authoritative "Gross sales / Discounts / Orders" totals
// (ShopifyQL), pulled the same way as fetchSalesReversals/fetchCostOfGoodsSold
// above. Added 2026-08-25 after TWO earlier same-day fixes
// (`-status:cancelled`, then narrowed to `-financial_status:voided` on
// fetchOrders/fetchOrdersLight's search query) tried to reconstruct which
// orders Shopify's own Gross Sales/Net Sales/Discounts tiles count by
// including/excluding orders order-by-order — and got it wrong in two
// different directions (ND.EU overcounted, then ND.COM undercounted), with a
// ~$10.6K gap still remaining even after the narrower fix, alongside a
// Shopify Help Center finding ("Pending, canceled, and unpaid orders are
// included" in Gross sales — only deleted/test orders are excluded from
// Sales reports at all) that directly contradicted the voided-order-exclusion
// premise the two prior fixes were built on.
//
// Tomer's own instruction after seeing that back-and-forth: stop trying to
// reconstruct these figures from individual orders — just pull the same
// number Shopify itself shows for each one. `shopifyqlQuery`'s `FROM sales`
// source IS what Shopify's own Analytics/Reports panels are computed from
// (same mechanism already used for fetchSalesReversals/fetchCostOfGoodsSold
// above), so a direct SHOW pull can't drift from what Tomer sees in Shopify,
// no matter what inclusion/exclusion rule Shopify applies internally for
// cancelled/voided/test/whatever-else orders — this makes the entire class
// of "which orders count" bug structurally impossible instead of chasing it
// order-status by order-status a third time.
//
// Deliberately narrow in scope: only gross_sales/discounts/orders (the 3
// figures Tomer reported as mismatched) come from here. Net Sales is still
// derived as gross_sales - discounts - sales_reversals in server.js's
// applySalesReversals() (unchanged) — using this function's authoritative
// gross_sales/discounts as the inputs instead of aggregate()'s order-derived
// ones — rather than also pulling Shopify's own `net_sales` column
// separately, so there's exactly one source of truth per figure and the
// on-page arithmetic (Gross Sales - Discounts - Returns = Net Sales) can't
// ever silently disagree with itself from two independently-rounded pulls.
// top_products/units_sold/units_returned/by_country still come from the
// Orders API via aggregate() (by_country is itself further overridden by
// fetchCountryBreakdown below) — `FROM sales` has no per-order dimension to
// replace those with.
// Top products by gross sales straight from Shopify's analytics (ShopifyQL)
// — added 2026-10-21 for Year to Date / quarters (Tomer: "on year to date
// preview the top selling products doesn't match Shopify data"). Those views
// used to merge each month's own top 15, and Jan–Jul had no product list at
// all, so YTD was really Aug–Oct's top 15s. Gross sales, net sales and units
// ordered per product title, Shopify's own figures for the whole range.
async function fetchTopProductsAnalytics(site, startISO, endISOExclusive, limit = 15) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const n = Math.max(1, Math.min(1000, Number(limit) || 15));
  const q = `FROM sales SHOW gross_sales, net_sales, quantity_ordered GROUP BY product_title SINCE ${startISO} UNTIL ${untilISO} ORDER BY gross_sales DESC LIMIT ${n}`;
  const data = await graphql(site, `
    query TopProducts($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData { columns { name } rows }
      }
    }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  }
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  return (result.tableData.rows || []).map((row) => {
    const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
    const o = {};
    colNames.forEach((name, i) => { o[name] = values[i]; });
    return { title: o.product_title, gross_sales: Number(o.gross_sales) || 0, net_sales: Number(o.net_sales) || 0, units_sold: Number(o.quantity_ordered) || 0 };
  }).filter((p) => p.title);
}

// Bundle products (2026-11-16, Tomer: "create new section under best selling
// products section and add the bundles products to that section"; he chose
// "bought with a bundle discount"). Shopify's own sales report by product and
// discount title for the orders carrying one of the given order tags (the
// Evergreen sheet's bundle / set tags) — the dashboard keeps the lines whose
// discount is the bundle's own "-15%"-style discount, the same rule the
// Discounts Breakdown uses for "Bundles & sets".
const QL_TAG_RE = /^[A-Za-z0-9_\-\u0590-\u05FF ]{1,60}$/;
// excludeTags: orders carrying one of these are left out (the sale tags — a
// sale's "-15%" discounts count as the sale in the Discounts Breakdown).
async function fetchSalesByProductForTags(site, startISO, endISOExclusive, tags, excludeTags = []) {
  const safe = (tags || []).filter((t) => QL_TAG_RE.test(t));
  const notTags = (excludeTags || []).filter((t) => QL_TAG_RE.test(t));
  if (!safe.length) return [];
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  // One NOT (… OR …): ShopifyQL ignores a chain of "AND NOT order_tags CONTAINS"
  // (checked live 2026-11-16 — a single NOT around the OR list works).
  const any = (list) => `(${list.map((t) => `order_tags CONTAINS '${t}'`).join(' OR ')})`;
  const where = any(safe) + (notTags.length ? ` AND NOT ${any(notTags)}` : '');
  const q = `FROM sales SHOW gross_sales, discounts, net_sales, quantity_ordered GROUP BY product_title, discount_title WHERE ${where} SINCE ${startISO} UNTIL ${untilISO} ORDER BY gross_sales DESC LIMIT 1000`;
  const data = await graphql(site, `
    query BundleProducts($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData { columns { name } rows }
      }
    }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  }
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  return (result.tableData.rows || []).map((row) => {
    const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
    const o = {};
    colNames.forEach((name, i) => { o[name] = values[i]; });
    return { title: o.product_title, discount_title: o.discount_title || '', gross_sales: Number(o.gross_sales) || 0, discounts: Math.abs(Number(o.discounts) || 0), net_sales: Number(o.net_sales) || 0, units_sold: Number(o.quantity_ordered) || 0 };
  }).filter((p) => p.title);
}

async function fetchSalesSummary(site, startISO, endISOExclusive) {
  // Same UNTIL-is-inclusive conversion as the other shopifyqlQuery helpers above.
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  const shopifyqlQueryString = `FROM sales SHOW gross_sales, discounts, orders, average_order_value, quantity_ordered SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query SalesSummary($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  const data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(
      `ShopifyQL parse error for "${site}" (query: ${shopifyqlQueryString}): ${result.parseErrors.join('; ')}`
    );
  }

  // Same row-shape caveat as the other multi-column shopifyqlQuery helpers
  // above (fetchTopReturnsByProduct/fetchCountryBreakdown): rows come back as
  // an array of ROW OBJECTS, read via the `columns` list rather than a
  // hardcoded key/positional assumption.
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  const rows = result.tableData.rows || [];
  if (!rows.length) return { gross_sales: 0, discounts_total: 0, orders: 0, average_order_value: null, units_ordered: null };
  const row = rows[0];
  const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
  const obj = {};
  colNames.forEach((name, i) => { obj[name] = values[i]; });
  return {
    gross_sales: Number(obj.gross_sales) || 0,
    // Shopify returns this as a negative "reduces sales" number, same sign
    // convention as sales_reversals (see fetchSalesReversals above) — flip to
    // a positive dollar figure, this file's convention throughout.
    discounts_total: Math.abs(Number(obj.discounts) || 0),
    orders: Number(obj.orders) || 0,
    // Units Sold (2026-12-13 QA): Shopify's report counts voided orders'
    // units (gross sales, discounts and orders above already include them),
    // but aggregate() sums only the orders it fetched, which leave voided
    // ones out — COM Dec 1–13 showed 19,335 units against Shopify's 19,619.
    units_ordered: obj.quantity_ordered != null && obj.quantity_ordered !== '' && Number.isFinite(Number(obj.quantity_ordered)) ? Number(obj.quantity_ordered) : null,
    // Shopify's own AOV (2026-10-19, Tomer: "you should take Shopify data
    // for AOV") — Shopify defines it as (gross sales − discounts) ÷ orders,
    // i.e. returns are NOT taken off.
    average_order_value: obj.average_order_value != null && obj.average_order_value !== '' && Number.isFinite(Number(obj.average_order_value)) ? Number(obj.average_order_value) : null,
  };
}

// New vs. returning customers (Section 1 Goal Tracker "New Users"/"Returning
// Users" tiles) — added 2026-09-06 per Tomer's request.
//
// Deliberately does NOT reuse the Orders API / customer.email approach the
// Net Sales-by-tier feature needed (see fetchOrdersForTierRevenue above,
// which requires the new read_customers scope and a pending re-
// authorization on all 3 stores). ShopifyQL's `sales` schema already exposes
// exactly this as an aggregate, first-class metric — `new_customers` ("the
// number of customers whose order in your results was their first
// purchase") and `customers` ("counts each customer one time ... even if the
// customer placed more than one order") — confirmed via shopify.dev docs
// search 2026-09-06. This needs NO new OAuth scope at all: it's the same
// `sales` schema/`read_reports` scope already used by fetchSalesReversals/
// fetchCostOfGoodsSold/fetchSalesSummary above, and it never exposes any
// individual customer's email or identity — purely an aggregate count.
//
// Returning = customers - new_customers (every customer who ordered in the
// period is either new or not; ShopifyQL doesn't need a separate
// "returning_customers" metric for this, it's exact, not an estimate).
//
// Note: `new_customers` classifies a customer as new based on whether THIS
// order was their first EVER purchase (accurate at query time, for any
// historical period) — unlike a customer.numberOfOrders-based approach,
// this doesn't get retroactively wrong if they order again after the
// period ends. Same UNTIL-is-inclusive conversion as the other
// shopifyqlQuery helpers in this file.
async function fetchCustomerAcquisition(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  const shopifyqlQueryString = `FROM sales SHOW customers, new_customers SINCE ${startISO} UNTIL ${untilISO}`;
  const gqlQuery = `
    query CustomerAcquisition($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  const data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(
      `ShopifyQL parse error for "${site}" (query: ${shopifyqlQueryString}): ${result.parseErrors.join('; ')}`
    );
  }

  // Same row-shape caveat as every other multi-column shopifyqlQuery helper
  // in this file: rows come back as an array of ROW OBJECTS, read via the
  // `columns` list rather than a hardcoded key/positional assumption.
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  const rows = result.tableData.rows || [];
  if (!rows.length) return { customers: 0, new_customers: 0, returning_customers: 0 };
  const row = rows[0];
  const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
  const obj = {};
  colNames.forEach((name, i) => { obj[name] = values[i]; });
  const customers = Number(obj.customers) || 0;
  const newCustomers = Number(obj.new_customers) || 0;
  // Gross Sales of new vs returning customers (2026-11-18, Tomer: "To New
  // users and Returning Users add the Gross sales"): the same sales report
  // grouped by new_or_returning_customer. Never fails the sync — the tiles
  // then show no gross line.
  let newGross = null, returningGross = null;
  try {
    const gq = `FROM sales SHOW gross_sales GROUP BY new_or_returning_customer SINCE ${startISO} UNTIL ${untilISO}`;
    const g = (await graphql(site, gqlQuery, { q: gq })).shopifyqlQuery;
    if (!(g.parseErrors && g.parseErrors.length)) {
      const cols = (g.tableData.columns || []).map((c) => c.name);
      newGross = 0; returningGross = 0;
      (g.tableData.rows || []).forEach((r) => {
        const vals = Array.isArray(r) ? r : cols.map((n) => r[n]);
        const o = {}; cols.forEach((n, i) => { o[n] = vals[i]; });
        const kind = String(o.new_or_returning_customer || '').toLowerCase();
        const v = Number(o.gross_sales) || 0;
        if (kind === 'new') newGross += v; else if (kind === 'returning') returningGross += v;
      });
    } else {
      console.error(`ShopifyQL gross by new/returning parse error for "${site}": ${g.parseErrors.join('; ')}`);
    }
  } catch (err) {
    console.error(`gross by new/returning customer failed for "${site}":`, err.message);
  }
  return {
    customers,
    new_customers: newCustomers,
    returning_customers: Math.max(0, customers - newCustomers),
    new_customers_gross: newGross,
    returning_customers_gross: returningGross,
  };
}

// Per-country breakdown (Section 5 "Sales by Country" on the dashboard), live
// via ShopifyQL — added 2026-08-24 after Tomer reported that on ND.EU this
// section "show[s] the country by name and not by country code, also shows
// all the other data isn't showing like Return Rate, YOY, MOM."
//
// Root cause: the live-sync path's by_country previously came from
// aggregate() in src/aggregate.js, which groups raw Orders-API results by
// `order.shippingAddress?.countryCode` — a raw 2-letter ISO code (e.g. "GB"),
// with no net_sales/orders-derived AOV, no returns figure, and obviously no
// comparison-period YoY/MoM (aggregate() never sees a comparison period).
// ND.COM's embedded snapshot never had this problem because it was built by
// hand from a ShopifyQL `GROUP BY billing_country` pull, which returns full
// country display names ("United States", not "US") and can include
// sales_reversals in the same query for a real per-country return rate. This
// function makes that same technique callable live for any site/date range,
// exactly the same pattern as fetchTopReturnsByProduct above.
//
// UPDATED 2026-08-25 — Tomer asked for this section to reflect the SHIP-TO
// address instead of the bill-to address (they can differ: gift orders,
// corporate billing addresses, etc. — shipping is what actually determines
// where the order was fulfilled). This is a switch away from the
// `billing_country` grouping above, which was itself only ever chosen because
// it's what the embedded ND.COM snapshot happened to be built from, not
// because Tomer asked for billing specifically.
//
// `shipping_country` is not confirmed against a live query in this round —
// the analytics tool used to build the original ND.COM snapshot (a different,
// higher-level tool than the raw shopifyqlQuery field this function calls)
// didn't expose a shipping-country grouping option as of 2026-08-24 (see the
// note baked into that snapshot's `by_country_note`), so it's possible this
// exact field name doesn't exist on the `sales` dataset either. Rather than
// ship an untested field name that could hard-break Section 5 entirely if
// it's wrong, this tries `shipping_country` first and — if ShopifyQL rejects
// it for ANY reason — falls back to the previously-working `billing_country`
// grouping. `groupedBy` on the return value tells the caller which one
// actually worked, so the frontend can show Tomer an honest label instead of
// silently mislabeling billing-address data as shipping-address data.
async function fetchCountryBreakdown(site, startISO, endISOExclusive, limit = 100) {
  // Same UNTIL-is-inclusive conversion as the other shopifyqlQuery helpers above.
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);

  const gqlQuery = `
    query CountryBreakdown($q: String!) {
      shopifyqlQuery(query: $q) {
        parseErrors
        tableData {
          columns { name }
          rows
        }
      }
    }
  `;

  async function runGroupedBy(dimension) {
    const shopifyqlQueryString = `FROM sales SHOW gross_sales, net_sales, sales_reversals, orders GROUP BY ${dimension} ORDER BY gross_sales DESC SINCE ${startISO} UNTIL ${untilISO} LIMIT ${limit}`;
    const data = await graphql(site, gqlQuery, { q: shopifyqlQueryString });
    const result = data.shopifyqlQuery;
    if (result.parseErrors && result.parseErrors.length) {
      throw new Error(
        `ShopifyQL parse error for "${site}" (query: ${shopifyqlQueryString}): ${result.parseErrors.join('; ')}`
      );
    }

    // Same row-shape caveat as the other multi-column shopifyqlQuery helpers
    // above: rows come back as an array of ROW OBJECTS, read via the
    // `columns` list rather than a hardcoded key/positional assumption.
    const colNames = (result.tableData.columns || []).map((c) => c.name);
    const rows = result.tableData.rows || [];
    return rows
      .map((row) => {
        const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
        const obj = {};
        colNames.forEach((name, i) => { obj[name] = values[i]; });
        return obj;
      })
      // Orders with no shipping country (gift cards, pickup) are kept as their
      // own row (QA 2026-11-15: COM Mar was $500 short of Gross Sales).
      .map((r) => ({
        country: r[dimension] || 'No shipping country',
        gross_sales: Number(r.gross_sales) || 0,
        net_sales: Number(r.net_sales) || 0,
        orders: Number(r.orders) || 0,
        return_value: Math.abs(Number(r.sales_reversals) || 0),
      }));
  }

  try {
    const rows = await runGroupedBy('shipping_country');
    return { rows, groupedBy: 'shipping_country' };
  } catch (shippingErr) {
    const rows = await runGroupedBy('billing_country');
    return {
      rows,
      groupedBy: 'billing_country',
      fallbackReason: String((shippingErr && shippingErr.message) || shippingErr),
    };
  }
}

// Product catalog query for fetchProductRetailPrices below — plain Admin API
// (not shopifyqlQuery), since Shopify's catalog/pricing data isn't part of
// the `sales` ShopifyQL dataset used everywhere else in this file. Only
// needs `read_products`, already in SCOPES — no re-authorization required for
// this feature, unlike the shopifyqlQuery-based helpers above.
const PRODUCTS_QUERY = `
  query ProductsForRetailPrice($cursor: String) {
    products(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          title
          priceRangeV2 { minVariantPrice { amount } }
        }
      }
    }
  }
`;

// Pulls the CURRENT Shopify catalog price for every product, keyed by
// product title — added 2026-08-25 for the ND.IL COGS feature ("on ND.IL
// COGS should be calculated as 30% out of the gross sales" → clarified to
// "a different retail/list price" → "take the product price from Shopify
// directly", not a manually-supplied price list). Used by
// computeCogsFromRetailPrices() in server.js to estimate a period's implied
// retail value as (units sold x this catalog price), per product, then take
// a fixed % of that as COGS.
//
// Keyed by TITLE, matching the same title-only granularity aggregate() and
// attachChangeByKey() already use throughout this codebase for per-product
// data — there's no stable product ID carried through the orders pipeline to
// match on instead (see the attachChangeByKey comment in server.js). For a
// product with multiple variants (e.g. different shades) sharing one title,
// this uses `priceRangeV2.minVariantPrice` — the lowest-priced variant — as a
// single representative price rather than fetching every variant's own sales
// split (aggregate() doesn't track sales by variant, only by title, so a
// true weighted-average price isn't available without a bigger rework). This
// slightly UNDERSTATES retail value (and therefore COGS) for a multi-priced
// product versus its true sales mix — acceptable for a percentage-based
// estimate, but worth knowing if ND.IL's catalog has meaningfully
// wide-ranging variant prices under one title.
//
// This is a CURRENT snapshot of catalog prices, not a historical price
// at-time-of-sale — a product whose price changed mid-period (or since) will
// have its ENTIRE period's units valued at today's price. Tomer asked
// explicitly to pull "the product price from Shopify directly" rather than
// maintain a separate price list, so this trade-off is the direct
// consequence of that choice; flag it if ND.IL runs frequent price changes
// and the resulting COGS estimate looks unstable month to month.
//
// Fetches the full catalog once per Sync (paginated, 250 products/page) —
// this is independent of date range, so it's called once and reused for the
// current/YoY/MoM periods in the same request rather than 3 times.
async function fetchProductRetailPrices(site) {
  const prices = new Map();
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const data = await graphql(site, PRODUCTS_QUERY, { cursor });
    const { edges, pageInfo } = data.products;
    for (const edge of edges) {
      const { title, priceRangeV2 } = edge.node;
      const price = Number(priceRangeV2?.minVariantPrice?.amount || 0);
      prices.set(title, price);
    }
    hasNextPage = pageInfo.hasNextPage;
    cursor = pageInfo.endCursor;
  }

  return prices;
}

// Product images (UI pass 4, 2026-11-15): each product's main image, small
// (Shopify's CDN resized to 96 px), keyed by product title — the product
// tables show it next to the name. Returns { title: url }.
const PRODUCT_IMAGES_QUERY = `
  query ProductImages($cursor: String) {
    products(first: 250, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node { title featuredMedia { preview { image { url(transform: { maxWidth: 96, maxHeight: 96 }) } } } } }
    }
  }
`;
async function fetchProductImages(site) {
  const out = {};
  let cursor = null;
  for (let page = 0; page < 40; page++) {
    const data = await graphql(site, PRODUCT_IMAGES_QUERY, { cursor });
    const { edges, pageInfo } = data.products;
    for (const { node } of edges) {
      const m = node.featuredMedia;
      const url = m && m.preview && m.preview.image && m.preview.image.url;
      if (node.title && url && !out[node.title]) out[node.title] = url;
    }
    if (!pageInfo.hasNextPage) break;
    cursor = pageInfo.endCursor;
  }
  return out;
}

// US sales by state (shipping address) — added 2026-10-08 per Tomer: "on
// ND.COM under Sales by Country under United States add breakdown by state".
// Same ShopifyQL source and columns as fetchCountryBreakdown above, filtered
// to United States and grouped by shipping_region. Verified live for Sep
// 2026: 51 rows (50 states + DC) whose gross sales add up exactly to the
// United States row ($1,055,222.11).
async function fetchUsStateBreakdown(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const q = `FROM sales SHOW gross_sales, net_sales, sales_reversals, orders WHERE shipping_country = 'United States' GROUP BY shipping_region ORDER BY gross_sales DESC SINCE ${startISO} UNTIL ${untilISO} LIMIT 100`;
  const data = await graphql(site, `
    query UsStates($q: String!) {
      shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } }
    }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) {
    throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  }
  const colNames = (result.tableData.columns || []).map((c) => c.name);
  return (result.tableData.rows || [])
    .map((row) => {
      const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
      const obj = {};
      colNames.forEach((name, i) => { obj[name] = values[i]; });
      return obj;
    })
    .filter((r) => r.shipping_region)
    .map((r) => ({
      state: r.shipping_region,
      gross_sales: Number(r.gross_sales) || 0,
      net_sales: Number(r.net_sales) || 0,
      orders: Number(r.orders) || 0,
      return_value: Math.abs(Number(r.sales_reversals) || 0),
    }));
}

// Shopify Collabs orders — added 2026-10-08 for Section 4's Avg order on the
// Collabs Affiliate row (Tomer chose "Code orders only"). Shopify has no
// "Collabs order" flag, so this counts orders that used a Collabs creator
// code: the codes on the discounts the Collabs app creates, titled
// "Shopify Collabs Tier Codes - …". The Collabs app's own revenue also
// includes link-only orders (no code), so these orders cover roughly two
// thirds of it (Sep 2026, ND.COM: 431 orders / $52,869 gross vs the app's
// $79,927); Avg order therefore uses these orders' own sales ÷ their count.
// When the Collabs app expires a code it renames it "CODE (Shopify Collabs
// expired <unix seconds>)"; such a code counts only for periods that began
// before it expired (later orders with the same name are another discount).
const COLLABS_CODES_TTL_MS = 12 * 3600 * 1000;
const collabsCodesCache = new Map(); // site -> { at, codes: Map(CODE -> expiredAtMs|null) }
const collabsCodesInFlight = new Map(); // site -> Promise (one fetch at a time per store)
function fetchCollabsCodes(site) {
  const hit = collabsCodesCache.get(site);
  if (hit && Date.now() - hit.at < COLLABS_CODES_TTL_MS) return Promise.resolve(hit.codes);
  if (!collabsCodesInFlight.has(site)) {
    collabsCodesInFlight.set(site, loadCollabsCodes(site).finally(() => collabsCodesInFlight.delete(site)));
  }
  return collabsCodesInFlight.get(site);
}
async function loadCollabsCodes(site) {
  const codes = new Map();
  const ids = [];
  let after = null;
  do {
    const d = await graphql(site, `
      query CollabsDiscounts($after: String) {
        discountNodes(first: 50, after: $after, query: "title:Shopify Collabs Tier Codes*") {
          nodes { id discount { __typename ... on DiscountCodeBasic { title } } }
          pageInfo { hasNextPage endCursor }
        }
      }`, { after });
    const conn = d.discountNodes;
    conn.nodes.forEach((n) => {
      if (n.discount && n.discount.__typename === 'DiscountCodeBasic' && /^Shopify Collabs Tier Codes/i.test(n.discount.title || '')) ids.push(n.id);
    });
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  for (const id of ids) {
    let cur = null;
    do {
      const d = await graphql(site, `
        query CollabsCodes($id: ID!, $after: String) {
          codeDiscountNode(id: $id) {
            codeDiscount { ... on DiscountCodeBasic { codes(first: 250, after: $after) { nodes { code } pageInfo { hasNextPage endCursor } } } }
          }
        }`, { id, after: cur });
      const conn = d.codeDiscountNode && d.codeDiscountNode.codeDiscount && d.codeDiscountNode.codeDiscount.codes;
      if (!conn) break;
      conn.nodes.forEach(({ code }) => {
        const m = /^(.*?)\s*\(Shopify Collabs expired (\d+)\)\s*$/i.exec(code || '');
        const name = (m ? m[1] : code || '').trim().toUpperCase();
        if (!name || /^[0-9a-f]{32}$/i.test(name)) return; // internal placeholder codes
        const expiredAt = m ? Number(m[2]) * 1000 : null;
        const prev = codes.get(name);
        // Active wins; otherwise keep the latest expiry.
        if (prev === undefined || expiredAt === null || (prev !== null && expiredAt > prev)) codes.set(name, expiredAt);
      });
      cur = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cur);
  }
  collabsCodesCache.set(site, { at: Date.now(), codes });
  return codes;
}

// { orders, gross_sales, discounts, sales (gross − discounts), codes_used }
// for orders in [startISO, endISOExclusive) that used a Collabs code.
async function fetchCollabsCodeSales(site, startISO, endISOExclusive) {
  const codes = await fetchCollabsCodes(site);
  const startMs = new Date(startISO + 'T00:00:00Z').getTime();
  // 2026-10-29 review: one query per calendar month. Single-use Yotpo /
  // Attentive codes each count as their own discount_name, so a quarter or
  // YTD could pass the 5,000-row LIMIT and silently cut Collabs codes off.
  const slices = [];
  for (let a = startISO; a < endISOExclusive;) {
    const d = new Date(a + 'T00:00:00Z');
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    const b = next < endISOExclusive ? next : endISOExclusive;
    slices.push([a, b]);
    a = b;
  }
  const out = { orders: 0, gross_sales: 0, discounts: 0, sales: 0, codes_used: 0 };
  const used = new Set();
  for (const [a, b] of slices) {
    const untilDate = new Date(b + 'T00:00:00Z');
    untilDate.setUTCDate(untilDate.getUTCDate() - 1);
    const untilISO = untilDate.toISOString().slice(0, 10);
    const q = `FROM sales SHOW orders, gross_sales, discounts GROUP BY discount_name ORDER BY orders DESC SINCE ${a} UNTIL ${untilISO} LIMIT 5000`;
    const data = await graphql(site, `
    query CollabsSales($q: String!) {
      shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } }
    }`, { q });
    const result = data.shopifyqlQuery;
    if (result.parseErrors && result.parseErrors.length) {
      throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
    }
    const colNames = (result.tableData.columns || []).map((c) => c.name);
    const rows = result.tableData.rows || [];
    if (rows.length >= 5000) console.error(`collabs: ${site} ${a}..${b} hit the 5,000 discount-name limit — Collabs figures may be low`);
    rows.forEach((row) => {
      const values = Array.isArray(row) ? row : colNames.map((name) => row[name]);
      const r = {};
      colNames.forEach((name, k) => { r[name] = values[k]; });
      const name = String(r.discount_name || '').trim().toUpperCase();
      if (!name || !codes.has(name)) return;
      const expiredAt = codes.get(name);
      if (expiredAt !== null && expiredAt <= startMs) return;
      out.orders += Number(r.orders) || 0;
      out.gross_sales += Number(r.gross_sales) || 0;
      out.discounts += Math.abs(Number(r.discounts) || 0);
      used.add(name);
    });
  }
  out.codes_used = used.size;
  out.sales = out.gross_sales - out.discounts;
  return out;
}

// ---- Returns vs. refunds by product (2026-11-11) ----------------------------
// Tomer: "on the Top 15 Return Products, separate between refunds to returns"
// — he chose "By refund note": a refund whose note mentions a return (rtn,
// RMA, swap, return(ed), exchange — or החזרה on ND.IL) is a RETURN; every
// other refund (damaged, missing, lost, cancelled, out of stock …) and any
// reversal with no refund behind it is a REFUND. The money and units are
// Shopify's own sales reversals per refund and product (ShopifyQL sales,
// GROUP BY refund_id, product_title; rows without a reversal drop out) — the same
// figures the old Top 15 Return Products table showed, so returns + refunds
// add up to it. Notes come from the Refund objects (Admin API, cached).
// Checked on ND.EU Oct 2026: 630 rows, −€18,096.69 = Shopify's total.
const RETURN_NOTE_RE = /\b(rtn|rma|swap|returns?|returned|exchanges?)\b|החזרה/i;
const refundNoteCache = new Map(); // `${site}|${id}` -> note ('' when none)
async function refundNotes(site, ids) {
  const todo = [...new Set(ids)].filter((id) => !refundNoteCache.has(`${site}|${id}`));
  for (let i = 0; i < todo.length; i += 100) {
    const batch = todo.slice(i, i + 100);
    const data = await graphql(site, `query RefundNotes($ids: [ID!]!) { nodes(ids: $ids) { ... on Refund { id note } } }`,
      { ids: batch.map((id) => `gid://shopify/Refund/${id}`) });
    const got = new Set();
    (data.nodes || []).forEach((n) => {
      if (!n || !n.id) return;
      const id = String(n.id).split('/').pop();
      got.add(id);
      refundNoteCache.set(`${site}|${id}`, n.note || '');
    });
    batch.forEach((id) => { if (!got.has(id)) refundNoteCache.set(`${site}|${id}`, ''); });
  }
  while (refundNoteCache.size > 200000) refundNoteCache.delete(refundNoteCache.keys().next().value);
  const out = new Map();
  ids.forEach((id) => out.set(id, refundNoteCache.get(`${site}|${id}`) || ''));
  return out;
}
const isReturnNote = (note) => RETURN_NOTE_RE.test(String(note || ''));
// One date range: { returns: {title: {value, units}}, refunds: {...},
// totals: { returns, refunds } } — values positive, in the shop's currency.
async function fetchRefundSplitByProduct(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const LIMIT = 10000;
  const q = `FROM sales SHOW sales_reversals, quantity_returned GROUP BY refund_id, product_title SINCE ${startISO} UNTIL ${untilISO} LIMIT ${LIMIT}`;
  const data = await graphql(site, `query RefundSplit($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  const cols = (result.tableData.columns || []).map((c) => c.name);
  const rows = (result.tableData.rows || []).map((row) => {
    const values = Array.isArray(row) ? row : cols.map((n) => row[n]);
    const o = {}; cols.forEach((n, i) => { o[n] = values[i]; }); return o;
  });
  if (rows.length >= LIMIT) throw new Error(`Too many refund rows for ${site} ${startISO}..${untilISO} — split the range`);
  const ids = rows.map((r) => String(r.refund_id || '')).filter(Boolean);
  // ND.IL only (2026-11-11): returns come from Shopify's own return process.
  if (site === 'il') {
    try {
      return await ilReturnSplit(site, startISO, endISOExclusive, rows, ids);
    } catch (err) {
      // e.g. the app can't read returns yet — keep the refund-note split.
      console.error(`ND.IL returns from Shopify Returns failed, using refund notes (${startISO}..${untilISO}):`, err.message);
    }
  }
  const notes = await refundNotes(site, ids);
  const out = { returns: {}, refunds: {}, totals: { returns: 0, refunds: 0 } };
  rows.forEach((r) => {
    const title = String(r.product_title || '').trim();
    const value = -(Number(r.sales_reversals) || 0);
    const units = Math.abs(Number(r.quantity_returned) || 0);
    if (!title) return; // shipping / order-level adjustments aren't products
    if (!value && !units) return;
    const id = String(r.refund_id || '');
    const kind = id && isReturnNote(notes.get(id)) ? 'returns' : 'refunds';
    const a = out[kind][title] || (out[kind][title] = { value: 0, units: 0 });
    a.value += value; a.units += units;
    out.totals[kind] += value;
  });
  return out;
}

// ---- ND.IL: returns from Shopify's return process (2026-11-11) --------------
// Tomer: "for the ND.IL … take the actual return process that's been done from
// Shopify, find a solution only for ND.IL that will not affect the rest."
// ND.IL runs its returns through Shopify Returns (order → Return → items
// marked "Returned" with a reason, restocked; most end as an EXCHANGE with no
// refund, so they never had a refund note). For ND.IL only:
//   RETURNS = every Shopify Return created in the period (not cancelled /
//             declined), per product: the returned quantity × the price the
//             customer actually paid for it (after all discounts), without
//             VAT — the same basis as Gross Sales and the other sites'
//             returns. Exchanges and refunded returns both count.
//   REFUNDS = Shopify's sales reversals of refunds that are NOT part of a
//             return (cancelled, damaged, missing, out of stock …). Reversals
//             with no refund behind them (exchange bookkeeping) and refunds
//             that belong to a return are left out — the return above
//             already counts those items.
// ND.COM and ND.EU keep the refund-note split above.
const IL_RETURN_STATUSES = ['return_requested', 'in_progress', 'inspection_complete', 'returned', 'return_failed'];
const refundReturnCache = new Map(); // `${site}|${id}` -> true when the refund belongs to a return
async function refundReturnLinks(site, ids) {
  const todo = [...new Set(ids)].filter((id) => !refundReturnCache.has(`${site}|${id}`));
  for (let i = 0; i < todo.length; i += 100) {
    const batch = todo.slice(i, i + 100);
    const data = await graphql(site, `query RefundLinks($ids: [ID!]!) { nodes(ids: $ids) { ... on Refund { id return { id } } } }`,
      { ids: batch.map((id) => `gid://shopify/Refund/${id}`) });
    const got = new Set();
    (data.nodes || []).forEach((n) => {
      if (!n || !n.id) return;
      const id = String(n.id).split('/').pop();
      got.add(id);
      refundReturnCache.set(`${site}|${id}`, !!n.return);
    });
    batch.forEach((id) => { if (!got.has(id)) refundReturnCache.set(`${site}|${id}`, false); });
  }
  while (refundReturnCache.size > 200000) refundReturnCache.delete(refundReturnCache.keys().next().value);
  const out = new Map();
  ids.forEach((id) => out.set(id, !!refundReturnCache.get(`${site}|${id}`)));
  return out;
}
const IL_TZ_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' });
async function fetchShopifyReturnsByProduct(site, startISO, endISOExclusive) {
  const q = `(${IL_RETURN_STATUSES.map((x) => 'return_status:' + x).join(' OR ')}) updated_at:>=${startISO} created_at:<${endISOExclusive}`;
  const query = `query ShopReturns($q: String!, $after: String) { orders(first: 10, after: $after, query: $q) { pageInfo { hasNextPage endCursor } nodes { id name returns(first: 5) { nodes { id name status createdAt exchangeLineItems(first: 1) { nodes { id } } returnLineItems(first: 20) { nodes { ... on ReturnLineItem { quantity fulfillmentLineItem { lineItem { title product { title } discountedUnitPriceAfterAllDiscountsSet { shopMoney { amount } } taxLines { rate } } } } } } } } } } }`;
  const products = {};
  const meta = { returns: 0, exchanges: 0 };
  let after = null;
  for (let page = 0; page < 200; page++) {
    const data = await graphql(site, query, { q, after });
    const conn = data.orders;
    (conn.nodes || []).forEach((o) => ((o.returns && o.returns.nodes) || []).forEach((r) => {
      if (!r || r.status === 'CANCELED' || r.status === 'DECLINED') return;
      const day = IL_TZ_DAY.format(new Date(r.createdAt));
      if (day < startISO || day >= endISOExclusive) return;
      meta.returns += 1;
      if (r.exchangeLineItems && r.exchangeLineItems.nodes && r.exchangeLineItems.nodes.length) meta.exchanges += 1;
      ((r.returnLineItems && r.returnLineItems.nodes) || []).forEach((rl) => {
        const li = rl && rl.fulfillmentLineItem && rl.fulfillmentLineItem.lineItem;
        if (!li || !rl.quantity) return;
        const title = String((li.product && li.product.title) || li.title || '').trim();
        if (!title) return;
        const unit = Number(li.discountedUnitPriceAfterAllDiscountsSet && li.discountedUnitPriceAfterAllDiscountsSet.shopMoney.amount) || 0;
        const rate = (li.taxLines || []).reduce((t, x) => t + (Number(x.rate) || 0), 0);
        const value = (unit * rl.quantity) / (1 + rate); // ND.IL prices include VAT
        const a = products[title] || (products[title] = { value: 0, units: 0 });
        a.value += value; a.units += rl.quantity;
      });
    }));
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return { products, meta };
}
async function ilReturnSplit(site, startISO, endISOExclusive, rows, ids) {
  const [ret, links] = await Promise.all([
    fetchShopifyReturnsByProduct(site, startISO, endISOExclusive),
    refundReturnLinks(site, ids),
  ]);
  const out = { returns: {}, refunds: {}, totals: { returns: 0, refunds: 0 }, source: 'shopify_returns', return_count: ret.meta.returns, exchange_count: ret.meta.exchanges };
  Object.entries(ret.products).forEach(([title, v]) => {
    out.returns[title] = { value: v.value, units: v.units };
    out.totals.returns += v.value;
  });
  rows.forEach((r) => {
    const title = String(r.product_title || '').trim();
    const value = -(Number(r.sales_reversals) || 0);
    const units = Math.abs(Number(r.quantity_returned) || 0);
    const id = String(r.refund_id || '');
    if (!title || (!value && !units)) return;
    if (!id || links.get(id)) return; // exchange bookkeeping / part of a return
    const a = out.refunds[title] || (out.refunds[title] = { value: 0, units: 0 });
    a.value += value; a.units += units;
    out.totals.refunds += value;
  });
  return out;
}

// Sales over time (UI pass 2, 2026-11-12: trend charts under the Goal
// Tracker). Shopify's own gross sales, net sales and orders per day or per
// month, straight from ShopifyQL's TIMESERIES (the same figures as Shopify's
// sales report). Returns [{ period: 'YYYY-MM-DD', gross_sales, net_sales, orders }].
async function fetchSalesTimeseries(site, startISO, endISOExclusive, grain) {
  const g = grain === 'month' ? 'month' : 'day';
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const q = `FROM sales SHOW gross_sales, net_sales, discounts, orders TIMESERIES ${g} SINCE ${startISO} UNTIL ${untilISO}`;
  const data = await graphql(site, `query SalesTrend($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  const cols = (result.tableData.columns || []).map((c) => c.name);
  return (result.tableData.rows || []).map((row) => {
    const values = Array.isArray(row) ? row : cols.map((n) => row[n]);
    const o = {}; cols.forEach((n, i) => { o[n] = values[i]; });
    // discounts (2026-11-15): for the headline AOV trend ((gross − discounts) ÷ orders).
    return { period: String(o[g] || '').slice(0, 10), gross_sales: Number(o.gross_sales) || 0, net_sales: Number(o.net_sales) || 0, discounts: Math.abs(Number(o.discounts) || 0), orders: Number(o.orders) || 0 };
  }).filter((r) => r.period);
}

// Sessions and completed checkouts by visitor country (2026-11-11, Tomer:
// "to the sales by country section add conversion rate column"). Shopify's
// own conversion rate = sessions that completed checkout ÷ sessions.
async function fetchCountrySessions(site, startISO, endISOExclusive) {
  const untilDate = new Date(endISOExclusive + 'T00:00:00Z');
  untilDate.setUTCDate(untilDate.getUTCDate() - 1);
  const untilISO = untilDate.toISOString().slice(0, 10);
  const q = `FROM sessions SHOW sessions, sessions_that_completed_checkout GROUP BY session_country SINCE ${startISO} UNTIL ${untilISO} LIMIT 500`;
  const data = await graphql(site, `query CountrySessions($q: String!) { shopifyqlQuery(query: $q) { parseErrors tableData { columns { name } rows } } }`, { q });
  const result = data.shopifyqlQuery;
  if (result.parseErrors && result.parseErrors.length) throw new Error(`ShopifyQL parse error for "${site}" (query: ${q}): ${result.parseErrors.join('; ')}`);
  const cols = (result.tableData.columns || []).map((c) => c.name);
  return (result.tableData.rows || []).map((row) => {
    const values = Array.isArray(row) ? row : cols.map((n) => row[n]);
    const o = {}; cols.forEach((n, i) => { o[n] = values[i]; });
    return { country: String(o.session_country || '').trim(), sessions: Number(o.sessions) || 0, completed: Number(o.sessions_that_completed_checkout) || 0 };
  }).filter((c) => c.country);
}

module.exports = {
  fetchChatgptAdsRevenue,
  isOrichiChatgptOrder,
  fetchSalesByProductForTags,
  fetchProductImages,
  fetchSalesTimeseries,
  fetchRefundSplitByProduct,
  fetchCountrySessions,
  fetchVoidedOrders,
  fetchTopProductsAnalytics,
  getSiteConfig,
  fetchUsStateBreakdown,
  fetchCollabsCodeSales,
  getAuthorizeUrl,
  exchangeCodeForToken,
  graphql,
  withFreshOrders: orderDayCache.withFreshOrders,
  fetchOrders,
  fetchOrdersLight,
  fetchOrdersForTierRevenue,
  fetchCustomerAcquisition,
  fetchSalesReversals,
  fetchCostOfGoodsSold,
  fetchShopCampaignSpend,
  fetchMainfreightOrdersFulfilled,
  fetchTopReturnsByProduct,
  fetchCountryBreakdown,
  fetchSalesSummary,
  fetchProductRetailPrices,
  API_VERSION,
  SCOPES,
};
