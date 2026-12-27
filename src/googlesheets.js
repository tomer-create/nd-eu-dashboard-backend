// Pulls live channel-level revenue (and, where the sheet tracks it, cost)
// from the "Marketing P&L 2026" Google Sheet's "COM P&L 2026" tab, for the
// specific Section 4 channels Triple Whale genuinely cannot cover. Added
// 2026-09-03 after Tomer reported that Attentive's 4 channels, Microsoft
// Ads, Organic, and TikTok Affiliates + Organic were still showing no data
// in Section 4 even after the Shop App fix — investigation confirmed none
// of these are fixable via Triple Whale (see the header comment in
// src/triplewhale.js and the 2026-09-03 STATUS section in the build notes
// for the full per-channel writeup): Attentive has no usable data in Triple
// Whale's warehouse at all, Microsoft/Bing Ads has no connected paid
// platform there, "Organic" is a self-balancing plug figure, and "TikTok
// Affiliates + Organic" is a custom metric with no confirmed SQL
// reconstruction. All of these ARE already tracked in the P&L sheet by the
// existing monthly-update skill (com-pnl-monthly-update-fast) — this module
// reads that same sheet directly so the dashboard doesn't have to wait for
// a human to run that skill and doesn't just show "no data" in the
// meantime... though it's still only as fresh as the last time someone (or
// that skill) updated the sheet's Actual column for the current month. This
// is fundamentally different from the Shopify/Triple Whale legs, which are
// live for any date range — see the freshness caveat below.
//
// AUTH: none — no service account, no API key, no Render env vars. This
// reads the sheet's public CSV export URL, which only works once the sheet
// is shared as "Anyone with the link" (Viewer). Tomer chose this over a
// Google Cloud service account 2026-09-03 specifically to avoid that setup
// — the deliberate trade-off is that the WHOLE spreadsheet (every tab —
// COM/EU/IL P&L, not just the COM revenue breakdown this module reads)
// becomes viewable by anyone who has the link, with no login required. Not
// indexed or discoverable, but not authenticated either. One-time setup for
// Tomer: open the sheet -> Share -> General access -> "Anyone with the
// link" -> Viewer. That's the entire setup; nothing else to configure.
//
// Until that sharing setting is turned on, fetchPnlSheetChannels() below
// gets a Google sign-in page back instead of CSV, detects that (see
// looksLikeCsv below), logs it, and resolves to null — so this is safe to
// deploy before Tomer changes the sharing setting; the rest of the sync is
// completely unaffected.
//
// FRESHNESS: unlike Shopify/Triple Whale, this is NOT a live query — it
// reads whatever number is currently sitting in the sheet's "Actual" column
// for the requested month, which is only as current as the last time a
// human (or the com-pnl-monthly-update-fast skill) updated it. It could be
// today's number or several days stale. The frontend's channels_note has
// been updated to say this explicitly for the channels sourced this way,
// so Tomer doesn't mistake "sheet-sourced" for "live-live" the way
// Shopify/Triple Whale channels are.
//
// SCOPE: ND.COM and ND.IL as of 2026-09-08 — the "COM P&L 2026" tab's row
// layout was inspected and verified live 2026-09-03 (see below); ND.IL's
// "IL P&L 2026" tab was verified live 2026-09-08 (see the "IL ADDED" note
// further below) and turned out to have the IDENTICAL Revenue Breakdown/Cost
// row labels, so CHANNEL_ROWS is shared across both sites rather than
// needing a per-site label map. ND.EU's "EU P&L 2026" tab was ALSO checked
// live the same day and also matches this layout exactly, but is
// deliberately not enabled yet — see fetchPnlSheetChannels()'s own comment
// for why (OTHER_COST_ROWS double-counting risk that needs the same audit
// IL just got, plus new-row implications for channels EU doesn't actually
// run). fetchPnlSheetChannels() below returns null immediately for any site
// other than 'com'/'il' rather than guess at an unaudited site.
//
// SHEET STRUCTURE (verified live 2026-09-03 by reading actual cell values
// in the browser, not just labels — row numbers had already drifted once
// since an earlier skill run added a Pinterest row and a Microsoft Ads row
// to the sheet that didn't exist before):
//   - Row 2 holds the month/quarter header labels ("Jan-26", "Feb-26", ...,
//     "Q1 2026", ..., "Sep-26", "Q3 2026", ...). Each month is 4 columns:
//     Goal, Sales %, Actual, G vs A, in that order — so once the column
//     holding e.g. "Sep-26" is found, the Actual column is 2 columns to its
//     right. NEVER hardcode a column position (they shift every month, and
//     shifted an extra time this run because of the two new rows above).
//   - The "Revenue Breakdown" section (row label "Revenue Breakdown" in
//     column D, ending at the row labeled "Total Gross Sales") lists each
//     channel's revenue for the month, one label per row.
//   - A second, separate "Cost" section further down (headed by a row
//     labeled "Cost" in column D) lists ad spend for some of those same
//     channels, again one label per row — Attentive's 4 channels, Pinterest
//     and Microsoft Ads all have a real cost row; "TikTok Organic +
//     Affiliates" and the "Organic Revenue (P.N)" plug do not (matches how
//     Shop App/impact.com already render on the dashboard: real revenue,
//     "—" ROAS, because there's genuinely no ad spend to report).
//   - Both sections are located dynamically by scanning column D for those
//     exact anchor labels, then reading channel labels between/after them —
//     NOT by hardcoded row numbers — specifically so this keeps working the
//     next time someone inserts or reorders a row in the sheet (as already
//     happened once between when this was scoped and when it was built).
//   - "Organic Revenue (P.N)" is a self-balancing plug FORMULA
//     (`=GrossSales - SUM(every other revenue row)`), not a typed-in value.
//     The CSV export carries its computed result, not the formula text, so
//     no special-casing is needed to read it — just don't ever try to write
//     to this cell.
//
// LABEL MAPPING: the sheet's own row labels don't always match the
// dashboard's existing Section 4 labels (confirmed 2026-09-03 against
// DATA.sites.com.months.Aug.channels in dashboard_v2.html) — CHANNEL_ROWS
// below maps each sheet label to the exact dashboard label so the
// frontend's existing by-label merge (mergeLiveIntoMonthData) matches
// these up correctly:
//   Sheet "SMS Jurney"                    -> "Attentive - SMS Journey"
//   Sheet "SMS Campaign"                  -> "Attentive - SMS Campaign"
//   Sheet "Email Jurney"                  -> "Attentive - Email Journey"
//   Sheet "Email Campaign - Newsletter"   -> "Attentive - Email Campaign (Newsletter)"
//   Sheet "Microsoft Ads"                 -> "Microsoft Ads" (unchanged)
//   Sheet "Pinterest"                     -> "Pinterest" (unchanged — see note below)
//   Sheet "TikTok Organic + Affiliates"   -> "TikTok Affiliates + Organic" (word order differs!)
//   Sheet "Organic Revenue (P.N)"         -> "Organic"
// Deliberately NOT pulled from the sheet: "Shop" (row labeled "Shop" in the
// sheet) and "Impact" (row labeled "Impact ") are already live-synced from
// Triple Whale as "Shop App" and "impact.com" respectively — pulling them
// again from the sheet too would let a stale sheet number silently
// overwrite a fresher Triple Whale one. The merge logic below only ever
// fills in a channel the OTHER source left as no_data, never overwrites one
// that already has real data, but keeping Shop/Impact out of CHANNEL_ROWS
// entirely avoids the ambiguity of two live sources for the same channel.
//
// BONUS FIX INCLUDED (2026-09-03, same day as the original build): Tomer's
// report didn't mention Pinterest, but it has the exact same symptom as
// Microsoft Ads — it's in Triple Whale's CHANNEL_MAP already, comes back
// `no_data: true` there (Pinterest isn't run as a connected ad platform on
// ND.COM), and — just confirmed live — the P&L sheet already tracks a real
// Pinterest revenue+cost figure the same way it now tracks Microsoft Ads.
// Since the code path is identical, it's included here rather than shipping
// a fix that would need a repeat of this exact investigation the next time
// Tomer notices Pinterest is blank too.
//
// COLLABS ADDED 2026-09-03 (later same day) — Tomer reported "it doesn't
// pull Collabs". Unlike Shop/Impact above, Collabs Affiliate has NO live
// source at all: it's Shopify's Collabs app, which has no MCP/Shopify
// Analytics equivalent (ShopifyQL's documented sources don't expose
// Collabs-app data — same limitation the com-pnl-monthly-update-fast skill
// documents for why it still reads the Collabs app's own dashboard via
// browser rather than a connector) and Triple Whale's CHANNEL_MAP has no
// entry for it either. So this was a real gap, not an intentional
// exclusion like Shop/Impact — Section 4 was silently showing the
// dashboard's stale embedded snapshot (0 for the current month) with no
// "no data" indicator to flag it. Confirmed live via the Google Drive
// connector (reading this exact spreadsheet directly, bypassing the CSV
// export URL) that the sheet has a real "Collabs" row in both the Revenue
// Breakdown and Cost sections — Sep-26 Actual showing $10,160 revenue /
// $928 cost, non-zero and current. Row numbers for both have drifted AGAIN
// since the original 2026-09-03 build (Revenue Breakdown's Collabs row
// moved, and Cost's Collabs row is now ~66 instead of the ~62 last
// recorded in the skill notes) — another live confirmation that the
// dynamic anchor-scan approach below (not hardcoded row numbers) was the
// right call. Dashboard label confirmed as "Collabs Affiliate" by grepping
// dashboard_v2.html's embedded Section 4 data.
//
// IL ADDED 2026-09-08 — Tomer: "on Marketing & Sales Channel Performance in
// ND.IL Doesn't pull data from spreadsheet and for collabs Affiliate as
// well." Root cause: fetchPnlSheetChannels() below had a hard `site !== 'com'`
// gate from when this was first built (see the original SCOPE note above) —
// ND.IL's Section 4 was ENTIRELY frozen on the embedded snapshot, Collabs
// Affiliate included, exactly as reported. Verified live via WebFetch against
// the IL P&L tab's own CSV export (gid 1903859495, same redirect-following
// technique as the Section 7 fetch below) that its Revenue Breakdown and Cost
// sections have the EXACT SAME row labels as ND.COM's tab (SMS Jurney, SMS
// Campaign, Email Jurney, Email Campaign - Newsletter, Microsoft Ads,
// Pinterest, Collabs, TikTok Organic + Affiliates, Organic Revenue (P.N.) —
// all present, same spelling) — and cross-checked the dashboard's own
// embedded Section 4 data for ND.IL to confirm every CHANNEL_ROWS
// dashboardLabel already exists as a row there too. So CHANNEL_ROWS needed NO
// per-site variant for IL — just widening fetchPnlSheetChannels()'s site
// gate to also allow 'il'. ND.EU's tab was checked the same way the same day
// and ALSO matches this layout exactly, but is deliberately not turned on
// yet (see fetchPnlSheetChannels()'s own comment for why — the same
// double-counting audit this IL fix required, not yet done for EU).
//
// DOUBLE-COUNTING FIX REQUIRED ALONGSIDE THIS: IL's OTHER_COST_ROWS (Section
// 7) previously included 'Collabs', 'SMS Campaign', 'Email Jurney', and
// 'Email Campaign - Newsletter' as line items — legitimate at the time,
// since Section 4 wasn't sourcing them for IL yet (see the PER-SITE
// OTHER-COSTS SCOPE note below, written back when this was still true).
// Now that Section 4 pulls these same sheet rows for IL, leaving them in
// OTHER_COST_ROWS.il would count each one TWICE: once in Section 4's
// per-channel spend and again in Section 7's "Other Costs" total (which
// Profit falls back to when the sheet's own "Total Cost" row can't be read
// this sync). Removed all 4 from OTHER_COST_ROWS.il below, matching exactly
// how OTHER_COST_ROWS.com already excludes these same categories for the
// identical reason. ('SMS Jurney' was never in IL's Section 7 list to begin
// with — IL doesn't run that channel; matches it being one of the channels
// HIDDEN_CHANNELS_BY_SITE.il hides from Section 4's IL view in
// dashboard_v2.html — so nothing to remove there.)
//
// SECTION 7 (OTHER COSTS) + LIVE PROFIT/PROFIT MARGIN ADDED 2026-09-03
// (later still) — Tomer: "fix the Profit and the profit margin" ->
// clarified "for all 3 sites... should be formula: net sales - Other
// Costs. also the other costs section doesn't pull from the spreadsheet."
// Section 7 (Other Costs) was, until now, exactly like Profit/Profit
// Margin/Blended ROAS: 100% embedded-snapshot, never touched by a Sync
// (confirmed by grepping server.js — no `other_costs` field anywhere in
// its response). Since Profit needs a live Other Costs total to be a live
// number itself, this fetches Section 7's own line items from the sheet
// the same way CHANNEL_ROWS does for Section 4 — dynamic anchor-scan of
// each site's own "Cost" section, no hardcoded rows.
//
// THIS PART COVERS ALL 3 SITES, unlike CHANNEL_ROWS above (COM+IL as of
// 2026-09-08, EU still pending — see the SCOPE note above) — Tomer
// explicitly asked for all 3 here, and Section 7 already has its own
// curated, DIFFERENT list of line items per site (EU/IL P&L tab row
// layouts inspected live 2026-09-03 via WebFetch against the sheet's own
// CSV export, following its redirect to
// doc-*.googleusercontent.com/export — docs.google.com/.../export
// sometimes 401s through WebFetch directly even once public; the redirect
// URL it hands back always works). EU tab gid confirmed 464121371, IL tab
// gid confirmed 1903859495 (both from the eu-pnl-monthly-update-fast /
// il-pnl-monthly-update-fast skill files, cross-checked live).
//
// PER-SITE OTHER-COSTS SCOPE DIFFERS ON PURPOSE: each site's Section 7
// list (OTHER_COST_ROWS below) is curated to exclude exactly the cost rows
// that ARE tracked in that site's Section 4 (to avoid double-counting) — and
// Section 4's live sheet-coverage differs by site. As of 2026-09-08 (see the
// "IL ADDED" note above): COM and IL both cover Attentive/Microsoft
// Ads/Collabs/Pinterest via Section 4's sheet pull, so both sites' Section 7
// lists exclude Collabs/SMS/Email accordingly. EU's Section 4 does NOT yet
// pull these from the sheet (see fetchPnlSheetChannels()'s own comment for
// why it's not enabled there yet), so EU's Section 7 still legitimately
// includes Impact Affiliate fees, Collabs, SMS/Email costs that COM/IL's
// Section 7 now exclude — that's intentional, not drift, until EU gets the
// same audit. This fetch respects whatever list each site's embedded
// other_costs already has — it does not change which line items appear,
// only makes their values live.
//
// PRODUCT COST / COGS: deliberately NOT read from the sheet for any site.
// Section 1's "COGS" KPI tile already pulls live from Shopify's own
// ShopifyQL cost_of_goods_sold metric (added 2026-08-24, specifically
// because Tomer said the sheet's own COGS number "isn't correct"). Section
// 7's "Product Cost" line item is the same concept — sourcing it from the
// sheet here would silently reintroduce the exact inaccuracy that fix
// already solved, AND could disagree with Section 1's own tile on the same
// dashboard. So OTHER_COST_ROWS never maps a "Product Cost" entry — the
// frontend merge (dashboard_v2.html) fills the "Product Cost" line, and
// COM's combined "PR Box Cost + Product Cost" line, directly from
// live.kpis.cogs instead. COM and IL's sheets both have their own separate
// "PR Box cost" row (returned here as a generic 'PR Box Cost' line item);
// COM's dashboard combines it with COGS into one tile ("per dashboard
// spec"), IL's keeps it as its own standalone tile — that combining
// decision lives in the frontend merge, not here.

