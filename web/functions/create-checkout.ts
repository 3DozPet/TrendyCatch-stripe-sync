// Cloudflare Pages Function: POST /create-checkout
// Builds a Stripe Checkout Session for one product in one currency, server-side,
// from the authoritative products.json (never trusts a price the browser sends).
// Collects full name, email, phone and shipping address on Stripe's own page,
// and records the chosen variant so it shows up on the synced Shopify order.

import { fireMetaCapiEvent, fireTikTokCapiEvent } from "./_lib/ad-tracking"
import { getCustomerSession } from "./_lib/customer-auth"
import { isWithinOwnWindow, verifyFlashCookie } from "./_lib/flash-timer"
import { hasSubscribedCookie } from "./_lib/subscribe-cookie"

interface Env {
  STRIPE_SECRET_KEY: string
  SITE_URL?: string
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  META_CAPI_ACCESS_TOKEN?: string
  META_PIXEL_ID?: string
  TIKTOK_ACCESS_TOKEN?: string
  TIKTOK_PIXEL_CODE?: string
}

// Welcome coupon (issued by /subscribe): 10% off, capped at 4.95 off, and
// only available once the order total (unit price + any bundle extras) is
// at least 49.95 — a cart under that minimum can't redeem the code at all.
// Unlike the old 5%-of-first-$30 formula, this discount is a flat 4.95 for
// any order at or above the minimum (10% of 49.95 is 4.995, i.e. the cap
// binds right at the minimum and stays flat above it) — "spend more, same
// 4.95 off", not "spend more, save more".
const WELCOME_PERCENT = 10
const WELCOME_MIN_SPEND = 49.95
const WELCOME_MAX_DISCOUNT = 4.95

// Flash-clearance discount: each shopper's own 3-hour (windowHours) window
// starts the moment they land on the product page -- see _lib/flash-timer.ts
// for the signed per-visitor cookie this reads and isWithinOwnWindow() for
// the "still running" check used below.

type CountryCode = "AU" | "NZ" | "US" | "CA" | "EU"

const CURRENCY_BY_COUNTRY: Record<CountryCode, string> = {
  AU: "aud",
  NZ: "nzd",
  US: "usd",
  CA: "cad",
  EU: "eur",
}

const SHIP_TO_COUNTRIES: CountryCode[] = ["AU", "NZ", "US", "CA", "EU"]

