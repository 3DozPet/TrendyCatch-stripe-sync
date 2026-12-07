// Cloudflare Pages Function: GET /order-summary?session_id=cs_...
//
// Used only by thank-you.html to fire the browser-side Meta Pixel Purchase
// event. Until now Purchase was sent to Meta from one place only — the
// Stripe webhook's server-side Conversions API call (stripe-sync-core.ts) —
// so whenever that call didn't land (webhook not delivered, or Meta
// rejecting the access token), Events Manager showed no Purchase at all even
// though the order was paid. The browser pixel is the second, independent
// path.
//
// Everything returned comes from Stripe itself, never from the browser: the
// page can't claim a purchase that wasn't paid, or a different value. No
// customer details are returned — only the paid flag, order value, currency
// and product ids — so a leaked thank-you link exposes nothing personal.
//
// eventId is built exactly the way stripe-sync-core.ts builds its own
// (`stripe-<accountKey>-<first 16 hex of sha256(session id)>`), so when both
// the browser event and the server event arrive, Meta counts them as one
// purchase instead of two. Checkout Sessions created by this site always come
// from Stripe account #1 (create-checkout.ts uses STRIPE_SECRET_KEY), hence
// the fixed "1".

import { buildOrderContents } from "./_lib/ad-tracking"

interface Env {
  STRIPE_SECRET_KEY: string
}

const ACCOUNT_KEY = "1"

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const sessionId = new URL(request.url).searchParams.get("session_id") ?? ""
  if (!/^cs_(live|test)_[A-Za-z0-9]{10,200}$/.test(sessionId)) {
    return json({ error: "Invalid session_id" }, 400)
  }

  const stripeSecretKey = (env.STRIPE_SECRET_KEY || "").trim()
  if (!stripeSecretKey) return json({ error: "Server misconfigured" }, 500)

  let session: any
  try {
    const res = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${sessionId}?expand[]=line_items.data.price.product`,
      { headers: { Authorization: `Bearer ${stripeSecretKey}` } },
    )
    session = await res.json().catch(() => null)
    if (!res.ok || !session?.id) return json({ error: "Order not found" }, 404)
  } catch (err) {
    console.error("order-summary: Stripe request failed:", err instanceof Error ? err.message : err)
    return json({ error: "Could not reach Stripe" }, 502)
  }

  if (session.payment_status !== "paid") return json({ paid: false })

  const contents = buildOrderContents(session.line_items?.data ?? [])
  return json({
    paid: true,
    eventId: `stripe-${ACCOUNT_KEY}-${(await sha256Hex(session.id)).slice(0, 16)}`,
    value: (session.amount_total ?? 0) / 100,
    currency: String(session.currency ?? "aud").toUpperCase(),
    contents: contents.map((c) => ({ id: c.content_id, quantity: c.quantity, item_price: c.price })),
  })
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