const SPREADSHEET_ID =
  process.env.GOOGLE_SHEETS_SPREADSHEET_ID || '11D_QS9rFe8CdG88fNba-onG3arMrDfIxNq3Ta_QUQsQ';
// gid per site's own P&L tab (confirmed live 2026-09-03 — each tab in a
// Google Sheet has its own stable gid, visible in the tab's URL as
// `#gid=...`). Overridable in case a tab is ever recreated (which changes
// its gid) without needing a code change.
const TAB_GID = {
  com: process.env.GOOGLE_SHEETS_COM_GID || '1318706996',
  eu: process.env.GOOGLE_SHEETS_EU_GID || '464121371',
  il: process.env.GOOGLE_SHEETS_IL_GID || '1903859495',
};

function csvExportUrl(site) {
  const gid = TAB_GID[site];
  if (!gid) return null;
  return `https://docs.google.com/spreadsheets/d/${SPREADSHEET_ID}/export?format=csv&gid=${gid}`;
}

// Sheet label -> dashboard label, plus whether a matching Cost-section row
// exists for it. See the LABEL MAPPING note above. Used for ND.COM and
// ND.IL as of 2026-09-08 (see the SCOPE and "IL ADDED" notes above) — shared
// as-is across both sites since their sheet tabs were verified live to have
// identical Revenue Breakdown/Cost row labels for every channel here. Not
// yet used for ND.EU (verified to match too, but not enabled — see
// fetchPnlSheetChannels()'s own comment).
const CHANNEL_ROWS = [
  { sheetLabel: 'SMS Jurney', dashboardLabel: 'Attentive - SMS Journey', hasCost: true },
  { sheetLabel: 'SMS Campaign', dashboardLabel: 'Attentive - SMS Campaign', hasCost: true },
  { sheetLabel: 'Email Jurney', dashboardLabel: 'Attentive - Email Journey', hasCost: true },
  {
    sheetLabel: 'Email Campaign - Newsletter',
    dashboardLabel: 'Attentive - Email Campaign (Newsletter)',
    hasCost: true,
  },
  { sheetLabel: 'Microsoft Ads', dashboardLabel: 'Microsoft Ads', hasCost: true },
  { sheetLabel: ['Pinterest Ads', 'Pinterest'], dashboardLabel: 'Pinterest', hasCost: true },
  // TikTok Organic + Affiliates has no matching Cost-section row of its own
  // (organic has no ad spend) -- per Tomer's request 2026-09-09, ND.COM now
  // sources this channel's "spend" from the TikTok Affiliate program's
  // Commission cost row instead (sheet label 'Commision', a different label
  // than the revenue row, hence the costSheetLabel override below -- see
  // fetchPnlSheetChannels()'s hasCost/costSheetLabel handling). Scoped to
  // 'com' only via the hasCost array: ND.IL's OTHER_COST_ROWS.il still has
  // its own 'Commision' line in Section 7 (Tomer didn't ask to move IL's),
  // so giving IL the same cost source here would double-count it. ND.EU
  // doesn't track a TikTok Affiliate commission at all and hides this
  // channel from Section 4 entirely, so it's unaffected either way.
  // Split into two rows 2026-10-13 per Tomer ("there is no more TikTok
  // Affiliates + Organic, instead there is 2 fields TikTok Affiliates and
  // TikTok Organic") -- the sheet has both rows for every 2026 month. The
  // TikTok Affiliate commission is TikTok Affiliates' spend on ND.COM only:
  // ND.IL keeps its own 'Commision' line in Section 7 (see OTHER_COST_ROWS.il),
  // so giving IL the same cost here would double-count it; ND.EU has no
  // TikTok affiliate program.
  {
    sheetLabel: 'TikTok Affiliates',
    dashboardLabel: 'TikTok Affiliates',
    hasCost: ['com'],
    costSheetLabel: ['TIkTok Affiliate Commision', 'Commision'],
  },
  { sheetLabel: 'TikTok Organic', dashboardLabel: 'TikTok Organic', hasCost: false },
  { sheetLabel: 'Organic Revenue (P.N)', dashboardLabel: 'Organic', hasCost: false },
  // Added 2026-09-03 — see the COLLABS ADDED note in the file header above.
  { sheetLabel: 'Collabs', dashboardLabel: 'Collabs Affiliate', hasCost: true },
];

