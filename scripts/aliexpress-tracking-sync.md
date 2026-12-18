# AliExpress -> trendycatch.us tracking sync

Robbie places TrendyCatch fulfilment orders by hand on AliExpress (not
through DSers), then needs each order's AliExpress tracking number copied
into the matching trendycatch.us order. This is the fast, scripted way to
do that sync (replaces clicking into every order on both sides).

## Step 1 — scrape AliExpress orders (Claude in Chrome)

For each order on https://www.aliexpress.com/p/order/index.html:

1. Navigate to `https://www.aliexpress.com/p/order/detail.html?orderId=<id>`
   and read the page text (`get_page_text`, ~1500 chars is enough) to get
   the **Shipping name** (first line under "Free returns...This the first
   return...") and the order date/product.
2. Navigate to `https://www.aliexpress.com/p/tracking/index.html?tradeOrderId=<id>`
   and read the page text (~700 chars) to get the **Tracking number**.
   Note: `javascript_exec` on the tracking page is often BLOCKED (treated as
   credential-like text) — always use `get_page_text` there instead.
3. Batch 3 orders per `chrome_browser_batch` call (navigate, get_page_text,
   navigate, get_page_text) x3 = 12 actions, well under the 25-action cap.
4. Watch for "Your package's tracking number was changed by carrier
   company" on the tracking page — when that note appears, the number
   listed AFTER it is the current one; an older number may still be saved
   on trendycatch.us and needs updating.

Build a JS array: `[{name: "<shipping name>", tracking: "<tracking number or null>"}, ...]`

## Step 2 — match + update via the admin API (one script, no clicking)

Open (or reuse) the trendycatch.us admin tab (`https://trendycatch.us/admin`,
already logged in) and run this in that tab's JS console via
`chrome_javascript_tool` (same-origin `fetch` carries the httpOnly admin
session cookie automatically — no need to read or store the cookie):

```js
const aliexpress = [ /* the array from step 1 */ ];
const res = await fetch('/admin-order-history', {credentials:'same-origin'});
const orders = (await res.json()).orders;
const norm = s => (s||'').toLowerCase().trim();

const diffs = [];
for (const ax of aliexpress) {
  if (!ax.tracking) continue; // still "Processing" on AliExpress, nothing to sync yet
  const match = orders.find(o => norm(o.shipping_name) === norm(ax.name));
  if (!match) { diffs.push({name: ax.name, result: 'NO MATCH'}); continue; }
  if (match.tracking_number !== ax.tracking) {
    diffs.push({id: match.id, name: ax.name, current: match.tracking_number, shouldBe: ax.tracking});
  }
}
JSON.stringify(diffs, null, 1); // review before applying
```

Review the `diffs` list, then apply each one with:

```js
await fetch('/admin-order-history', {
  method: 'POST',
  credentials: 'same-origin',
  headers: {'content-type': 'application/json'},
  body: JSON.stringify({ id: '<match.id>', status: 'fulfilled', trackingNumber: '<shouldBe>' })
}).then(r => r.json());
```

Caveats:
- A name with no match usually just needs a looser compare (e.g. "Percy M"
  vs "Percy Mulumba" — AliExpress masks/shortens some names). Check the
  order's shipping address before assuming it's really unmatched.
- Saving a changed tracking number re-sends the "your order has shipped"
  email to the customer (`admin-order-history.ts`'s `trackingChanged`
  check) — fine for a genuinely new number, but don't re-save unchanged
  ones.
- "Processing" AliExpress orders have no tracking yet — leave them
  Unfulfilled on trendycatch.us until AliExpress ships them.

## Why not fully unattended

AliExpress has no official buyer-side order API, so this still needs a
signed-in Chrome session (Claude in Chrome) to read orders/tracking each
time — it can't run as a headless scheduled task without the browser.
What's scripted is everything on the trendycatch.us side: matching and
saving is one `fetch` call per order instead of opening each order's page
and typing into the tracking field by hand.