// Stripe's shipping_address_collection needs real ISO-3166 country codes —
// it has no single "EU" code — so our one pseudo-market "EU" expands to this
// list of real member-state codes when building the Checkout Session. Same
// list as functions/geo.ts's EU_COUNTRIES (kept separate: that file maps a
// detected visitor into "EU", this one maps "EU" back out to real countries
// for Stripe).
const EU_MEMBER_COUNTRIES = [
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
  "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK",
  "SI", "ES", "SE",
]

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context

  // Secrets pasted into the Cloudflare dashboard sometimes pick up a trailing
  // newline or space from the copy — that's an invisible difference that
  // otherwise throws an uncaught "invalid header value" error and crashes the
  // whole function (a raw Cloudflare 502, not our own JSON error below).
  const stripeSecretKey = (env.STRIPE_SECRET_KEY || "").trim()
  if (!stripeSecretKey) {
    return json({ error: "Server misconfigured: missing STRIPE_SECRET_KEY" }, 500)
  }

  let body: {
    productId?: string
    variantSku?: string
    // "Buy more, save more" quantity (see bundleQtyExtra in products.json).
    // Only honoured for products that actually configure bundle pricing —
    // for every other product this is ignored and quantity stays 1, so an
    // arbitrary value from the browser can't be used to under-charge.
    bundleQty?: number
    country?: string
    source?: string
    landingUrl?: string
    couponCode?: string
    // Generated client-side (the same id the browser passes as fbq's
    // eventID on its own InitiateCheckout pixel call) so the client pixel
    // and this server-side Conversions API call dedupe as one Meta event
    // instead of being counted twice.
    metaEventId?: string
    // Meta's Click ID / Browser ID, read from the _fbc/_fbp cookies in the
    // browser (see getMetaClickIds() in index.html/product.html). Forwarded
    // to the InitiateCheckout Conversions API call below and also stashed in
    // this Checkout Session's metadata so the Stripe webhook can attach the
    // same values to the later Purchase event.
    metaFbc?: string
    metaFbp?: string
    // Same dedup pattern as metaEventId above, but for AddToCart — a separate
    // id because it's a different event than InitiateCheckout, generated
    // client-side at the same moment fireAddToCart() fires the browser pixel
    // call, and passed to both TikTok's and Meta's track() calls as their
    // own event_id/eventID so each platform dedupes against this server call
    // instead of double-counting the tap.
    addToCartEventId?: string
    // Same dedup pattern again, for AddPaymentInfo — generated client-side
    // alongside metaEventId/addToCartEventId (before this request fires, not
    // after) so the server-side call below and the browser's own
    // fireAddPaymentInfo() pixel call (which only runs once this response
    // comes back with a Stripe redirect URL) can share one id and dedupe as
    // a single Meta/TikTok event instead of two.
    addPaymentInfoEventId?: string
    externalId?: string
    // Captured client-side right before this call, either silently from a
    // signed-in customer's own session (see the lookup below) or from the
    // small "keep my cart" prompt shown to a guest just before the Stripe
    // redirect. Used only so an abandoned-checkout reminder has an email to
    // send to at all -- Stripe itself never hands back customer_details for
    // a session that never completed, even on a single-session fetch (see
    // abandoned_checkout_contacts in migrations/0016). Never trusted for
    // anything that matters to the order itself, just this one lookup.
    contactEmail?: string
  }
  try {
    body = await request.json()
  } catch {
    return json({ error: "Invalid JSON body" }, 400)
  }

  const productId = body.productId
  const country = (body.country || "").toUpperCase() as CountryCode
  if (!productId || !SHIP_TO_COUNTRIES.includes(country)) {
    return json({ error: "Missing or invalid productId/country" }, 400)
  }

  // Attribution: which ad platform this visitor arrived from, worked out in
  // the browser from the landing page's own URL (UTM params + the
  // platform-specific click-id params each ad network appends) and passed
  // through here so it survives all the way to the Shopify order + admin feed.
  const source = (body.source || "direct").slice(0, 100)
  const landingUrl = (body.landingUrl || "").slice(0, 500)

  const origin = new URL(request.url).origin
  const siteUrl = (env.SITE_URL || origin).replace(/\/$/, "")

  // Load the authoritative product + price list from this same deployment's
  // static assets, so the price charged always matches what's on products.json
  // — a client could otherwise tamper with the amount in the request body.
  const productsRes = await fetch(`${origin}/products.json`)
  if (!productsRes.ok) {
    return json({ error: "Could not load product catalog" }, 500)
  }
  const products: Array<{
    id: string
    title: string
    variant: string
    variants?: Array<{ label: string; sku: string; prices?: Record<CountryCode, number> }>
    image?: string
    images?: string[]
    prices: Record<CountryCode, number>
    shipsTo?: CountryCode[]
    // "Buy more, save more" pricing: each extra unit beyond the first costs
    // a flat top-up instead of the full per-unit price again. Keyed by the
    // size "band" encoded in the variant sku (the "3" in "300LED-3x3-MC"),
    // since a bigger item can cost more to add than a smaller one.
    bundleQtyExtra?: Record<string, Record<CountryCode, number>>
    bundleMaxQty?: number
    bundleMinQty?: number
    // Flash-clearance discount: a flat $ amount, per country, honoured only
    // while THIS shopper's own per-visitor window (see _lib/flash-timer.ts)
    // is still running -- never from anything the browser sends, and never
    // changing the displayed product-page price, only the amount actually
    // charged at checkout.
    flashDiscount?: {
      amounts?: Partial<Record<CountryCode, number>>
      windowHours?: number
    }
  }> = await productsRes.json()

  const product = products.find((p) => p.id === productId)
  if (!product) {
    return json({ error: "Unknown product" }, 404)
  }

  // Default stock-clearance discount: applies to every product unless it
  // explicitly sets its own flashDiscount, or opts out with
  // `flashDiscount: false` / `null` in its catalog entry. Must mirror
  // web/product.html's client-side DEFAULT_FLASH_DISCOUNT and
  // product.html.ts's own copy (cookie issuance) so the banner shown and
  // the discount actually charged always agree. Flat $5 everywhere is also
  // the hard cap this store uses -- never two discounts at once (see the
  // "Skipped whenever a welcome/admin coupon already created a discount"
  // check below), so a shopper is never able to stack this with any other
  // code for more than $5 off.
  if (!Object.prototype.hasOwnProperty.call(product, "flashDiscount")) {
    product.flashDiscount = { windowHours: 3, amounts: { AU: 5, NZ: 5, US: 5, CA: 5, EU: 5 } }
  }

  // Some products can't be delivered everywhere (e.g. not to NZ). Such a
  // product lists the countries it ships to; checkout is refused elsewhere,
  // and Stripe only accepts a shipping address in one of those countries.
  const shipTo = product.shipsTo && product.shipsTo.length ? product.shipsTo : SHIP_TO_COUNTRIES
  if (!shipTo.includes(country)) {
    return json({ error: "This product isn't available for delivery to your country" }, 400)
  }

  // Trade Account pricing: resolved once, up front, directly from D1 — never
  // from anything the browser sends. A signed-in customer whose account is
  // trade_status = 'approved' gets trade_discount_percent off every line
  // item below; a guest, a pending applicant, or a rejected application all
  // fall through to the normal retail price with no special-casing needed.
  // This is also where the signed-in customer's stripe_customer_id for
  // Checkout prefill comes from, so there's only one customer lookup for
  // the whole function instead of two.
  let signedInEmail: string | null = null
  let stripeCustomerIdForPrefill: string | null = null
  let tradeDiscountPercent = 0
  if (env.ORDERS_KV && env.ORDERS_DB) {
    try {
      const email = await getCustomerSession(request, env.ORDERS_KV)
      if (email) {
        signedInEmail = email
        const row = await env.ORDERS_DB.prepare(
          "SELECT stripe_customer_id, trade_status, trade_discount_percent FROM customers WHERE email = ?",
        )
          .bind(email)
          .first<{ stripe_customer_id: string | null; trade_status: string | null; trade_discount_percent: number | null }>()
        if (row?.stripe_customer_id) stripeCustomerIdForPrefill = row.stripe_customer_id
        if (row?.trade_status === "approved" && typeof row.trade_discount_percent === "number" && row.trade_discount_percent > 0 && row.trade_discount_percent <= 90) {
          tradeDiscountPercent = row.trade_discount_percent
        }
      }
    } catch (err) {
      console.error("Customer/trade-account lookup failed (checkout still proceeds at retail price):", err instanceof Error ? err.message : err)
    }
  }
  const applyTradeDiscount = (amount: number) =>
    tradeDiscountPercent > 0 ? Math.round(amount * (1 - tradeDiscountPercent / 100) * 100) / 100 : amount

  // If this product has real selectable options, the chosen one must be one
  // of the catalog's own skus — never trust an arbitrary string from the
  // browser. Falls back to the product's single descriptive variant text
  // when it has no selectable options (or none/an invalid one was sent).
  const availableVariants = product.variants ?? []
  const matchedVariant = availableVariants.find((v) => v.sku === body.variantSku)
  const variantLabel = matchedVariant ? matchedVariant.label : product.variant

  // Ad-platform content_id (Meta/TikTok): plain product.id made every
  // variant of a product report as the same content_id, so a sale of the
  // White option and the F30 option were indistinguishable in Events
  // Manager/catalog matching — no per-variant optimization or dynamic-ads
  // matching was possible. Only applied when the product actually has
  // selectable variants (matchedVariant set) with a real sku; a product
  // with just one descriptive variant string keeps its plain product.id,
  // same as before. Read by buildOrderContents() in ad-tracking.ts via the
  // line item's price_data.product_data.metadata.product_id below — NOT the
  // top-level metadata[product_id] further down, which stripe-sync-core.ts
  // uses to look up the product for order creation/fulfillment and must
  // stay the plain product.id.
  const adContentId = matchedVariant?.sku
    ? `${product.id}-${matchedVariant.sku.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`
    : product.id

  // A variant like a bigger pack or bag size can cost more than the base
  // product price. The charged amount always comes from this catalog file,
  // computed from the matched variant — never from a price the browser
  // sends — so it can't be tampered with and stays correct if the variant
  // carries its own price for this country; otherwise it falls back to the
  // product's flat price, same as before per-variant pricing existed.
  const retailUnitPrice = matchedVariant?.prices?.[country] ?? product.prices[country]
  if (typeof retailUnitPrice !== "number") {
    return json({ error: "No price configured for this country" }, 400)
  }
  const unitPrice = applyTradeDiscount(retailUnitPrice)

  // Bundle quantity: only honoured when (a) the product actually configures
  // bundleQtyExtra and (b) the matched variant's sku carries a recognised
  // size band with a configured top-up for this country — otherwise the
  // requested quantity is silently clamped back to 1, so a crafted request
  // against a product/variant with no bundle pricing can never buy more
  // than one unit for the price of one. A sku with no WxH pattern (e.g. a
  // plain size sku like "500ML") falls back to using the sku itself as the
  // band, matching the same fallback in product.html's bundleBandForSku.
  const bundleBand = matchedVariant ? (/-(\d+)x\d+/i.exec(matchedVariant.sku)?.[1] ?? matchedVariant.sku) : undefined
  const retailExtraPerUnit = bundleBand ? product.bundleQtyExtra?.[bundleBand]?.[country] : undefined
  const extraPerUnit = typeof retailExtraPerUnit === "number" ? applyTradeDiscount(retailExtraPerUnit) : undefined
  const maxBundleQty = product.bundleMaxQty && product.bundleMaxQty > 0 ? Math.floor(product.bundleMaxQty) : 1
  const minBundleQty = product.bundleMinQty && product.bundleMinQty > 0 ? Math.floor(product.bundleMinQty) : 1
  const requestedQty = typeof body.bundleQty === "number" && Number.isFinite(body.bundleQty) ? Math.floor(body.bundleQty) : 1
  const bundleQty = typeof extraPerUnit === "number" ? Math.min(Math.max(requestedQty, minBundleQty), maxBundleQty) : 1
  // unitPrice already covers minBundleQty pieces (e.g. a 2-piece MOQ), so the
  // per-extra-unit top-up only applies beyond that floor, not beyond 1 —
  // bundleQty === minBundleQty should charge exactly unitPrice. Mirrors the
  // same (qty - minQty) change in product.html's getBundleTotal/price display.
  const extraUnits = bundleQty - minBundleQty
  const chargeAmount = unitPrice + (typeof extraPerUnit === "number" ? extraPerUnit * extraUnits : 0)

  const currency = CURRENCY_BY_COUNTRY[country]

  // Email: signedInEmail/stripeCustomerIdForPrefill were already resolved
  // above alongside the trade-account lookup, shared by the Meta/TikTok
  // Conversions API calls below and the Stripe Customer prefill further
  // down. Otherwise fall back to whatever the guest "keep my cart" prompt
  // sent, if it looks like an email at all (never trusted beyond this one
  // informational lookup).
  const guestEmail = typeof body.contactEmail === "string" ? body.contactEmail.trim() : ""
  const knownEmail = signedInEmail || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail) ? guestEmail : null)

  // Server-side Meta InitiateCheckout, fired the moment a Checkout Session is
  // about to be created — this is the one funnel step the browser can't be
  // fully trusted to report alone (an ad blocker or Safari's ITP can drop the
  // client-side pixel call entirely). Deliberately not awaited inline:
  // context.waitUntil lets it finish after the response is sent, so a slow
  // or failing Meta API call never adds latency to checkout, and
  // fireMetaCapiEvent already swallows its own errors.
  const metaEventId = typeof body.metaEventId === "string" && body.metaEventId.trim() ? body.metaEventId.trim().slice(0, 100) : undefined
  // Stripe metadata values are capped at 500 chars each; fbc/fbp are always
  // well under that (~60-90 chars), so this is just a defensive clamp.
  const metaFbc = typeof body.metaFbc === "string" && body.metaFbc.trim() ? body.metaFbc.trim().slice(0, 500) : undefined
  const metaFbp = typeof body.metaFbp === "string" && body.metaFbp.trim() ? body.metaFbp.trim().slice(0, 500) : undefined
  const clientIp = request.headers.get("x-forwarded-for") ?? undefined
  const clientUserAgent = request.headers.get("user-agent") ?? undefined
  // Hoisted above the InitiateCheckout block below (it used to be declared
  // further down, next to addToCartEventId) so both the InitiateCheckout and
  // AddToCart Meta calls can send it — previously only TikTok got it, which
  // is exactly what Meta's event-match-quality panel flags as missing.
  const externalId = typeof body.externalId === "string" && body.externalId.trim() ? body.externalId.trim().slice(0, 200) : undefined
  const orderContents = [
    {
      // adContentId (variant-aware when the product has a matched sku) so
      // InitiateCheckout/AddToCart report the same content_id as the
      // Purchase event for this same session — see adContentId's own
      // comment above for why plain product.id broke variant-level
      // matching.
      content_id: adContentId,
      content_type: "product",
      content_name: product.title,
      quantity: bundleQty,
      price: unitPrice,
    },
  ]

  if (env.META_CAPI_ACCESS_TOKEN && env.META_PIXEL_ID && metaEventId) {
    context.waitUntil(
      fireMetaCapiEvent({
        pixelId: env.META_PIXEL_ID,
        accessToken: env.META_CAPI_ACCESS_TOKEN,
        eventName: "InitiateCheckout",
        eventId: metaEventId,
        url: landingUrl || siteUrl,
        ip: clientIp,
        userAgent: clientUserAgent,
        fbc: metaFbc,
        fbp: metaFbp,
        externalId,
        email: knownEmail || undefined,
        value: chargeAmount,
        currency,
        contents: orderContents,
      }),
    )
  }

  // AddToCart, server-side, same reasoning as InitiateCheckout above: this is
  // the tap right before checkout, and it's the one point in the funnel
  // between ViewContent and Purchase where the browser pixel is most likely
  // to be the only record — covering it here means an ad blocker or Safari
  // ITP dropping the client-side ttq/fbq call no longer loses the event
  // outright, for either platform (TikTok had no server-side event here at
  // all before this).
  const addToCartEventId = typeof body.addToCartEventId === "string" && body.addToCartEventId.trim() ? body.addToCartEventId.trim().slice(0, 100) : undefined
  if (addToCartEventId) {
    if (env.META_CAPI_ACCESS_TOKEN && env.META_PIXEL_ID) {
      context.waitUntil(
        fireMetaCapiEvent({
          pixelId: env.META_PIXEL_ID,
          accessToken: env.META_CAPI_ACCESS_TOKEN,
          eventName: "AddToCart",
          eventId: addToCartEventId,
          url: landingUrl || siteUrl,
          ip: clientIp,
          userAgent: clientUserAgent,
          fbc: metaFbc,
          fbp: metaFbp,
          externalId,
          email: knownEmail || undefined,
          value: chargeAmount,
          currency,
          contents: orderContents,
        }),
      )
    }
    if (env.TIKTOK_ACCESS_TOKEN && env.TIKTOK_PIXEL_CODE) {
      context.waitUntil(
        fireTikTokCapiEvent({
          pixelCode: env.TIKTOK_PIXEL_CODE,
          accessToken: env.TIKTOK_ACCESS_TOKEN,
          eventName: "AddToCart",
          eventId: addToCartEventId,
          externalId,
          email: knownEmail || undefined,
          url: landingUrl || siteUrl,
          ip: clientIp,
          userAgent: clientUserAgent,
          value: chargeAmount,
          currency,
          contents: orderContents,
        }),
      )
    }
  }

  // AddPaymentInfo, server-side: this fires at the exact same moment as the
  // AddToCart/InitiateCheckout calls above (the Checkout Session is about to
  // be created, i.e. the shopper is a step away from Stripe's own payment
  // page), reusing the same already-resolved email/externalId/fbc/fbp/ip/UA
  // rather than a second lookup. The only CAPI-less event left in the funnel
  // before this was Purchase itself — it had no server-side fallback at all,
  // only the client-side fbq/ttq calls in fireAddPaymentInfo().
  const addPaymentInfoEventId = typeof body.addPaymentInfoEventId === "string" && body.addPaymentInfoEventId.trim() ? body.addPaymentInfoEventId.trim().slice(0, 100) : undefined
  if (addPaymentInfoEventId) {
    if (env.META_CAPI_ACCESS_TOKEN && env.META_PIXEL_ID) {
      context.waitUntil(
        fireMetaCapiEvent({
          pixelId: env.META_PIXEL_ID,
          accessToken: env.META_CAPI_ACCESS_TOKEN,
          eventName: "AddPaymentInfo",
          eventId: addPaymentInfoEventId,
          url: landingUrl || siteUrl,
          ip: clientIp,
          userAgent: clientUserAgent,
          fbc: metaFbc,
          fbp: metaFbp,
          externalId,
          email: knownEmail || undefined,
          value: chargeAmount,
          currency,
          contents: orderContents,
        }),
      )
    }
    if (env.TIKTOK_ACCESS_TOKEN && env.TIKTOK_PIXEL_CODE) {
      context.waitUntil(
        fireTikTokCapiEvent({
          pixelCode: env.TIKTOK_PIXEL_CODE,
          accessToken: env.TIKTOK_ACCESS_TOKEN,
          eventName: "AddPaymentInfo",
          eventId: addPaymentInfoEventId,
          externalId,
          email: knownEmail || undefined,
          url: landingUrl || siteUrl,
          ip: clientIp,
          userAgent: clientUserAgent,
          value: chargeAmount,
          currency,
          contents: orderContents,
        }),
      )
    }
  }

  // Welcome coupon. A code is single-use: "unused" can be redeemed; "pending"
  // means an earlier checkout was started with it, so that session is looked
  // up — if it was paid the code is spent, otherwise the old session is
  // expired (so it can't also be paid) and the code is free to use again.
  const couponCode = (body.couponCode || "").trim().toUpperCase().slice(0, 40)
  const couponKey = couponCode ? `coupon:${couponCode}` : ""
  let couponRecord: any = null
  let stripeCouponId = ""
  let isFlashDiscountApplied = false
  const stripeHeaders = {
    Authorization: `Bearer ${stripeSecretKey}`,
    "Content-Type": "application/x-www-form-urlencoded",
  }
  if (couponCode) {
    const invalid = () => json({ error: "That code isn't valid or has already been used. Remove it to check out without a discount." }, 400)
    const expired = () => json({ error: "That code has expired. Remove it to check out without a discount." }, 400)
    const belowMinimum = () =>
      json({ error: `That code needs an order of at least $${WELCOME_MIN_SPEND.toFixed(2)}. Remove it to check out without a discount, or increase your quantity to qualify.` }, 400)
    if (!env.ORDERS_KV || !/^(TC-[A-Z0-9]{8}|[A-Z0-9]{6})$/.test(couponCode)) return invalid()
    const raw = await env.ORDERS_KV.get(couponKey)
    if (!raw) return invalid()
    couponRecord = JSON.parse(raw)
    if (couponRecord.status === "used") return invalid()
    // Only the welcome-code shape (issued by /subscribe) carries expiresAt —
    // admin-created coupons (admin-create-coupon.ts) don't set it, so this
    // is a no-op for those and never breaks a code that predates this field.
    if (couponRecord.expiresAt && Date.now() > Date.parse(couponRecord.expiresAt)) return expired()
    try {
      if (couponRecord.status === "pending" && couponRecord.sessionId) {
        const prev: any = await fetch(`https://api.stripe.com/v1/checkout/sessions/${couponRecord.sessionId}`, { headers: stripeHeaders }).then((r) => r.json())
        if (prev?.payment_status === "paid" || prev?.status === "complete") {
          await env.ORDERS_KV.put(couponKey, JSON.stringify({ ...couponRecord, status: "used", usedAt: new Date().toISOString() }))
          return invalid()
        }
        if (prev?.status === "open") {
          await fetch(`https://api.stripe.com/v1/checkout/sessions/${couponRecord.sessionId}/expire`, { method: "POST", headers: stripeHeaders })
        }
      }
      // A record with no discountType is a pre-existing welcome coupon
      // (issued by /subscribe). Gated on chargeAmount (the actual order
      // total: unit price plus any bundle-quantity extras) being at least
      // WELCOME_MIN_SPEND — a cart under that can't redeem this code at all,
      // checked before any discount math runs. A record with discountType is
      // one issued by /admin-create-coupon: 'amount' is a flat dollar amount
      // off (never more than the item's own price); 'percent' is a percent
      // off with maxDiscount as a cap on the resulting DISCOUNT dollar amount
      // itself (e.g. "20% off, up to $5"), not on qualifying spend — those
      // are different caps, so this is deliberately not reusing the legacy
      // branch's formula shape.
      let discountMinor: number
      if (!couponRecord.discountType) {
        if (chargeAmount < WELCOME_MIN_SPEND) return belowMinimum()
        const rawDiscount = chargeAmount * (WELCOME_PERCENT / 100)
        discountMinor = Math.round(Math.min(rawDiscount, WELCOME_MAX_DISCOUNT) * 100)
      } else if (couponRecord.discountType === "amount") {
        discountMinor = Math.round(Number(couponRecord.value) * 100)
      } else {
        const rawDiscount = unitPrice * (Number(couponRecord.value) / 100)
        const cappedDiscount = couponRecord.maxDiscount != null ? Math.min(rawDiscount, Number(couponRecord.maxDiscount)) : rawDiscount
        discountMinor = Math.round(cappedDiscount * 100)
      }
      // Never negative, never more than the item itself is worth in cents,
      // and never NaN (a malformed stored record falls back to no discount
      // rather than crashing the Stripe call with an invalid amount_off).
      if (!Number.isFinite(discountMinor)) discountMinor = 0
      discountMinor = Math.max(0, Math.min(discountMinor, Math.round(unitPrice * 100)))
      const couponParams = new URLSearchParams()
      couponParams.set("amount_off", String(discountMinor))
      couponParams.set("currency", currency)
      couponParams.set("duration", "once")
      couponParams.set("max_redemptions", "1")
      couponParams.set("name", couponRecord.discountType ? "Discount code" : "Welcome code")
      couponParams.set("metadata[welcome_code]", couponCode)
      const couponRes = await fetch("https://api.stripe.com/v1/coupons", { method: "POST", headers: stripeHeaders, body: couponParams.toString() })
      const created: any = await couponRes.json()
      if (!couponRes.ok || !created?.id) throw new Error(created?.error?.message || "coupon create failed")
      stripeCouponId = created.id
    } catch (err) {
      console.error("Welcome code could not be applied:", err instanceof Error ? err.message : err)
      return json({ error: "We couldn't apply that code just now. Please try again, or remove it to check out." }, 502)
    }
  }

  // Flash-clearance discount: an extra flat $ amount off, per country, only
  // while THIS shopper's own per-visitor window is still running -- their
  // window started the moment they landed on the product page (see
  // _lib/flash-timer.ts), not some fixed clock the whole site shares. Read
  // from the same signed cookie product.html.ts issued on that visit, so it
  // can never be forced active by a crafted request (a missing, expired or
  // tampered cookie just means no discount, same as never having visited).
  // It only ever shows up as a discount line at checkout, never as a changed
  // price on the product page itself (the page's own banner is purely
  // informational and reads the same cookie just to announce when it's
  // live). Skipped whenever a welcome/admin coupon already created a
  // discount above -- Stripe Checkout Sessions only accept one discount per
  // session.
  //
  // Also gated on having subscribed: no email on file (no verified
  // tc_subscribed cookie from /subscribe -- see _lib/subscribe-cookie.ts),
  // no flash discount, however long the time window has been running. This
  // is what product.html's inline "subscribe to unlock" banner prompt and
  // the "Subscribe & save more" popup both exist to drive -- the discount
  // this shopper sees advertised only ever actually gets applied here once
  // they've subscribed.
  if (!stripeCouponId && product.flashDiscount?.amounts && typeof product.flashDiscount.windowHours === "number" && env.ORDERS_KV) {
    const flashAmount = product.flashDiscount.amounts[country]
    const flashCookie = await verifyFlashCookie(request, env.ORDERS_KV, product.id)
    const windowActive = isWithinOwnWindow(flashCookie, product.flashDiscount.windowHours)
    const hasSubscribed = await hasSubscribedCookie(request, env.ORDERS_KV)
    if (windowActive && hasSubscribed && typeof flashAmount === "number" && flashAmount > 0) {
      try {
        const discountMinor = Math.max(0, Math.min(Math.round(flashAmount * 100), Math.round(unitPrice * 100)))
        if (discountMinor > 0) {
          const flashCouponParams = new URLSearchParams()
          flashCouponParams.set("amount_off", String(discountMinor))
          flashCouponParams.set("currency", currency)
          flashCouponParams.set("duration", "once")
          flashCouponParams.set("max_redemptions", "1")
          flashCouponParams.set("name", "Flash clearance sale")
          const flashCouponRes = await fetch("https://api.stripe.com/v1/coupons", { method: "POST", headers: stripeHeaders, body: flashCouponParams.toString() })
          const flashCreated: any = await flashCouponRes.json()
          if (flashCouponRes.ok && flashCreated?.id) {
            stripeCouponId = flashCreated.id
            isFlashDiscountApplied = true
          } else {
            console.error("Flash discount coupon create failed (checkout still proceeds at full price):", JSON.stringify(flashCreated))
          }
        }
      } catch (err) {
        console.error("Flash discount coupon could not be created (checkout still proceeds at full price):", err instanceof Error ? err.message : err)
      }
    }
  }

  const params = new URLSearchParams()
  params.set("mode", "payment")
  params.set("success_url", `${siteUrl}/thank-you.html?session_id={CHECKOUT_SESSION_ID}`)
  params.set("cancel_url", `${siteUrl}/?cancelled=1`)
  params.set("phone_number_collection[enabled]", "true")
  params.set("billing_address_collection", "required")
  // Expand our one "EU" pseudo-market into every real EU country Stripe
  // needs listed individually; every other entry (AU/NZ/US/CA) is already a
  // real ISO code and passes through unchanged.
  const allowedShippingCountries = shipTo.flatMap((c) => (c === "EU" ? EU_MEMBER_COUNTRIES : [c]))
  allowedShippingCountries.forEach((c, i) => params.append(`shipping_address_collection[allowed_countries][${i}]`, c))
  // Stripe Tax: automatically works out and collects the right VAT for
  // wherever in the EU the buyer actually is, from the shipping address above
  // — no per-country VAT number or manual rate table needed on our side.
  // This only works once Stripe Tax is turned on and an origin address is
  // set in the Stripe Dashboard (Settings → Tax); if the account isn't
  // configured for it yet, Stripe rejects the whole session, so this is
  // tried first and silently dropped on that specific failure — checkout
  // still completes for every market, with VAT just not yet itemised until
  // Stripe Tax is switched on.
  if (country === "EU") params.set("automatic_tax[enabled]", "true")

  // If the shopper is signed in and has a saved stripe_customer_id, hand
  // Stripe that Customer object so its own hosted Checkout page shows up
  // pre-filled with name/phone/shipping instead of a blank form. Never
  // blocks checkout: a lookup failure (see signedInEmail/knownEmail above,
  // resolved up front now so the Meta/TikTok calls can use it too) just
  // falls back to Stripe's normal blank-form collection.
  if (stripeCustomerIdForPrefill) params.set("customer", stripeCustomerIdForPrefill)
  // When the product has a bundle MOQ above 1, this first line item's unit
  // price already covers that many pieces (e.g. a 2-piece minimum), so the
  // description calls that out instead of looking like a single-piece price.
  const baseLineDescription = (minBundleQty > 1 && typeof extraPerUnit === "number"
    ? `${variantLabel} — pack of ${minBundleQty}`
    : variantLabel) + (tradeDiscountPercent > 0 ? ` (Trade price, ${tradeDiscountPercent}% off)` : "")
  params.set("line_items[0][quantity]", "1")
  params.set("line_items[0][price_data][currency]", currency)
  params.set("line_items[0][price_data][unit_amount]", String(Math.round(unitPrice * 100)))
  params.set("line_items[0][price_data][product_data][name]", product.title)
  params.set("line_items[0][price_data][product_data][description]", baseLineDescription)
  params.set("line_items[0][price_data][product_data][metadata][product_id]", adContentId)
  params.set("line_items[0][price_data][product_data][metadata][variant]", variantLabel)
  // Bundle "buy more, save more": the first unit is always the full variant
  // price (line 0 above); every extra unit beyond it is a separate line item
  // at the lower per-extra-unit price, so Stripe's own total is exactly
  // unitPrice + extraPerUnit*extraUnits — never the full price multiplied by
  // quantity — and the order still shows the true total units purchased.
  if (extraUnits > 0 && typeof extraPerUnit === "number") {
    params.set("line_items[1][quantity]", String(extraUnits))
    params.set("line_items[1][price_data][currency]", currency)
    params.set("line_items[1][price_data][unit_amount]", String(Math.round(extraPerUnit * 100)))
    params.set("line_items[1][price_data][product_data][name]", `${product.title} — extra unit`)
    params.set("line_items[1][price_data][product_data][description]", `${variantLabel} (bundle add-on)`)
    params.set("line_items[1][price_data][product_data][metadata][product_id]", adContentId)
    params.set("line_items[1][price_data][product_data][metadata][variant]", variantLabel)
  }
  params.set("metadata[product_id]", product.id)
  params.set("metadata[variant]", variantLabel)
  params.set("metadata[bundle_qty]", String(bundleQty))
  params.set("metadata[country]", country)
  if (tradeDiscountPercent > 0) {
    params.set("metadata[trade_account]", "1")
    params.set("metadata[trade_discount_percent]", String(tradeDiscountPercent))
    params.set("metadata[retail_unit_price]", String(retailUnitPrice))
  }
  params.set("metadata[source]", source)
  if (landingUrl) params.set("metadata[landing_url]", landingUrl)
  if (metaFbc) params.set("metadata[meta_fbc]", metaFbc)
  if (metaFbp) params.set("metadata[meta_fbp]", metaFbp)
  if (stripeCouponId) {
    params.set("discounts[0][coupon]", stripeCouponId)
    if (couponCode) params.set("metadata[welcome_code]", couponCode)
    if (isFlashDiscountApplied) params.set("metadata[flash_discount]", "1")
  }

  // Checkout page colours, matching the storefront's pastel theme (violet
  // button on a pale lilac page, pill-shaped controls). Sent per session so
  // only trendycatch.us checkouts change — other pages that share this Stripe
  // account keep the account's own branding. branding_settings needs Stripe
  // API version 2025-09-30 or later; if the account's version rejects it, the
  // session is created again without it so checkout never breaks over colours.
  const brandedParams = new URLSearchParams(params)
  brandedParams.set("branding_settings[background_color]", "#f7f3ff")
  brandedParams.set("branding_settings[button_color]", "#5a3ec8")
  brandedParams.set("branding_settings[border_style]", "pill")
  brandedParams.set("branding_settings[font_family]", "inter")

  const createSession = (p: URLSearchParams) =>
    fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: stripeHeaders,
      body: p.toString(),
    })

  // Wrapped in try/catch so a bad key, network hiccup, or malformed header
  // never crashes the function with a raw Cloudflare 502 — the client always
  // gets back a readable JSON error instead.
  let stripeRes: Response
  let session: any
  try {
    stripeRes = await createSession(brandedParams)
    session = await stripeRes.json().catch(() => null)
    const brandingRejected =
      !stripeRes.ok && JSON.stringify(session?.error ?? "").includes("branding_settings")
    if (brandingRejected) {
      console.warn("Stripe rejected branding_settings; retrying without it:", session?.error?.message)
      stripeRes = await createSession(params)
      session = await stripeRes.json().catch(() => null)
    }
    // Stripe Tax not yet turned on for this account (no origin address
    // configured in the Dashboard) — same request minus automatic_tax, so an
    // EU checkout still completes rather than hard-failing on this alone.
    const taxRejected =
      !stripeRes.ok && JSON.stringify(session?.error ?? "").toLowerCase().includes("automatic_tax")
    if (taxRejected) {
      console.warn("Stripe rejected automatic_tax (Stripe Tax likely not enabled yet); retrying without it:", session?.error?.message)
      const noTaxParams = new URLSearchParams(brandedParams)
      noTaxParams.delete("automatic_tax[enabled]")
      stripeRes = await createSession(noTaxParams)
      session = await stripeRes.json().catch(() => null)
    }
  } catch (err) {
    console.error("Stripe request failed:", err instanceof Error ? err.message : err)
    return json({ error: "Could not reach Stripe" }, 502)
  }

  if (!session) {
    return json({ error: "Stripe returned an unreadable response" }, 502)
  }

  if (!stripeRes.ok) {
    console.error("Stripe session create failed:", JSON.stringify(session))
    return json({ error: session?.error?.message ?? "Stripe error" }, 502)
  }

  // Remember which checkout the code is tied to, so it can't be used twice.
  // Only for the manual welcome/admin coupon path (couponRecord) — the flash
  // discount has no single-use code to track; a shopper who orders at any
  // point while the clock hasn't hit zero gets it, with no per-code limit.
  if (couponCode && stripeCouponId && env.ORDERS_KV) {
    await env.ORDERS_KV.put(couponKey, JSON.stringify({ ...couponRecord, status: "pending", sessionId: session.id, pendingAt: new Date().toISOString() }))
  }

  // Best-effort only: a failure here must never block the redirect to
  // Stripe. See migrations/0016_abandoned_checkout_contacts.sql for why
  // this is the only reliable way the abandoned-checkouts admin view and
  // its reminder email ever get an email to show/send to.
  if (knownEmail && env.ORDERS_DB) {
    try {
      await env.ORDERS_DB.prepare(
        "INSERT OR REPLACE INTO abandoned_checkout_contacts (session_id, email, created_at) VALUES (?, ?, ?)",
      ).bind(session.id, knownEmail, new Date().toISOString()).run()
    } catch (err) {
      console.error("Could not record abandoned-checkout contact email (checkout still proceeds):", err instanceof Error ? err.message : err)
    }
  }

  return json({ url: session.url })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  })
}