// Section 7 (Other Costs) sheet label -> dashboard label, one list per site
// (each verified live against that site's own "COM/EU/IL P&L 2026" tab
// 2026-09-03 — see the SECTION 7 note above). 'PR Box Cost' is returned as
// a plain generic line item here for both COM and IL; the frontend decides
// whether to combine it with live COGS (COM) or show it standalone (IL).
const OTHER_COST_ROWS = {
  com: [
    { sheetLabel: 'Boxes', dashboardLabel: 'Boxes' },
    { sheetLabel: 'US - Shipping cost', dashboardLabel: 'US - Shipping Cost' },
    { sheetLabel: 'LATAM / Canada - Shipping cost', dashboardLabel: 'Swap (Global) Shipping Cost' },
    { sheetLabel: 'Pick & Pack', dashboardLabel: 'Pick & Pack Fee' },
    { sheetLabel: 'PPC Agency Fee', dashboardLabel: 'PPC Agency Fee' },
    { sheetLabel: 'Triple Whale - BI Tool', dashboardLabel: 'Triple Whale - BI Tool' },
    { sheetLabel: 'Talent Pop - Cstomer Service', dashboardLabel: 'Talent Pop - Customer Service' }, // sheet has this typo
    { sheetLabel: 'Reach Panel', dashboardLabel: 'Reach Panel' },
    { sheetLabel: 'SEO', dashboardLabel: 'SEO' },
    { sheetLabel: 'Shopify + Apps', dashboardLabel: 'Shopify + Apps' },
    { sheetLabel: 'Impact TBU', dashboardLabel: 'Impact TBU' },
    { sheetLabel: 'Quiz Fees', dashboardLabel: 'Quiz Fees' },
    { sheetLabel: 'Tolstoy Fee', dashboardLabel: 'Tolstoy Fee' },
    { sheetLabel: 'Development', dashboardLabel: 'Development' },
    { sheetLabel: 'Yotpo Loyalty Program', dashboardLabel: 'Yotpo Loyalty Program' },
    { sheetLabel: 'Yotpo Reviews', dashboardLabel: 'Yotpo Reviews' },
    { sheetLabel: 'Gratis', dashboardLabel: 'Gratis' },
    // 'Commision' (sheet's typo for Commission (TikTok Affiliate)) REMOVED
    // 2026-09-09 per Tomer's request -- it now lives in Section 4 as
    // 'TikTok Affiliates + Organic' spend instead (see CHANNEL_ROWS above).
    // Leaving it here too would double-count it. ND.IL's own 'Commision'
    // line is untouched -- Tomer only asked for this on ND.COM.
    { sheetLabel: 'TikTok Gifting', dashboardLabel: 'TikTok Gifting' },
    // Line 58, added to the sheet 2026-11 (TikTok's settlement referral fee).
    { sheetLabel: 'TikTok Shop transaction fee', dashboardLabel: 'TikTok Shop Transaction Fee' },
    { sheetLabel: 'PR Box cost', dashboardLabel: 'PR Box Cost' }, // combined with live COGS client-side, see note above
  ],
  eu: [
    { sheetLabel: 'Boxes', dashboardLabel: 'Boxes' },
    { sheetLabel: 'Europe & ROW - Shipping cost', dashboardLabel: 'Europe & ROW - Shipping Cost' },
    { sheetLabel: 'Netherlands - Shipping cost', dashboardLabel: 'Netherlands - Shipping Cost' },
    { sheetLabel: 'Pick & Pack', dashboardLabel: 'Pick & Pack Fee' },
    { sheetLabel: 'PPC Agency Fee', dashboardLabel: 'PPC Agency Fee' },
    { sheetLabel: 'Triple Whale - BI Tool', dashboardLabel: 'Triple Whale - BI Tool' },
    { sheetLabel: 'Talent Pop - Customer Service', dashboardLabel: 'Talent Pop - Customer Service' },
    { sheetLabel: 'Reach Panel', dashboardLabel: 'Reach Panel' },
    { sheetLabel: 'SEO', dashboardLabel: 'SEO' },
    { sheetLabel: 'Shopify + Apps', dashboardLabel: 'Shopify + Apps' },
    { sheetLabel: 'Impact TBU', dashboardLabel: 'Impact TBU' },
    // 'Impact Affiliate fees', 'Collabs', 'SMS Jurney', 'SMS Campaign',
    // 'Email Jurney', and 'Email Campaign - Newsletter' REMOVED 2026-09-09
    // per Tomer's request, mirroring the IL double-counting fix from
    // 2026-09-08 -- see the "ND.EU added" note on fetchPnlSheetChannels
    // above. Collabs/SMS Jurney/SMS Campaign/Email Jurney/Email Campaign -
    // Newsletter now live in Section 4 (CHANNEL_ROWS above, as 'Collabs
    // Affiliate'/'Attentive - SMS Journey'/'Attentive - SMS Campaign'/
    // 'Attentive - Email Journey'/'Attentive - Email Campaign (Newsletter)')
    // now that Section 4's sheet pull covers ND.EU too -- leaving them here
    // too would double-count them in Section 7's Other Costs total.
    // 'Impact Affiliate fees' is DIFFERENT: unlike the other 5, it has NO
    // Section 4 counterpart (Impact's revenue is Triple-Whale-sourced, and
    // CHANNEL_ROWS has no cost-only entry for it) -- Tomer explicitly chose
    // to just remove it with no replacement (matches ND.COM, which has
    // never tracked this cost anywhere either), not to build it a live home
    // in Section 4. If that decision changes later, this would need real
    // code (CHANNEL_ROWS currently requires a matching Revenue-section row
    // to return anything, and Impact Affiliate fees' sheet label differs
    // from Impact's revenue row label), not just re-adding this line here.
    { sheetLabel: 'Quiz Fees', dashboardLabel: 'Quiz Fees' },
    { sheetLabel: 'Tolstoy Fee', dashboardLabel: 'Tolstoy Fee' },
    { sheetLabel: 'Development', dashboardLabel: 'Development' },
    { sheetLabel: 'Yotpo Loyalty Program', dashboardLabel: 'Yotpo Loyalty Program' },
    { sheetLabel: 'Yotpo Reviews', dashboardLabel: 'Yotpo Reviews' },
    { sheetLabel: 'TikTok Shop transaction fee', dashboardLabel: 'TikTok Shop Transaction Fee' }, // line 58
  ],
  il: [
    { sheetLabel: 'Boxes', dashboardLabel: 'Boxes' },
    { sheetLabel: 'IL - Shipping cost', dashboardLabel: 'IL - Shipping Cost' },
    // NOTE: the IL P&L tab also has a second, generic "Shipping cost" row
    // (no site prefix) directly below "IL - Shipping cost" -- confirmed
    // live 2026-09-09 to be a blank/unused template leftover (every month
    // and the YTD column show "-", no formula) carried over from the
    // COM/EU tabs' two-row shipping split, which doesn't apply to IL
    // (single country, no split). Deliberately NOT mapped here -- do not
    // add it without confirming live that it has actually started holding
    // real numbers.
    { sheetLabel: 'Pick & Pack', dashboardLabel: 'Pick & Pack' },
    { sheetLabel: 'PPC Agency Fee', dashboardLabel: 'PPC Agency Fee' },
    { sheetLabel: 'Triple Whale - BI Tool', dashboardLabel: 'Triple Whale - BI Tool' },
    { sheetLabel: 'Talent Pop - Cstomer Service', dashboardLabel: 'Talent Pop - Customer Service' }, // sheet has this typo (same as COM)
    { sheetLabel: 'Reach Panel', dashboardLabel: 'Reach Panel' },
    { sheetLabel: 'SEO', dashboardLabel: 'SEO' },
    { sheetLabel: 'Shopify + Apps', dashboardLabel: 'Shopify + Apps' },
    { sheetLabel: 'Impact TBU', dashboardLabel: 'Impact TBU' },
    // 'Collabs', 'SMS Campaign', 'Email Jurney', and 'Email Campaign -
    // Newsletter' REMOVED 2026-09-08 — see the "IL ADDED"/"DOUBLE-COUNTING
    // FIX" note near the top of this file. These now live in Section 4
    // (CHANNEL_ROWS above, as 'Collabs Affiliate'/'Attentive - SMS
    // Campaign'/'Attentive - Email Journey'/'Attentive - Email Campaign
    // (Newsletter)') now that Section 4's sheet pull covers ND.IL — leaving
    // them here too would double-count them in Section 7's Other Costs
    // total. ('SMS Jurney' was never in this list — IL doesn't run that
    // channel, see HIDDEN_CHANNELS_BY_SITE.il in dashboard_v2.html.)
    { sheetLabel: 'Quiz Fees', dashboardLabel: 'Quiz Fees' },
    { sheetLabel: 'Tolstoy Fee', dashboardLabel: 'Tolstoy Fee' },
    { sheetLabel: 'Development', dashboardLabel: 'Development' },
    { sheetLabel: 'Yotpo Loyalty Program', dashboardLabel: 'Yotpo Loyalty Program' },
    { sheetLabel: 'Yotpo Reviews', dashboardLabel: 'Yotpo Reviews' },
    { sheetLabel: 'Gratis', dashboardLabel: 'Gratis' },
    // ADDED 2026-09-09: 'Talent Pop - Cstomer Service', 'SEO', 'Impact TBU',
    // 'Gratis', 'Commision', and 'TikTok Gifting' were all present as real
    // Cost-section rows on the live IL P&L tab (confirmed 2026-09-09,
    // with genuine historical Actual values -- e.g. Gratis=791 Aug-26,
    // Impact TBU=3,000 YTD, Commision=10 YTD) but were missing from this
    // array, so Section 7 (Other Costs) never pulled them -- this was the
    // cause of Tomer's "ND.IL Other Costs doesn't pull all the data"
    // report. None of these overlap Section 4's channel coverage (they
    // have no paired revenue channel), so adding them here doesn't
    // reintroduce the double-counting the 2026-09-08 fix removed.
    { sheetLabel: 'Commision', dashboardLabel: 'Commission (TikTok Affiliate)' }, // sheet has this typo (same as COM)
    { sheetLabel: 'TikTok Gifting', dashboardLabel: 'TikTok Gifting' },
    { sheetLabel: 'TikTok Shop transaction fee', dashboardLabel: 'TikTok Shop Transaction Fee' }, // line 58
    { sheetLabel: 'PR Box cost', dashboardLabel: 'PR Box Cost' }, // standalone on IL, not combined with COGS
  ],
};

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Matches the sheet's own header format, e.g. "Sep-26" for September 2026.
function monthLabelFor(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const mon = MONTH_ABBR[d.getUTCMonth()];
  const yy = String(d.getUTCFullYear()).slice(2);
  return `${mon}-${yy}`;
}

