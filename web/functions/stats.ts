// GET /stats
// Feeds the "home screen" summary on /admin.html: total revenue, total
// orders, revenue broken down by country and by ad platform.
//
// totalRevenue / totalOrders / byCountry are computed LIVE from D1's own
// orders table on every request, not from a cache — this is the fix for the
// "Analytics says 16, Orders says 24" bug (14 Dec 2026): those three used to
// come only from the "stats:summary" KV counter that stripe-order-sync.ts /
// stripe-order-sync-2.ts bump on every live webhook delivery, via
// updateStatsSummary in _lib/stripe-sync-core.ts. Any order written by a
// *different* path — admin-manual-order.ts's "Add order manually", or
// admin-backfill-stripe.ts's "Sync from Stripe" (which didn't call
// updateStatsSummary at all until this same fix) — landed in D1, where the
// Order history panel (admin-order-history.ts) reads from directly, but
// never touched that counter, so Analytics silently fell behind the real
// count with no way to self-correct. Querying D1 directly here means these
// three numbers can never drift from the Order history panel again,
// regardless of which endpoint wrote the order, known or (same bug class)
// not-yet-written.
//
// bySource / byAccount / gstByCountry / totalFeesEstimated stay on the old
// KV counter below: Stripe account, ad-platform source and tax-collected
// aren't columns on the orders table (see web/migrations/0001_orders.sql),
// so there's nothing in D1 to compute them from — they're the best estimate
// available, complete for every order that went through a webhook or a
// "Sync from Stripe" run, but never for one added by "Add order manually"
// (which has no Stripe account/ad-platform/tax to report in the first
// place).
import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

interface LiveTotals {
  totalRevenue: number
  totalOrders: number
  byCountry: Record<string, { revenue: number; orders: number }>
}

// Same shipping-then-billing, several-possible-shapes fallback as
// admin-order-locations.ts's parseAddress — duplicated rather than imported
// since importing one route file into another breaks at Cloudflare's
// publish step even though it typechecks fine locally (see admin-gate.ts).
function countryOf(shippingJson: string | null, billingJson: string | null): string {
  for (const raw of [shippingJson, billingJson]) {
    if (!raw) continue
    try {
      const a = JSON.parse(raw)
      const country = a.countryCode || a.country || a.address?.country
      if (country) return String(country).toUpperCase()
    } catch {
      // fall through to the next candidate / UNKNOWN
    }
  }
  return "UNKNOWN"
}

async function computeLiveTotals(db: D1Database): Promise<LiveTotals> {
  const result = await db
    .prepare(`SELECT total_minor, currency, shipping_address_json, billing_address_json FROM orders WHERE payment_status = 'paid'`)
    .all()
  const rows = (result.results ?? []) as { total_minor: number; currency: string; shipping_address_json: string | null; billing_address_json: string | null }[]

  const totals: LiveTotals = { totalRevenue: 0, totalOrders: 0, byCountry: {} }
  for (const row of rows) {
    // Same simplification the old KV counter always made: summed as raw
    // currency units with no FX conversion, even across USD/CAD/AUD orders.
    // Kept identical here on purpose — not the thing this fix is about, and
    // changing it would move the "Total revenue" figure for reasons
    // unrelated to the order-count bug.
    const amount = (row.total_minor ?? 0) / 100
    totals.totalRevenue += amount
    totals.totalOrders += 1
    const country = countryOf(row.shipping_address_json, row.billing_address_json)
    totals.byCountry[country] = totals.byCountry[country] ?? { revenue: 0, orders: 0 }
    totals.byCountry[country].revenue += amount
    totals.byCountry[country].orders += 1
  }
  return totals
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) {
    return json({ totalRevenue: 0, totalOrders: 0, byCountry: {}, bySource: {}, error: "ORDERS_KV not bound" })
  }

  if (!(await hasValidSession(request, env.ORDERS_KV))) {
    return json({ error: "unauthorized" }, 401)
  }

  const empty = { totalRevenue: 0, totalOrders: 0, totalFeesEstimated: 0, byCountry: {}, bySource: {}, gstByCountry: {} }

  const raw = await env.ORDERS_KV.get("stats:summary")
  let cached: Record<string, unknown>
  try {
    cached = raw ? JSON.parse(raw) : {}
  } catch {
    cached = { error: "corrupt stats, ignored" }
  }

  if (!env.ORDERS_DB) {
    // No D1 bound: fall back to the old cached-only behaviour rather than
    // erroring the whole endpoint out.
    return json({ ...empty, ...cached })
  }

  try {
    const live = await computeLiveTotals(env.ORDERS_DB)
    return json({
      ...empty,
      ...cached,
      totalRevenue: live.totalRevenue,
      totalOrders: live.totalOrders,
      byCountry: live.byCountry,
    })
  } catch (err) {
    console.error("Live stats query failed, falling back to cached counter:", (err as Error).message)
    return json({ ...empty, ...cached })
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
