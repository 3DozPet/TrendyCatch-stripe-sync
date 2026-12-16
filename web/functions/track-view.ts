// Cloudflare Pages Function: POST /track-view
// Server-side ViewContent, fired from product.html right alongside the
// existing client-side fireViewContent() browser pixel call. Same reasoning
// as the AddToCart addition in create-checkout.ts: ViewContent previously
// only existed as a client-side ttq/fbq call, so an ad blocker or Safari ITP
// dropping that script loses the event outright, for both platforms — this
// gives it the same server-side fallback Purchase and InitiateCheckout
// already have, deduped against the browser pixel via a shared event id the
// client generates and sends to both places.
//
// Never trusts a price the browser sends — same authoritative products.json
// lookup create-checkout.ts uses, so a tampered client can't inflate or
// understate the value reported to either ad platform.

import { fireMetaCapiEvent, fireTikTokCapiEvent } from "./_lib/ad-tracking"

interface Env {
  SITE_URL?: string
  META_CAPI_ACCESS_TOKEN?: string
  META_PIXEL_ID?: string
  TIKTOK_ACCESS_TOKEN?: string
  TIKTOK_PIXEL_CODE?: string
}

type CountryCode = "AU" | "NZ" | "US" | "CA" | "EU"
const CURRENCY_BY_COUNTRY: Record<CountryCode, string> = { AU: "aud", NZ: "nzd", US: "usd", CA: "cad", EU: "eur" }

export const onRequestPost: PagesFunction<Env> = async (context) => {
  const { request, env } = context

  if (!env.META_PIXEL_ID && !env.TIKTOK_PIXEL_CODE) {
    // Neither platform configured — nothing to do, and no reason to pay for
    // the products.json fetch below.
    return json({ ok: true, skipped: true })
  }

  let body: {
    productId?: string
    variantSku?: string
    country?: string
    landingUrl?: string
    eventId?: string
    metaFbc?: string
    metaFbp?: string
    externalId?: string
  }
  try {
    body = await request.json()
  } catch {
    return json({ error: "Invalid JSON body" }, 400)
  }

  const productId = body.productId
  const country = (body.country || "AU").toUpperCase() as CountryCode
  const eventId = typeof body.eventId === "string" && body.eventId.trim() ? body.eventId.trim().slice(0, 100) : undefined
  if (!productId || !eventId || !(country in CURRENCY_BY_COUNTRY)) {
    // ViewContent is best-effort — fail quietly rather than surfacing an
    // error to a page visitor over a tracking call they never see.
    return json({ ok: true, skipped: true })
  }

  const origin = new URL(request.url).origin
  const siteUrl = (env.SITE_URL || origin).replace(/\/$/, "")
  const landingUrl = (body.landingUrl || "").slice(0, 500) || siteUrl

  const productsRes = await fetch(`${origin}/products.json`)
  if (!productsRes.ok) return json({ ok: true, skipped: true })
  const products: Array<{
    id: string
    title: string
    variants?: Array<{ sku: string; prices?: Record<CountryCode, number> }>
    prices: Record<CountryCode, number>
  }> = await productsRes.json()

  const product = products.find((p) => p.id === productId)
  if (!product) return json({ ok: true, skipped: true })

  const matchedVariant = product.variants?.find((v) => v.sku === body.variantSku)
  const unitPrice = matchedVariant?.prices?.[country] ?? product.prices[country]
  if (typeof unitPrice !== "number") return json({ ok: true, skipped: true })

  const currency = CURRENCY_BY_COUNTRY[country]
  const clientIp = request.headers.get("x-forwarded-for") ?? undefined
  const clientUserAgent = request.headers.get("user-agent") ?? undefined
  const metaFbc = typeof body.metaFbc === "string" ? body.metaFbc.trim().slice(0, 500) : undefined
  const metaFbp = typeof body.metaFbp === "string" ? body.metaFbp.trim().slice(0, 500) : undefined
  const externalId = typeof body.externalId === "string" ? body.externalId.trim().slice(0, 200) : undefined
  // Variant-aware content_id, same shape as create-checkout.ts's
  // adContentId — otherwise this server-side ViewContent reports plain
  // product.id while the browser-side one (product.html's adContentId)
  // reports the variant-specific id, and the two never dedupe/match on
  // the same content_id despite sharing an eventId.
  const adContentId = matchedVariant?.sku
    ? `${product.id}-${matchedVariant.sku.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`
    : product.id
  const contents = [{ content_id: adContentId, content_type: "product", content_name: product.title, quantity: 1, price: unitPrice }]

  if (env.META_CAPI_ACCESS_TOKEN && env.META_PIXEL_ID) {
    context.waitUntil(
      fireMetaCapiEvent({
        pixelId: env.META_PIXEL_ID,
        accessToken: env.META_CAPI_ACCESS_TOKEN,
        eventName: "ViewContent",
        eventId,
        url: landingUrl,
        ip: clientIp,
        userAgent: clientUserAgent,
        fbc: metaFbc,
        fbp: metaFbp,
        externalId,
        value: unitPrice,
        currency,
        contents,
      }),
    )
  }
  if (env.TIKTOK_ACCESS_TOKEN && env.TIKTOK_PIXEL_CODE) {
    context.waitUntil(
      fireTikTokCapiEvent({
        pixelCode: env.TIKTOK_PIXEL_CODE,
        accessToken: env.TIKTOK_ACCESS_TOKEN,
        eventName: "ViewContent",
        eventId,
        externalId,
        url: landingUrl,
        ip: clientIp,
        userAgent: clientUserAgent,
        value: unitPrice,
        currency,
        contents,
      }),
    )
  }

  return json({ ok: true })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
}