// Minimal RFC4180-ish CSV parser — handles quoted fields (including
// embedded commas, embedded newlines, and "" as an escaped quote), \r\n or
// \n line endings. No npm dependency, matches the plain-fetch/no-dependency
// style already used throughout this backend. Returns a 2D array of
// strings, one row per line, ragged rows left as-is (a short row just has
// fewer columns — the lookups below index safely past the end).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      // swallow; \n (or end of text) below closes the row
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  // last field/row if the text didn't end with a newline
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// A not-yet-public (or no-longer-public) sheet's export URL redirects to a
// Google sign-in/HTML page instead of returning CSV — this is fetch()'s
// normal behavior (it follows the redirect), not an error status, so it
// can't be caught with `res.ok` alone. Detect it by checking the response
// actually looks like CSV rather than an HTML document.
function looksLikeCsv(text) {
  const head = text.slice(0, 200).trimStart().toLowerCase();
  return !head.startsWith('<!doctype') && !head.startsWith('<html');
}

// Locates the "Revenue Breakdown" and "Cost" sections in column D (index 3)
// and returns { revenueRows, costRows } — each a Map of trimmed row label
// -> 0-based row index within `rows`. Scanning for these anchor labels
// (rather than hardcoding row numbers) is deliberate: two new rows
// (Pinterest, Microsoft Ads) were inserted into this exact section between
// when this integration was scoped and when it was built, which is exactly
// the kind of drift a hardcoded row number silently breaks on.
// Row-label lookup that tolerates the sheet's label edits (added
// 2026-10-12): case- and spacing-insensitive, takes one label or a list of
// labels to try in order, and knows the renames made in the sheet in
// October 2026 (e.g. "Commision" became "TIkTok Affiliate Commision",
// "Pinterest" became "Pinterest Ads", COM's "PR Box cost" became
// "PR Box cost + product cost"). Last occurrence of a label in a section
// wins, as before.
const normLabel = (v) => String(v == null ? '' : v).toLowerCase().replace(/\s+/g, ' ').trim();
const LABEL_ALIASES = {
  'commision': ['tiktok affiliate commision', 'tiktok affiliate commission'],
  'pinterest': ['pinterest ads'],
  'pr box cost': ['pr box cost + product cost'],
};
class LabelRows {
  constructor() { this.m = new Map(); }
  get size() { return this.m.size; }
  set(label, i) { this.m.set(normLabel(label), i); return this; }
  get(labels) {
    for (const l of (Array.isArray(labels) ? labels : [labels])) {
      const k = normLabel(l);
      if (this.m.has(k)) return this.m.get(k);
      for (const a of LABEL_ALIASES[k] || []) if (this.m.has(a)) return this.m.get(a);
    }
    return undefined;
  }
}

// The row labels sit in column D on every tab — until a column is inserted
// before them (2026-11-11: the IL P&L tab got a "GL Account" column D, which
// moved its labels to column E and left ND.IL's Section 4 Email / SMS /
// Collabs and its sheet costs empty). The label column is now found by
// where "Revenue Breakdown" is written (column D when it can't be found).
function labelColumn(rows) {
  for (let i = 0; i < Math.min(rows.length, 80); i++) {
    const r = rows[i] || [];
    for (let c = 0; c < Math.min(r.length, 10); c++) {
      if (r[c] != null && r[c].trim() === 'Revenue Breakdown') return c;
    }
  }
  return 3;
}
function findRevenueAndCostRows(rows) {
  const labelCol = labelColumn(rows);
  const colD = (i) => (rows[i] && rows[i][labelCol] != null ? rows[i][labelCol].trim() : '');
  let revStart = -1;
  let revEnd = -1;
  let costStart = -1;
  for (let i = 0; i < rows.length; i++) {
    const v = colD(i);
    if (revStart === -1 && v === 'Revenue Breakdown') revStart = i;
    if (revStart !== -1 && revEnd === -1 && v === 'Total Gross Sales') revEnd = i;
    if (costStart === -1 && v === 'Cost' && i > Math.max(revEnd, 0)) costStart = i;
  }

  const revenueRows = new LabelRows();
  if (revStart !== -1 && revEnd !== -1) {
    for (let i = revStart + 1; i < revEnd; i++) {
      const v = colD(i);
      if (v) revenueRows.set(v, i);
    }
  }

  const costRows = new LabelRows();
  if (costStart !== -1) {
    const costEnd = Math.min(rows.length, costStart + 60);
    for (let i = costStart + 1; i < costEnd; i++) {
      const v = colD(i);
      if (v) costRows.set(v, i);
    }
  }

  return { revenueRows, costRows, revStart, labelCol };
}

// Parses a P&L sheet cell's displayed text into a number, or null if it's
// genuinely empty/non-numeric (a bare "-" placeholder the sheet shows for
// zero/blank cells, an error string, etc). Strips thousands-separator
// commas AND whitespace -- not just commas -- because Google Sheets renders
// negative numbers under this sheet's number format as "- 144,493" (a SPACE
// between the minus sign and the digits, i.e. accounting-style spacing),
// and `Number()` refuses to parse that (Number("- 144493") is NaN; only
// Number("-144493") works). Before 2026-09-09 this function only stripped
// commas, so any negative cell silently came back as null/no_data instead
// of its real (negative) value. Caught when ND.IL's "Organic Revenue (P.N)"
// -- a self-balancing plug row that can legitimately go negative -- showed
// no_data:true for Sep-26 despite the sheet clearly showing "- 144,493" in
// that cell (confirmed live via the cell's own formula bar: Sep-26 Actual
// literally computed to -144,493 that day). Stripping all whitespace (not
// just the sign-adjacent gap) is safe here: every value this function ever
// sees is a plain formatted number/currency string, never free text with
// meaningful internal spaces, and a bare "-" placeholder still correctly
// parses to NaN -> null after stripping (nothing left for Number() to read
// but the dash itself). Affects every P&L-sheet reader in this file
// (fetchPnlSheetChannels, fetchPnlSheetOtherCosts, fetchPnlSheetTotalCost,
// fetchPnlSheetMarketingSpend) since they all funnel through this one
// function -- not just the row that surfaced it.
function parseNum(v) {
  if (v === undefined || v === null || v === '') return null;
  // 2026-10-29 review: also "12.5%" (a percent-formatted row such as Profit
  // Margin → 0.125, it used to come back null and silently drop the goal),
  // "(1,234)" accounting negatives and a leading currency symbol.
  let t = String(v).replace(/[,\s]/g, '').replace(/^(-?)[$€₪£]/, '$1');
  let sign = 1;
  if (/^\(.*\)$/.test(t)) { sign = -1; t = t.slice(1, -1); }
  let scale = 1;
  if (t.endsWith('%')) { scale = 0.01; t = t.slice(0, -1); }
  if (t === '' || t === '-') return null;
  const n = Number(t);
  return Number.isFinite(n) ? sign * n * scale : null;
}

// Fetches + parses one site's P&L tab as a 2D array of strings, or null on
// any failure (not shared publicly, HTML instead of CSV, network error,
// too-short response) — always logged, never thrown. Shared by both
// fetchPnlSheetChannels and fetchPnlSheetOtherCosts below so the
// fetch/parse/error-handling logic exists exactly once.
// One download per site shared by everything that reads the sheet
// (2026-10-19, speeding up Sync): a sync used to download the same tab ~8
// times — once per figure read from it (channels, other costs, total cost,
// marketing spend ×2, Shop PPC, RTB House, goals). Now concurrent readers
// share one in-flight download and reuse it for SHEET_ROWS_TTL_MS, so a
// sheet edit shows up on the next Sync a minute later at most.
const SHEET_ROWS_TTL_MS = 60 * 1000;
const sheetRowsCache = new Map(); // site -> { at, promise }
function fetchSheetRows(site) {
  const hit = sheetRowsCache.get(site);
  if (hit && Date.now() - hit.at < SHEET_ROWS_TTL_MS) return hit.promise;
  const promise = downloadSheetRows(site).then((rows) => {
    if (!rows) sheetRowsCache.delete(site); // don't keep a failed download
    return rows;
  });
  sheetRowsCache.set(site, { at: Date.now(), promise });
  return promise;
}

