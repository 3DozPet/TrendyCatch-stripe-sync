// Shared across every place this project talks to an ad platform's
// server-side events API.
//
// buildOrderContents() resolves Stripe checkout-session line items down to a
// stable product id. TikTok's Events API and Meta's Conversions API both need
// this, and it used to be duplicated per-platform — which is exactly how the
// Nov 2026 TikTok bug happened (a blank Stripe product `metadata.product_id`
// slipped through as `content_id: ""` because `?? "unknown"` only catches
// null/undefined, not an empty string). Fixed once here so the fix can't
// quietly go missing from one platform while present in the other.
//
// fireMetaCapiEvent() fires a single Meta Conversions API event. It's used
// both for the Purchase event fired from the Stripe webhook
// (stripe-sync-core.ts) and the InitiateCheckout event fired from
// create-checkout.ts the moment a Stripe Checkout Session is created — so the
// hashing and payload shape stay identical between the two.

export interface OrderContent {
  content_id: string
  content_type: string
  content_name: string
  quantity: number
  price: number
}

export function buildOrderContents(lineItems: any[]): OrderContent[] {
  return (lineItems ?? []).map((li: any) => {
    const product = li.price?.product
    const metaProductId = typeof product === "object" ? product?.metadata?.product_id : undefined
    // Trim it, and fall back to Stripe's own (always-present, never-blank)
    // product id before the generic placeholder, so content_id is never
    // blank and stays as close to a real, stable product identifier as
    // possible.
    const productId =
      (typeof metaProductId === "string" && metaProductId.trim()) ||
      (typeof product === "object" ? product?.id : undefined) ||
      "unknown"
    const productName = typeof product === "object" && product?.name ? product.name : li.description ?? "Item"
    return {
      content_id: productId,
      content_type: "product",
      content_name: productName,
      quantity: li.quantity ?? 1,
      price: (li.price?.unit_amount ?? 0) / 100,
    }
  })
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest("SHA-256", data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export async function hashForMeta(v?: string): Promise<string | undefined> {
  return v ? await sha256Hex(v.trim().toLowerCase()) : undefined
}

export async function fireMetaCapiEvent(opts: {
  pixelId: string
  accessToken: string
  eventName: string
  eventId: string
  url: string
  email?: string
  phone?: string
  // Meta's own match-quality panel flags ViewContent/AddToCart/InitiateCheckout
  // as "update recommended" specifically for missing this — it was already
  // being collected client-side and forwarded to TikTok's external_id, just
  // never threaded through to Meta. Hashed like email/phone (Meta requires it).
  externalId?: string
  ip?: string
  userAgent?: string
  // Meta's Click ID and Browser ID — read from the _fbc/_fbp cookies (or
  // fbc rebuilt from a bare fbclid) in the browser and forwarded here so
  // server-side events carry the same match keys as the client pixel.
  // Never hashed — Meta requires these in plaintext.
  fbc?: string
  fbp?: string
  value?: number
  currency?: string
  contents?: OrderContent[]
}) {
  const body = {
    data: [
      {
        event_name: opts.eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: opts.eventId,
        action_source: "website",
        event_source_url: opts.url,
        user_data: {
          em: opts.email ? [await hashForMeta(opts.email)] : undefined,
          ph: opts.phone ? [await hashForMeta(opts.phone)] : undefined,
          external_id: opts.externalId ? [await hashForMeta(opts.externalId)] : undefined,
          client_ip_address: opts.ip,
          client_user_agent: opts.userAgent,
          fbc: opts.fbc,
          fbp: opts.fbp,
        },
        custom_data: {
          currency: opts.currency,
          value: opts.value,
          // Needed for Meta's catalog/dynamic-ads matching and content-level
          // optimization — previously only sent on TikTok's Purchase event,
          // never on Meta's.
          content_type: opts.contents?.length ? "product" : undefined,
          content_ids: opts.contents?.map((c) => c.content_id),
          contents: opts.contents?.map((c) => ({
            id: c.content_id,
            quantity: c.quantity,
            item_price: c.price,
          })),
        },
      },
    ],
  }
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${opts.pixelId}/events?access_token=${opts.accessToken}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    const json: any = await res.json()
    if (json.error) console.error(`Meta Conversions API error (${opts.eventName}):`, JSON.stringify(json.error))
    else console.log(`Meta ${opts.eventName} event sent:`, opts.eventId)
  } catch (err) {
    console.error(`Meta Conversions API call failed (${opts.eventName}):`, (err as Error).message)
  }
}

// TikTok's Events API, generalized across every event name (Purchase,
// AddToCart, ViewContent, …) instead of the one-off Purchase-only function
// this replaced — see the file header: duplicating this per event is exactly
// how the Nov 2026 content_id bug happened, so there's deliberately one
// TikTok call site now, same as fireMetaCapiEvent above.
export async function fireTikTokCapiEvent(opts: {
  pixelCode: string
  accessToken: string
  eventName: string
  eventId: string
  email?: string
  phone?: string
  externalId?: string
  value: number
  currency: string
  url: string
  ip?: string
  userAgent?: string
  contents?: OrderContent[]
}) {
  const body = {
    event_source: "web",
    event_source_id: opts.pixelCode,
    data: [
      {
        event: opts.eventName,
        event_time: Math.floor(Date.now() / 1000),
        event_id: opts.eventId,
        user: {
          email: await hashForMeta(opts.email),
          phone: await hashForMeta(opts.phone),
          external_id: await hashForMeta(opts.externalId),
          ip: opts.ip,
          user_agent: opts.userAgent,
        },
        properties: {
          currency: opts.currency,
          value: opts.value,
          content_type: "product",
          content_id: opts.contents?.[0]?.content_id,
          contents: opts.contents,
        },
        page: { url: opts.url },
      },
    ],
  }
  try {
    const res = await fetch("https://business-api.tiktok.com/open_api/v1.3/event/track/", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Access-Token": opts.accessToken },
      body: JSON.stringify(body),
    })
    const json: any = await res.json()
    if (json.code !== 0) console.error(`TikTok Events API error (${opts.eventName}):`, JSON.stringify(json))
    else console.log(`TikTok ${opts.eventName} event sent:`, opts.eventId)
  } catch (err) {
    console.error(`TikTok Events API call failed (${opts.eventName}):`, (err as Error).message)
  }
}
