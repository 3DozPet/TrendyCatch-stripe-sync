# trendycatch.us — Cloudflare Pages site

Multi-product dropshipping landing page for TrendyCatch, built as a
Cloudflare Pages site with Pages Functions. Lives in this repo's `/web`
directory alongside the existing `netlify/functions/` (which keeps serving
Pureglow Clearance — untouched).

## What's here

| File | Purpose |
|---|---|
| `index.html` | Main landing page — 15 products, geo-based AU/NZ/US/CA pricing, Buy Now buttons, Meta/TikTok/Google pixels |
| `admin.html` | Live order feed — polls for new orders every 5s and plays a synthesized chime; shows each order's ad-platform source |
| `thank-you.html` | Stripe `success_url` destination |
| `privacy-policy.html` | Privacy policy — data collected, pixel/cookie disclosure (AU/NZ/US/CA) |
| `terms-of-service.html` | Terms of service |
| `refund-policy.html` | Refund &amp; return policy |
| `shipping-policy.html` | Shipping policy — zones, timelines, free-shipping note |
| `products.json` | The 15 products: title, "hook" description, variant, per-country prices |
| `functions/geo.ts` | `GET /geo` — Cloudflare edge country detection |
| `functions/config.ts` | `GET /config` — public pixel/tag IDs, read from env |
| `functions/create-checkout.ts` | `POST /create-checkout` — builds a Stripe Checkout Session server-side (price is always re-read from `products.json`, never trusted from the client) |
| `functions/stripe-order-sync.ts` | `POST /stripe-order-sync` — Stripe webhook; creates the paid Shopify order, tags it, fires Meta/TikTok/GA4 server-side Purchase events, and writes the order-alert entry for `admin.html` |
| `functions/admin-orders.ts` | `GET /admin-orders` — feeds `admin.html` from KV |

## How an order flows

1. Visitor lands on `index.html`. The page detects their country via `/geo`
   and which ad platform they arrived from (UTM params, each network's
   click-id param — `fbclid`, `ttclid`, `gclid`, etc. — or the referrer),
   stored for the session.
2. They click **Buy Now** → `POST /create-checkout` with the product id,
   country and detected source → a Stripe Checkout Session is created and
   they're redirected to Stripe's hosted page, which collects full name,
   email, phone and shipping address.
3. On payment, Stripe calls the `stripe-order-sync` webhook, which:
   - creates a **paid, unfulfilled** Shopify order tagged `TrendyCatch`,
     `stripe-auto-sync`, a dedup hash tag, and `source-<platform>`;
   - fires server-side **Purchase** events to Meta CAPI, TikTok Events API
     and GA4 Measurement Protocol;
   - writes a short-lived entry to KV so `admin.html` can show it live.
4. `admin.html` (open it on a screen near you) polls every 5 seconds and
   plays a chime for each new order, showing the customer, items, total and
   **which platform it came from** — Facebook, Instagram, TikTok, Google,
   YouTube, etc. — right in the order card.

## Policy pages

Meta, TikTok and Google Ads all require a Privacy Policy, Terms of Service
and a clear Refund/Return policy to be reachable from the site before
they'll approve ad accounts/campaigns — these are linked in the footer of
every page:

- `privacy-policy.html` — discloses what's collected (name/email/phone/
  address via Stripe), and the Meta/TikTok/Google pixels and hashed-email
  conversion tracking used for ads, with rights sections for Australia
  (Privacy Act 1988), New Zealand (Privacy Act 2020), the US (state laws
  like CCPA) and Canada (PIPEDA).
- `terms-of-service.html` — order/payment terms, consumer-guarantee
  carve-out for AU/NZ/US/CA consumer protection law.
- `refund-policy.html` — 30-day change-of-mind returns, free replacement/
  refund for damaged or faulty items, cancellation terms.
- `shipping-policy.html` — per-country delivery estimates, free-shipping
  note (shipping cost is already built into the displayed price).

These are a solid starting draft, not legal advice — have them reviewed by
someone qualified in your jurisdiction before relying on them, especially
the consumer-guarantee and privacy-rights sections.

## Required environment variables (set in Cloudflare Pages → Settings → Environment variables)