async function downloadSheetRows(site) {
  const url = csvExportUrl(site);
  if (!url) return null;

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) }); // a hung download blocked every sheet reader (2026-10-29 review)
    if (!res.ok) {
      console.error(`googlesheets: CSV export request failed for site=${site} (${res.status}) — is the sheet shared as "Anyone with the link"?`);
      return null;
    }
    const text = await res.text();
    if (!looksLikeCsv(text)) {
      console.error(`googlesheets: got an HTML page instead of CSV for site=${site} — the sheet is probably not shared as "Anyone with the link" (viewer) yet`);
      return null;
    }

    const rows = parseCsv(text);
    if (rows.length < 3) return null;
    return rows;
  } catch (err) {
    console.error(`googlesheets: CSV fetch/parse threw for site=${site}:`, err.message);
    return null;
  }
}

// Locates the Actual column for `start`'s calendar month in an already-
// fetched sheet (`rows`), per the "Goal, Sales %, Actual, G vs A" 4-column
// block convention documented above. Returns the 0-based column index, or
// -1 if that month's column couldn't be found (logged by the caller).
function findActualColIdx(rows, start, site) {
  const targetLabel = monthLabelFor(start);
  const headerRow = rows[1] || []; // row 2 (0-indexed row 1)
  const colIdx = headerRow.findIndex((v) => (v || '').trim() === targetLabel);
  if (colIdx === -1) {
    console.error(`googlesheets: could not find column for month "${targetLabel}" in the ${site} CSV's row 2`);
    return -1;
  }
  // Each month block is Goal, Sales %, Actual, G vs A in that order.
  return colIdx + 2;
}

// Fetches this month's revenue (and cost, where the sheet tracks it) for
// the channels listed in CHANNEL_ROWS. `start` is the sync's start date
// (YYYY-MM-DD) — the calendar month it falls in is the month read from the
// sheet, matching how the P&L sheet itself only has one Actual-column
// bucket per month regardless of the exact day range requested. Returns an
// array shaped like fetchChannelPerformance's (triplewhale.js) output —
// [{ label, no_data }] or [{ label, no_data: false, spend_actual,
// revenue_actual, source: 'pnl_sheet' }] — or null if this site isn't
// covered yet, the sheet isn't shared as "Anyone with the link" yet, the
// month/rows couldn't be located, or the request failed (logged, never
// thrown).
// A channel's revenue cell: its own row, or (when the sheet splits a
// channel across rows, see sumSheetLabels) the sum of those rows. null when
// nothing usable is there.
function channelRevenueCell(entry, revenueRows, cellAt) {
  const rIdx = revenueRows.get(entry.sheetLabel);
  if (rIdx !== undefined) return parseNum(cellAt(rIdx));
  if (!entry.sumSheetLabels) return null;
  let total = null;
  for (const l of entry.sumSheetLabels) {
    const i = revenueRows.get(l);
    const v = i !== undefined ? parseNum(cellAt(i)) : null;
    if (v !== null) total = (total || 0) + v;
  }
  return total;
}

async function fetchPnlSheetChannels(site, start) {
  // ND.IL added 2026-09-08 -- see the "IL ADDED" note above. ND.EU added
  // 2026-09-09 per Tomer's request to remove Collabs/SMS Jurney/SMS
  // Campaign/Email Jurney/Email Campaign - Newsletter from EU's Other Costs
  // (OTHER_COST_ROWS.eu, see below) -- same double-count risk IL had, so
  // Section 4 needs to actually source these live before Section 7 stops
  // showing them, same order of operations as the IL fix. Verified live
  // 2026-09-09 (WebFetch against the EU tab's own CSV export, gid 464121371)
  // before enabling: Collabs/SMS Jurney/SMS Campaign/Email Jurney/Email
  // Campaign - Newsletter all have real Revenue-section rows for EU (e.g.
  // Aug-26 actuals: SMS Jurney revenue 19,105 / cost 1,188, Email Campaign -
  // Newsletter revenue 78,035 / cost 3,938) -- Collabs itself was blank
  // ("-") for both revenue and cost in Aug-26, same as it would've been
  // before this fix, so enabling it doesn't lose anything, it'll just start
  // showing real numbers once the sheet has them. Also checked the "new row
  // for a channel EU doesn't run" risk flagged in the comment this replaced:
  // Microsoft Ads and Pinterest both have BLANK ("-") Revenue-section rows
  // for EU (confirmed live) -- CHANNEL_ROWS requires a parseable revenue
  // value to return anything but no_data:true, and the Section 4 merge in
  // dashboard_v2.html already skips adding a new row for a no_data channel
  // -- so enabling this for EU does NOT add stray $0 Microsoft Ads/Pinterest
  // rows right now. (If EU ever starts tracking those in the sheet for
  // real, a real row appearing is the correct behavior, not a bug.)
  if (site !== 'com' && site !== 'il' && site !== 'eu') return null;
  if (!start) return null;

  const rows = await fetchSheetRows(site);
  if (!rows) return null;

  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;

  const { revenueRows, costRows } = findRevenueAndCostRows(rows);
  if (revenueRows.size === 0) {
    console.error(`googlesheets: could not locate the "Revenue Breakdown" section in the ${site} CSV`);
    return null;
  }

  const cellAt = (rowIdx) => (rows[rowIdx] ? rows[rowIdx][actualColIdx] : undefined);

  return CHANNEL_ROWS.map((entry) => {
    const revenue = channelRevenueCell(entry, revenueRows, cellAt);
    if (revenue === null) return { label: entry.dashboardLabel, no_data: true };

    // hasCost may be `true` (applies to every site this entry is reached
    // for), `false`, or an array of site codes (applies only to those sites
    // -- see the TikTok Organic + Affiliates entry above for why). When a
    // cost row exists under a DIFFERENT label than the revenue row (also
    // true for that entry), costSheetLabel overrides which Cost-section row
    // to read.
    const costApplies = Array.isArray(entry.hasCost) ? entry.hasCost.includes(site) : !!entry.hasCost;
    let spend = 0;
    if (costApplies) {
      const costLabel = entry.costSheetLabel || entry.sheetLabel;
      const cIdx = costRows.get(costLabel);
      const parsedSpend = cIdx !== undefined ? parseNum(cellAt(cIdx)) : null;
      spend = parsedSpend === null ? 0 : parsedSpend;
    }

    return {
      label: entry.dashboardLabel,
      no_data: false,
      spend_actual: spend,
      revenue_actual: revenue,
      source: 'pnl_sheet',
    };
  });
}

// Fetches this month's Section 7 (Other Costs) line items for `site` — see
// the SECTION 7 note above for full rationale. All 3 sites supported.
// Returns an array of { label, no_data } / { label, no_data: false,
// actual, source: 'pnl_sheet' } — one entry per OTHER_COST_ROWS[site] item
// — or null if this site has no mapping, the sheet isn't shared yet, the
// month/rows couldn't be located, or the request failed (logged, never
// thrown). Deliberately does NOT include a "Product Cost" entry for any
// site — see the PRODUCT COST / COGS note above; the frontend sources that
// line item from live Shopify COGS instead.
async function fetchPnlSheetOtherCosts(site, start) {
  const mapping = OTHER_COST_ROWS[site];
  if (!mapping || !start) return null;

  const rows = await fetchSheetRows(site);
  if (!rows) return null;

  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;

  const { costRows } = findRevenueAndCostRows(rows);
  if (costRows.size === 0) {
    console.error(`googlesheets: could not locate the "Cost" section in the ${site} CSV`);
    return null;
  }

  const cellAt = (rowIdx) => (rows[rowIdx] ? rows[rowIdx][actualColIdx] : undefined);

  return mapping.map((entry) => {
    const rIdx = costRows.get(entry.sheetLabel);
    if (rIdx === undefined) return { label: entry.dashboardLabel, no_data: true };
    const actual = parseNum(cellAt(rIdx));
    if (actual === null) return { label: entry.dashboardLabel, no_data: true };
    return { label: entry.dashboardLabel, no_data: false, actual, source: 'pnl_sheet' };
  });
}

// Fetches this month's "Total Cost" row directly from the sheet — added
// 2026-09-07 after Tomer noticed the dashboard's Profit/Profit Margin
// disagreed with the sheet's own Profit row for "the same formula". Root
// cause: the 2026-09-03 fix computed Profit as Net Sales − Section 7's
// "Other Costs" total, but "Other Costs" (OTHER_COST_ROWS above) is only a
// SUBSET of the sheet's true Total Cost row — it deliberately excludes
// whatever cost categories Section 4 already shows per-channel (ad-platform
// spend for every site; for EU/IL that's ALSO SMS/Email/Collabs/Impact fees,
// since those sit in OTHER_COST_ROWS.eu/.il but not .com — see the site
// lists above). Reconstructing "true total cost" client-side by adding
// Section 4's channel spend back on top of Section 7's total would have
// double-counted those categories for EU/IL (present in both sections
// there) while under-counting nothing for COM — an asymmetric, error-prone
// fix. Reading the sheet's own "Total Cost" row directly (it's already a
// single SUM formula covering every cost line, see the sheet's row for the
// exact range) sidesteps that entirely: one number, straight from the same
// authoritative formula Tomer already reviews, for all 3 sites uniformly,
// with no reconstruction logic to get subtly wrong per site.
//
// Uses the SAME live sheet-row-scanning approach as fetchPnlSheetOtherCosts
// (label-scan via findRevenueAndCostRows's costRows map, not a hardcoded
// row number) so this doesn't silently break the next time a row is
// inserted above it. Returns { no_data: false, actual, source: 'pnl_sheet' }
// or { no_data: true } (label not found, month column not found, sheet not
// shared, or the request failed — logged, never thrown), or null if the
// sheet fetch itself failed before any label-scanning could happen.
async function fetchPnlSheetTotalCost(site, start) {
  if (!start) return null;

  const rows = await fetchSheetRows(site);
  if (!rows) return null;

  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;

  const { costRows } = findRevenueAndCostRows(rows);
  if (costRows.size === 0) {
    console.error(`googlesheets: could not locate the "Cost" section in the ${site} CSV (fetchPnlSheetTotalCost)`);
    return null;
  }

  const rIdx = costRows.get('Total Cost');
  if (rIdx === undefined) {
    console.error(`googlesheets: could not find a "Total Cost" row in the ${site} CSV's Cost section`);
    return { no_data: true };
  }
  const actual = parseNum(rows[rIdx] ? rows[rIdx][actualColIdx] : undefined);
  // 2026-12-27 (Tomer): the dashboard shows the sheet's own Profit and Profit Margin for the month.
  const pIdx = costRows.get('Profit');
  const mIdx = costRows.get('Profit Margin');
  const profit = pIdx === undefined ? null : parseNum(rows[pIdx] ? rows[pIdx][actualColIdx] : undefined);
  const margin = mIdx === undefined ? null : parseNum(rows[mIdx] ? rows[mIdx][actualColIdx] : undefined);
  if (actual === null) return { no_data: true };
  return { no_data: false, actual, profit, margin, source: 'pnl_sheet' };
}

// Fetches this month's "Shop PPC" cost row directly from the sheet — added
// 2026-09-10 after Tomer reported Section 4's "Shop App" channel spend isn't
// pulling on ND.COM. Root cause: Shop App's REVENUE is correctly live-synced
// from Triple Whale (src/triplewhale.js, channel id 'shop_app'), but Triple
// Whale genuinely never reports ad spend for it — Shopify's own on-platform
// "Shop" app/marketplace isn't one of the ad-spend tables Triple Whale
// queries, so its `spend` column is architecturally always 0 for this
// channel (see the SHOP APP ADDED note in triplewhale.js). The embedded
// dashboard snapshot has ALWAYS shown a real, nonzero Shop App spend figure
// (e.g. $22,335.51 for ND.COM Aug) — that number came from this exact sheet
// row ("Shop PPC", already summed into MARKETING_COST_ROWS above for the
// Blended ROAS tile) when the snapshot was originally built. But every Sync
// since Triple Whale went live for Section 4 (2026-08-31) has been silently
// OVERWRITING that correct number with Triple Whale's always-0 spend the
// moment mergeChannelSources (server.js) merges Shop App in as "has data,
// not no_data" — the sheet's own Section-4 fallback never got a chance to
// fill it in because Triple Whale already "has" a Shop App entry (just with
// spend permanently wrong for this one field). This fetch gives server.js a
// way to patch Shop App's spend back onto Triple Whale's revenue right after
// the sync, rather than relying on the merge-by-label logic that only fills
// in a field when the winning source left it as no_data entirely.
//
// Confirmed live 2026-09-07 (see the MARKETING_COST_ROWS comment above) that
// "Shop PPC" is one of the 15 labels ALL 3 sites' Cost sections share under
// the identical spelling — so, unlike the TikTok Commission fix (COM-only,
// per Tomer's explicit request and IL's differently-scoped Other Costs
// list), this one is safe and correct to apply uniformly to ND.COM/EU/IL:
// the underlying bug (Triple Whale can't see Shop ad spend on any of the 3
// connected stores) is identical across all of them, not a per-site choice.
//
// Same shape/failure behavior as fetchPnlSheetTotalCost above: returns
// { no_data: false, actual, source: 'pnl_sheet' }, { no_data: true } (label
// or month column not found, sheet not shared), or null (the sheet fetch
// itself failed before any label-scanning could happen) — logged, never
// thrown.
async function fetchPnlSheetShopPpc(site, start) {
  if (!start) return null;

  const rows = await fetchSheetRows(site);
  if (!rows) return null;

  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;

  const { costRows } = findRevenueAndCostRows(rows);
  if (costRows.size === 0) {
    console.error(`googlesheets: could not locate the "Cost" section in the ${site} CSV (fetchPnlSheetShopPpc)`);
    return null;
  }

  const rIdx = costRows.get('Shop PPC');
  if (rIdx === undefined) {
    console.error(`googlesheets: could not find a "Shop PPC" row in the ${site} CSV's Cost section`);
    return { no_data: true };
  }
  const actual = parseNum(rows[rIdx] ? rows[rIdx][actualColIdx] : undefined);
  if (actual === null) return { no_data: true };
  return { no_data: false, actual, source: 'pnl_sheet' };
}

// RTB House spend (added 2026-10-18, Tomer: "the RTB HOUSE ADS Spend you
// pull from the spreadsheet"). Triple Whale has no RTB House ad connection,
// so its spend is always 0 there; the real figure is the sheet's "RTB House
// Ads" cost row (formerly "Criteo Ads"). Same shape / failure behaviour as
// fetchPnlSheetShopPpc above.
async function fetchPnlSheetRtbHouseSpend(site, start) {
  if (!start) return null;
  const rows = await fetchSheetRows(site);
  if (!rows) return null;
  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;
  const { costRows } = findRevenueAndCostRows(rows);
  if (costRows.size === 0) return null;
  const rIdx = costRows.get(['RTB House Ads', 'Criteo Ads']);
  if (rIdx === undefined) {
    console.error(`googlesheets: could not find an "RTB House Ads" row in the ${site} CSV's Cost section`);
    return { no_data: true };
  }
  const actual = parseNum(rows[rIdx] ? rows[rIdx][actualColIdx] : undefined);
  if (actual === null) return { no_data: true };
  return { no_data: false, actual, source: 'pnl_sheet' };
}

// Marketing-only cost rows — added 2026-09-07 to make Section 1's "Blended
// ROAS" tile live (previously 100% frozen at the embedded snapshot, even for
// the CURRENT month — unlike every other KPI tile, it had no live-sync path
// at all). There's no single "Blended ROAS" or "Marketing Spend" row
// anywhere in the sheet to just read directly (confirmed live 2026-09-07 by
// grepping all 3 sites' full CSV export for "blended" — zero matches) — this
// dashboard's Blended ROAS was always a COMPUTED metric
// (Gross Sales ÷ sum of these specific cost lines), first hand-built in
// build_dashboard_data.py when the dashboard's embedded snapshot was
// generated. This list is exactly that script's MARKETING_COST_KEYS,
// translated to the sheet's own row labels instead of that script's
// internal key names, so the live figure is the same formula, not a new
// one — same principle as the 2026-09-07 Total Cost fix (Tomer: "check who
// is wrong and why" when the dashboard and sheet disagreed on Profit).
//
// Confirmed live 2026-09-07 that ALL 3 sites (COM/EU/IL) use these exact 15
// labels in their Cost sections, unlike OTHER_COST_ROWS above (which is a
// genuinely asymmetric per-site list) — so this is intentionally ONE shared
// list, not a per-site map. Only the ROW NUMBERS differ site to site (and
// month to month, as rows are inserted/removed) — findRevenueAndCostRows's
// label-scan handles that the same way it does for every other lookup in
// this file.
const MARKETING_COST_ROWS = [
  'Google Ads',
  'Meta ads',
  'TikTok Shop Ads',
  'Commision', // sheet's own spelling (not a typo in this file) — exact-match lookup
  'TikTok Gifting',
  'Criteo Ads', // renamed 'RTB House Ads' in the sheet (Oct 2026) — whichever exists is counted
  'RTB House Ads',
  'PPC Agency Fee',
  'Shop PPC',
  'Impact TBU',
  'Impact Affiliate fees',
  'Collabs',
  'SMS Jurney', // sheet's own spelling
  'SMS Campaign',
  'Email Jurney', // sheet's own spelling
  'Email Campaign - Newsletter',
];

// Fetches this month's total marketing spend (sum of MARKETING_COST_ROWS)
// for `site`, for whichever month `start` falls in — see the MARKETING_COST_ROWS
// comment above for the full rationale. Same live label-scan approach as
// fetchPnlSheetOtherCosts/fetchPnlSheetTotalCost above (via
// findRevenueAndCostRows's costRows map — never a hardcoded row number).
// Tolerant of individual missing rows: sums whatever it finds and reports
// how many of the 15 expected rows it actually located, rather than failing
// the whole total over one missing/renamed label. Returns
// { no_data: false, actual, source: 'pnl_sheet', rows_found, rows_expected }
// or { no_data: true } (nothing found at all, month column not found, sheet
// not shared) or null (the sheet fetch itself failed before any
// label-scanning could happen) — same failure shape as this file's other
// fetchers, logged, never thrown.
//
// Reused as-is for the MoM comparison period too (server.js calls this a
// second time with the previous month's start date) — findActualColIdx
// looks up whichever month label `start` falls in, so no separate function
// is needed. NOT reused for YoY: the sheet only has 2026 columns (confirmed
// live 2026-09-07 — no prior-year tab exists anywhere in this spreadsheet),
// so a YoY call would just always return { no_data: true } — server.js
// doesn't bother making that call at all rather than spending an extra CSV
// fetch on a comparison that can never succeed with this data source.
async function fetchPnlSheetMarketingSpend(site, start) {
  if (!start) return null;

  const rows = await fetchSheetRows(site);
  if (!rows) return null;

  const actualColIdx = findActualColIdx(rows, start, site);
  if (actualColIdx === -1) return null;

  const { costRows } = findRevenueAndCostRows(rows);
  if (costRows.size === 0) {
    console.error(`googlesheets: could not locate the "Cost" section in the ${site} CSV (fetchPnlSheetMarketingSpend)`);
    return null;
  }

  let total = 0;
  let foundCount = 0;
  for (const label of MARKETING_COST_ROWS) {
    const rIdx = costRows.get(label);
    if (rIdx === undefined) continue;
    const val = parseNum(rows[rIdx] ? rows[rIdx][actualColIdx] : undefined);
    if (val === null) continue;
    total += val;
    foundCount += 1;
  }
  if (foundCount === 0) {
    console.error(`googlesheets: found none of the expected marketing-cost rows in the ${site} CSV's Cost section — layout may have changed`);
    return { no_data: true };
  }
  return {
    no_data: false,
    actual: total,
    source: 'pnl_sheet',
    rows_found: foundCount,
    rows_expected: MARKETING_COST_ROWS.length,
  };
}