| Variable | Used by | Required? |
|---|---|---|
| `STRIPE_SECRET_KEY` | create-checkout, stripe-order-sync | Yes |
| `STRIPE_WEBHOOK_SECRET` | stripe-order-sync | Yes |
| `SHOPIFY_STORE_DOMAIN` | stripe-order-sync | Yes (e.g. `3doz.myshopify.com`) |
| `SHOPIFY_ADMIN_TOKEN` | stripe-order-sync | Yes |
| `ORDER_EMAIL` | stripe-order-sync | No (defaults to `support@trendycatch.us`) |
| `SITE_URL` | create-checkout, stripe-order-sync | No (defaults to the deployment's own origin) |
| `META_PIXEL_ID` | config, stripe-order-sync | No — Meta tracking skipped if unset |
| `META_CAPI_ACCESS_TOKEN` | stripe-order-sync | No |
| `TIKTOK_PIXEL_CODE` | config, stripe-order-sync | No — TikTok tracking skipped if unset |
| `TIKTOK_ACCESS_TOKEN` | stripe-order-sync | No |
| `GA4_MEASUREMENT_ID` | config, stripe-order-sync | No — GA4/Google tracking skipped if unset |
| `GA4_API_SECRET` | stripe-order-sync | No |
| `GOOGLE_ADS_CONVERSION_ID` | config | No (optional, e.g. `AW-123456789`) |
| `TRENDLER_AUTOMATION_KEY` | admin-trendler-settings, admin-trendler-discoveries | Only needed for the Trendler "Find new products" daily search (see below) |
| `GITHUB_TOKEN` | admin-trendler-discoveries | Only needed to approve/publish a Trendler discovery (see below) |
| `GITHUB_REPO` | admin-trendler-discoveries | No — defaults to `3DozPet/TrendyCatch-stripe-sync` |
| `GITHUB_BRANCH` | admin-trendler-discoveries | No — defaults to `main` |

### Trendler — "Find new products" (trend search)

The Trendler tab's "Find new products" section lets a scheduled search job
propose new, English-only product listings (title, bullets, photos, a
supplier link, and $20–50 prices with ≥30% profit built in) for you to
approve or reject from the dashboard — nothing goes live until you click
**Approve & publish** on a card. Two things to set up once, in the
Cloudflare Pages dashboard → your project → Settings → Environment
variables:

1. **`TRENDLER_AUTOMATION_KEY`** — any long random string you generate once
   (e.g. `openssl rand -hex 32`). The daily search job authenticates with
   `Authorization: Bearer <this value>` instead of logging in as you, so it
   can only ever add `pending` candidates (via `POST /admin-trendler-
   discoveries` with `{"action":"insert", ...}`) or read the daily-count
   setting (`GET /admin-trendler-settings`) — it can never approve, reject,
   or touch an order.
2. **`GITHUB_TOKEN`** — a GitHub fine-grained personal access token
   (github.com → Settings → Developer settings → Fine-grained tokens),
   scoped to only this repository, with **Contents: Read and write**
   permission and nothing else. This is what lets clicking **Approve &
   publish** commit the new product straight into `web/products.json` —
   Cloudflare Pages then auto-deploys it live within a minute or two, the
   same as any other push to `main`.

Until both are set, the "Find new products" list stays empty (no
`TRENDLER_AUTOMATION_KEY` means the search job can't insert candidates) and
**Approve & publish** fails with a clear "GITHUB_TOKEN is not configured"
error instead of silently doing nothing.

**"Run now"** — next to the daily-count setting, a "Products to find this
run" box, a **Supplier platform** dropdown (Auto, AliExpress, Alibaba, 1688,
Taobao, CJdropshipping, Shein, DHgate, Temu, Banggood — never EPROLO) and a
**Run now** button let you queue one extra, on-demand search without
waiting for the daily schedule, via `admin-trendler-run.ts` (migration
`0011_trendler_run_requests.sql`, platform column added in
`0012_trendler_run_requests_platform.sql`). Clicking it only writes a
`pending` row — this static site has no way to kick off the search job
directly — so a separate scheduled check (same automation account as the
daily job) polls `GET /admin-trendler-run` and, when it finds a pending row,
runs one extra search for that many products from the chosen platform (or
whichever fits best per candidate, if "Auto" was picked) and marks the row
consumed. That poll runs on its own schedule (roughly hourly), so a queued
run usually starts within the hour, not instantly. "Cancel run" clears a
queued request before it's picked up. Uses the same `TRENDLER_AUTOMATION_KEY`
as above — no extra variable to set.

## KV namespace (for the admin order-alert feed)

1. `wrangler kv namespace create trendycatch-orders`
2. In the Cloudflare Pages dashboard → your project → Settings → Functions →
   KV namespace bindings → add binding name **`ORDERS_KV`** pointing at the
   namespace you just created.
3. (Optional, for local `wrangler pages dev`) paste the namespace id into
   `wrangler.toml`.

If `ORDERS_KV` isn't bound, the site still works end-to-end — orders still
sync to Shopify and pixels still fire — `admin.html` just won't show
anything, since that binding only feeds the live-order-sound dashboard.

### Applying a new D1 migration

Order history/customers, and the live-visitor heartbeat (`visitor-ping.ts` /
`live-visitors.ts`), are stored in the `ORDERS_DB` D1 database, under
`web/migrations/`. A new `.sql` file there isn't applied automatically on
deploy — run it once yourself after merging:

```
npx wrangler d1 migrations apply trendycatch-orders --remote
```

(run from the `web/` directory, logged in to the right Cloudflare account).
Until a migration is applied, the feature it adds fails safe — e.g. with no
`live_visitors` table yet, `/visitor-ping` and `/live-visitors` will error
on every call rather than show live data.

## Deploying

No `CLOUDFLARE_API_TOKEN` is available in the environment this was built in,
so it can't be deployed directly from here. To connect it:

1. Push this repo to GitHub (already done, if you're reading this from the repo).
2. In the Cloudflare dashboard: **Workers & Pages → Create → Pages → Connect
   to Git** → pick `3DozPet/TrendyCatch-stripe-sync`.
3. Set **Build output directory** to `web` (root directory of this
   subproject) and leave the build command empty — this is a static site
   with Pages Functions, nothing to build.
4. Add the environment variables above under Settings → Environment
   variables (for both Production and Preview).
5. Add the KV namespace binding described above.
6. Set a custom domain of `trendycatch.us` under the project's Custom
   domains tab (point its DNS at Cloudflare if it isn't already).
7. In Stripe's dashboard, add a webhook endpoint pointing at
   `https://trendycatch.us/stripe-order-sync` listening for
   `checkout.session.completed`, and copy its signing secret into
   `STRIPE_WEBHOOK_SECRET`.

## Setting up support@trendycatch.us

`support@trendycatch.us` is now the contact address shown on every policy
page, the site footer, the thank-you page, and the order record created in
Shopify (`ORDER_EMAIL`). Since trendycatch.us is already on Cloudflare, the
easiest way to make it a real, working inbox — forwarding to wherever you
actually want to read mail (e.g. `support@3doz.pet` or your Gmail) — is
Cloudflare's free Email Routing, no mail server required:

1. Cloudflare dashboard → the `trendycatch.us` zone → **Email** → **Email Routing**.
2. Enable Email Routing (it adds the necessary MX/SPF/DKIM DNS records for
   you automatically).
3. Under **Routing rules → Custom address**, add `support@trendycatch.us` →
   **Destination**: the real inbox you want it forwarded to (verify that
   destination address when prompted).
4. Add a second custom address the same way for **`robbie@trendycatch.us`**
   — a named-person inbox, forwarded to the same real inbox. Ad platforms
   (Meta Business Manager, TikTok for Business, Google Ads) and payment/
   domain verification flows (Stripe, Shopify, domain-ownership checks)
   sometimes send their confirmation link or code to a specific named
   contact rather than a generic `orders@`/`support@` alias, or ask you to
   nominate one during business verification — `robbie@trendycatch.us`
   covers that, and since it forwards to the same inbox as `orders@`, any
   verification email landing there just needs opening and clicking
   "verify"/"confirm" like any normal inbox mail.
5. Optionally also add a **Catch-all** rule forwarding any other
   `@trendycatch.us` address to the same inbox, so a stray typo'd address
   (or a verification email sent to some other alias you didn't anticipate)
   still reaches you.

This only makes the address receive mail — it doesn't change what emails
the Shopify order itself triggers (we deliberately keep `sendReceipt` /
`sendFulfillmentReceipt` off in `stripe-order-sync.ts` to avoid duplicate
customer emails, since Stripe's own receipt — if you turn it on in your
Stripe Dashboard's Checkout settings — and the admin dashboard already cover
order confirmation and visibility). If you'd rather customers get an actual
automated "order confirmed" email from Shopify itself, flip
`sendReceipt: true` in `stripe-order-sync.ts`'s `orderCreate` call and
Shopify will send it from your store's own configured sender address.

## Images

`products.json`'s `image` fields point at `/images/<id>.jpg`, which don't
exist yet — add the AI-polished product photos to a `web/images/` folder
with matching filenames before going live; until then the page shows a
simple 📦 placeholder for any image that fails to load.