// ---------------------------------------------------------------------------
// GOALS, live from the sheet (added 2026-10-12 per Tomer: "the goal October
// on the ND.COM is wrong" -> he chose to read goals live). Until now every
// goal on the dashboard was copied into index.html when it was built, so
// any later change to a Goal cell in the sheet never showed up (Oct COM
// Gross Sales goal: dashboard 844,026 vs sheet 1,200,000).
//
// Reads the "Goal" column (first column of each month's Goal / Sales % /
// Actual / G vs A block) for every 2026 month of one site's tab and returns
// the goals already keyed the way the dashboard uses them:
//   { site, months: { Oct: { kpis: { 'Gross Sales': n, ... },
//                            channels: { 'Google Ads': { spend_goal, revenue_goal }, ... },
//                            other_costs: { 'Boxes': n, ... } }, ... } }
// A goal the sheet doesn't have (row missing / blank) is simply left out,
// and the dashboard keeps its built-in value for it.
const GOAL_CHANNELS = [
  { label: 'Google Ads', rev: ['Google Revenue'], cost: ['Google Ads'] },
  { label: 'Meta Ads', rev: ['Meta Revenue'], cost: ['Meta ads'] },
  { label: 'TikTok Ads', rev: ['TikTok Ads'], cost: ['TikTok Shop Ads'] },
  // The sheet renamed its Criteo rows to "RTB House" / "RTB House Ads" (Oct
  // 2026, Criteo replaced by RTB House). The same rows hold Criteo's goals
  // up to September and RTB House's from October, so each dashboard row
  // only takes its own months (months = index range in GOAL_MONTHS).
  { label: 'Criteo', rev: ['RTB House', 'Criteo'], cost: ['RTB House Ads', 'Criteo Ads'], months: [0, 8] },
  { label: 'RTB House', rev: ['RTB House', 'Criteo'], cost: ['RTB House Ads', 'Criteo Ads'], months: [9, 11] },
  { label: 'Shop App', rev: ['Shop'], cost: ['Shop PPC'] },
  // impact.com spend goal: affiliate fees; on EU / IL the dashboard has always
  // included Impact TBU too (COM shows Impact TBU as its own Other Costs line).
  { label: 'impact.com', rev: ['Impact'], cost: ['Impact Affiliate fees'], costPlus: { eu: ['Impact TBU'], il: ['Impact TBU'] } },
  { label: 'Collabs Affiliate', rev: ['Collabs'], cost: ['Collabs'] },
  { label: 'Attentive - SMS Journey', rev: ['SMS Jurney'], cost: ['SMS Jurney'] },
  { label: 'Attentive - SMS Campaign', rev: ['SMS Campaign'], cost: ['SMS Campaign'] },
  { label: 'Attentive - Email Journey', rev: ['Email Jurney'], cost: ['Email Jurney'] },
  { label: 'Attentive - Email Campaign (Newsletter)', rev: ['Email Campaign - Newsletter'], cost: ['Email Campaign - Newsletter'] },
  { label: 'Pinterest', rev: ['Pinterest Ads', 'Pinterest'], cost: ['Pinterest Ads'] },
  { label: 'Snapchat', rev: ['Snapchet Ads', 'Snapchat Ads'], cost: ['Snapchat Ads'] },
  { label: 'Microsoft Ads', rev: ['Microsoft Ads'], cost: ['Microsoft Ads'], organicGuard: true },
  // ChatGPT Ads goals (2026-12-23, Tomer: "goals from spreadsheet"): the sheet's
  // "ChatGpt Ads" rows — revenue and cost on all three tabs; ND.IL's cost row is
  // labelled just "ChatGpt".
  { label: 'ChatGPT Ads', rev: ['ChatGpt Ads', 'ChatGPT Ads'], cost: ['ChatGpt Ads', 'ChatGPT Ads', 'ChatGpt', 'ChatGPT'] },
  { label: 'Organic', rev: ['Organic Revenue (P.N)'], spendZero: true, organicGuard: true },
  { label: 'TikTok Affiliates', rev: ['TikTok Affiliates'], cost: ['TIkTok Affiliate Commision', 'Commision'], costSites: ['com'] },
  { label: 'TikTok Organic', rev: ['TikTok Organic'], spendZero: true },
];
const REVENUE_GOAL_HOLD = [];
const GOAL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const goalsCache = new Map(); // site -> { at, value }
const GOALS_TTL_MS = 5 * 60 * 1000;

// The tab's "Date Updated:" cell (B2, e.g. "7.10.2026" = 7 Oct 2026, day
// first) as YYYY-MM-DD, or null. The month-to-date actuals run from the 1st
// through this day, so Section 4 uses it to compare the month in progress
// with last month per day (added 2026-10-13).
function sheetUpdatedDate(rows) {
  const r = rows[1] || [];
  const raw = String((r[1] || '') || (r[2] || '')).trim();
  const m = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]), mo = Number(m[2]), y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

async function fetchPnlSheetGoals(site) {
  if (!TAB_GID[site]) return null;
  const hit = goalsCache.get(site);
  if (hit && Date.now() - hit.at < GOALS_TTL_MS) return hit.value;
  const rows = await fetchSheetRows(site);
  if (!rows) return hit ? hit.value : null; // keep serving the last good copy

  const { revenueRows, costRows, revStart, labelCol } = findRevenueAndCostRows(rows);
  // Top-of-sheet KPI rows (above "Revenue Breakdown") and the bottom
  // Total Cost / Profit rows.
  const topRows = new LabelRows();
  for (let i = 0; i < (revStart === -1 ? rows.length : revStart); i++) {
    const v = rows[i] && rows[i][labelCol] != null ? rows[i][labelCol].trim() : '';
    if (v && topRows.get(v) === undefined) topRows.set(v, i);
  }
  const header = rows[1] || [];
  const out = { site, months: {}, fetched_at: new Date().toISOString(), updated: sheetUpdatedDate(rows) };
  for (const mon of GOAL_MONTHS) {
    const col = header.findIndex((v) => (v || '').trim() === `${mon}-26`);
    if (col === -1) continue;
    const at = (map, labels) => { const i = map.get(labels); return i === undefined ? null : parseNum(rows[i] ? rows[i][col] : undefined); };
    const sumRows = (map, labels) => { let t = null; for (const l of labels) { const v = at(map, l); if (v !== null) t = (t || 0) + v; } return t; };

    const gross = at(topRows, 'Gross Sales');
    const ret = at(topRows, 'Returns');
    const disc = at(topRows, 'Discounts');
    const kpis = {};
    const put = (k, v) => { if (v !== null && v !== undefined && Number.isFinite(v)) kpis[k] = v; };
    put('Gross Sales', gross);
    put('Net Sales', at(topRows, 'Net Sales'));
    put('Discounts', disc === null ? null : Math.abs(disc));
    put('% Discount Ratio', disc !== null && gross ? Math.abs(disc) / gross : null);
    put('Returns', ret === null ? null : Math.abs(ret));
    put('% Returns Ratio', ret !== null && gross ? Math.abs(ret) / gross : null);
    put('COGS', at(costRows, 'Product Cost'));
    put('AOV', at(topRows, 'Avg. Cart Value'));
    put('Number of Orders', at(topRows, 'Orders'));
    put('Profit', at(costRows, 'Profit'));
    put('Profit Margin', at(costRows, 'Profit Margin'));
    // Blended ROAS goal: gross sales goal ÷ the same marketing-cost rows the
    // dashboard's Blended ROAS actual uses (MARKETING_COST_ROWS).
    const mkt = sumRows(costRows, MARKETING_COST_ROWS);
    put('Blended ROAS', gross && mkt ? gross / mkt : null);

    // When the "Organic Revenue (P.N)" row is empty for this month while the
    // gross goal isn't, the sheet's Organic plug formula has moved into
    // another row (COM, Oct 2026: it sits in the row labelled "Microsoft
    // Ads"), so neither row can be trusted -> both are left out.
    // Safety net (2026-10-12): on 12 Oct the COM Organic plug formula had
    // moved into the row labelled "Microsoft Ads" and "Organic Revenue (P.N)"
    // was empty — Tomer fixed the sheet on 13 Oct. If a month's Organic row is
    // ever empty again while the gross goal isn't, both revenue goals keep the
    // dashboard's built-in values for that month. REVENUE_GOAL_HOLD can hold
    // a site code to force that for a whole site.
    const organicBroken = REVENUE_GOAL_HOLD.includes(site) || (gross !== null && at(revenueRows, 'Organic Revenue (P.N)') === null);
    const channels = {};
    for (const c of GOAL_CHANNELS) {
      if (c.months && (GOAL_MONTHS.indexOf(mon) < c.months[0] || GOAL_MONTHS.indexOf(mon) > c.months[1])) continue;
      const g = {};
      if (!(c.organicGuard && organicBroken)) {
        let rev = at(revenueRows, c.rev);
        if (rev === null && c.revSum) rev = sumRows(revenueRows, c.revSum);
        if (rev !== null) g.revenue_goal = rev;
      }
      if (c.spendZero) g.spend_goal = 0;
      else if (c.cost && (!c.costSites || c.costSites.includes(site))) {
        let sp = at(costRows, c.cost);
        const plus = c.costPlus && c.costPlus[site] ? sumRows(costRows, c.costPlus[site]) : null;
        if (plus !== null) sp = (sp || 0) + plus;
        if (sp !== null) g.spend_goal = sp;
      }
      // ROAS goal (2026-10-19, Tomer: "for the ROAS we entering a goal, you
      // pull the goal from the spreadsheet next to the Revenue Breakdown on
      // column C"). Column C of the channel's Revenue Breakdown row (column
      // A says "ROAS"); the same figure for every month.
      if (c.rev) {
        const ri = revenueRows.get(c.rev);
        const raw = ri === undefined || !rows[ri] ? null : rows[ri][2];
        const roas = raw == null ? null : parseNum(String(raw).replace(/[x×]/gi, ''));
        if (roas !== null && roas > 0) g.roas_goal = roas;
      }
      if (Object.keys(g).length) channels[c.label] = g;
    }

    const other_costs = {};
    for (const e of OTHER_COST_ROWS[site] || []) {
      const v = at(costRows, e.sheetLabel);
      if (v !== null) other_costs[e.dashboardLabel] = v;
    }
    const pc = at(costRows, 'Product Cost');
    if (pc !== null) other_costs['Product Cost'] = pc;

    // This month's Gross Sales ACTUAL (the block's 3rd column). Section 4
    // compares it with Shopify's gross so far to tell how many days the
    // sheet's month-to-date figures cover (the "Date Updated" cell isn't
    // always moved when the figures are refreshed — 13 Oct 2026 it said
    // 7.10 while the figures ran through the 12th/13th).
    const gIdx = topRows.get('Gross Sales');
    const grossActual = gIdx === undefined ? null : parseNum(rows[gIdx] ? rows[gIdx][col + 2] : undefined);
    out.months[mon] = { kpis, channels, other_costs, gross_actual: grossActual, organic_row_broken: organicBroken || undefined };
  }
  goalsCache.set(site, { at: Date.now(), value: out });
  return out;
}

// A closed month exactly as the P&L sheet has it (2026-11-22, Tomer: "the
// numbers should be equal and the sources should be the same, you should use
// the same numbers the P&L Spreadsheet is using"; he chose "Sheet for closed
// months"). Reads the month's Actual column: every channel's revenue and
// cost (GOAL_CHANNELS — the same sheet rows the goals come from), every
// Other Costs line (OTHER_COST_ROWS, incl. line 58 TikTok Shop transaction
// fee), Product Cost and Gross Sales. A row that exists but shows "-" is 0,
// as in the sheet. Returns null when the month has no Gross Sales actual.
async function fetchPnlSheetMonthActuals(site, start) {
  if (!TAB_GID[site] || !start) return null;
  const rows = await fetchSheetRows(site);
  if (!rows) return null;
  const col = findActualColIdx(rows, start, site);
  if (col === -1) return null;
  const { revenueRows, costRows, revStart, labelCol } = findRevenueAndCostRows(rows);
  const topRows = new LabelRows();
  for (let i = 0; i < (revStart === -1 ? rows.length : revStart); i++) {
    const v = rows[i] && rows[i][labelCol] != null ? rows[i][labelCol].trim() : '';
    if (v && topRows.get(v) === undefined) topRows.set(v, i);
  }
  const cell = (map, labels) => { const i = map.get(labels); return i === undefined ? undefined : (parseNum(rows[i] ? rows[i][col] : undefined) ?? 0); };
  const gross = cell(topRows, 'Gross Sales');
  if (!gross) return null;
  const monIdx = new Date(`${start}T00:00:00Z`).getUTCMonth();
  const channels = {};
  for (const c of GOAL_CHANNELS) {
    if (c.months && (monIdx < c.months[0] || monIdx > c.months[1])) continue;
    let revenue = c.rev ? cell(revenueRows, c.rev) : undefined;
    if (revenue === undefined && c.revSum) { const vs = c.revSum.map((l) => cell(revenueRows, l)).filter((v) => v !== undefined); revenue = vs.length ? vs.reduce((t, v) => t + v, 0) : undefined; }
    let spend;
    if (c.spendZero) spend = 0;
    else if (c.cost && (!c.costSites || c.costSites.includes(site))) {
      // The channel's own cost row only (costPlus is for the goals; Impact
      // TBU is its own Other Costs line).
      spend = cell(costRows, c.cost);
    }
    if (revenue === undefined && spend === undefined) continue;
    channels[c.label] = { revenue: revenue === undefined ? null : revenue, spend: spend === undefined ? null : spend };
  }
  const other_costs = (OTHER_COST_ROWS[site] || []).map((e) => {
    const v = cell(costRows, e.sheetLabel);
    return v === undefined ? { label: e.dashboardLabel, no_data: true } : { label: e.dashboardLabel, no_data: false, actual: v, source: 'pnl_sheet' };
  });
  return { gross, channels, other_costs, product_cost: cell(costRows, 'Product Cost') ?? null, total_cost: cell(costRows, 'Total Cost') ?? null, updated: sheetUpdatedDate(rows) };
}

// Attentive costs feed (2026-11-22, Tomer: "SMS Jurney, SMS Campaign, Email
// Jurney, Email Campaign - Newsletter ... pull directly from the source"; he
// chose a daily scheduled task). Attentive has no API this server can call,
// so a scheduled task reads Attentive's own reporting every morning (all 3
// accounts) and writes one row per store per month to the "ND Dashboard -
// Attentive feed" sheet (shared as view-by-link, read here as CSV):
//   sms_journey_cost   = Journeys & Received Billable Spend (Text)
//   sms_campaign_cost  = Campaign Billable Spend (Text)
//   email_*_cost       = Email sends / 1000 x $0.70 (Attentive doesn't bill
//                        email by journey vs campaign — same formula as the
//                        P&L sheet)
// Checked 2026-11-22 against the P&L sheet for Oct 2026: COM $1,196 / $4,263
// / $72 / $2,003 and EU $2,095 / $2,879 / $32 / $255 — identical. Amounts are
// in USD as Attentive reports them, unconverted (same as the sheet). ND.IL
// has no Attentive SMS (its SMS Campaign row is Adscale's, kept from the P&L
// sheet) — blank cells are left alone.
const ATTENTIVE_FEED_ID = process.env.ATTENTIVE_FEED_SHEET_ID || '1YM6rM8VlcmiPby_A9KuQbqPr6l2KKeOECEFd12cGD0A';
const ATTENTIVE_FEED_TTL_MS = 10 * 60 * 1000;
let attentiveFeedCache = null; // { at, promise }
function fetchAttentiveFeed() {
  if (attentiveFeedCache && Date.now() - attentiveFeedCache.at < ATTENTIVE_FEED_TTL_MS) return attentiveFeedCache.promise;
  const promise = (async () => {
    try {
      const res = await fetch(`https://docs.google.com/spreadsheets/d/${ATTENTIVE_FEED_ID}/export?format=csv`, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) { console.error(`googlesheets: Attentive feed request failed (${res.status})`); return null; }
      const text = await res.text();
      if (!looksLikeCsv(text)) { console.error('googlesheets: Attentive feed came back as HTML — is it shared as "Anyone with the link"?'); return null; }
      const rows = parseCsv(text);
      const head = (rows[0] || []).map((h) => String(h || '').trim());
      return rows.slice(1).filter((r) => r && r[0]).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] == null ? '' : String(r[i]).trim()])));
    } catch (err) {
      console.error('googlesheets: Attentive feed fetch threw:', err.message);
      return null;
    }
  })();
  promise.then((v) => { if (!v) attentiveFeedCache = null; });
  attentiveFeedCache = { at: Date.now(), promise };
  return promise;
}
const ATTENTIVE_FEED_COLS = {
  'Attentive - SMS Journey': 'sms_journey_cost',
  'Attentive - SMS Campaign': 'sms_campaign_cost',
  'Attentive - Email Journey': 'email_journey_cost',
  'Attentive - Email Campaign (Newsletter)': 'email_campaign_cost',
};
// Costs for whole calendar months only (start = a month's 1st, end = a later
// month's 1st, every month in the feed); null otherwise, so the P&L sheet's
// figures stay. Returns { costs: { label: amount }, through }.
async function fetchAttentiveCosts(site, start, end) {
  if (!/^\d{4}-\d{2}-01$/.test(String(start)) || !/^\d{4}-\d{2}-01$/.test(String(end)) || end <= start) return null;
  const feed = await fetchAttentiveFeed();
  if (!feed) return null;
  const months = [];
  for (let d = new Date(`${start}T00:00:00Z`); d.toISOString().slice(0, 10) < end; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(d.toISOString().slice(0, 7));
  const rows = months.map((m) => feed.find((r) => r.site === site && r.month === m));
  if (rows.some((r) => !r)) return null;
  const costs = {};
  Object.entries(ATTENTIVE_FEED_COLS).forEach(([label, col]) => {
    // QA 2026-12-27: cells come back as displayed text ("1,234.56", "$12"), which
    // Number() reads as NaN and used to add as 0. parseNum handles those; a cell
    // that still can't be read drops the label (the P&L sheet figure stays).
    const vals = rows.map((r) => parseNum(r[col]));
    if (vals.some((v) => v === null)) return;
    costs[label] = vals.reduce((t, v) => t + v, 0);
  });
  const through = rows.map((r) => r.through).filter(Boolean).sort().pop() || null;
  return Object.keys(costs).length ? { costs, through } : null;
}

module.exports = {
  fetchAttentiveCosts,
  parseNum,
  fetchPnlSheetMonthActuals,
  fetchPnlSheetChannels,
  fetchPnlSheetOtherCosts,
  fetchPnlSheetTotalCost,
  fetchPnlSheetMarketingSpend,
  fetchPnlSheetShopPpc,
  fetchPnlSheetRtbHouseSpend,
  fetchPnlSheetGoals,
  CHANNEL_ROWS,
  OTHER_COST_ROWS,
  MARKETING_COST_ROWS,
  parseCsv,
};
