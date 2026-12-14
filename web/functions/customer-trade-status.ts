// GET /customer-trade-status — tiny, cache-busted endpoint the storefront
// calls once per page view to decide whether to show Trade pricing. Display
// only: this never decides what anyone is actually charged (create-checkout.ts
// re-reads trade_status/trade_discount_percent itself at checkout time), so
// there's nothing here worth tampering with even though it runs client-side.
import { getCustomerSession } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ signedIn: false, isTradeAccount: false })

  const email = await getCustomerSession(request, env.ORDERS_KV)
  if (!email) return json({ signedIn: false, isTradeAccount: false })

  const row = await env.ORDERS_DB.prepare(
    "SELECT business_name, trade_status, trade_discount_percent FROM customers WHERE email = ?",
  )
    .bind(email)
    .first<{ business_name: string | null; trade_status: string | null; trade_discount_percent: number | null }>()

  const isTradeAccount = row?.trade_status === "approved" && typeof row.trade_discount_percent === "number"
  return json({
    signedIn: true,
    isTradeAccount,
    status: row?.trade_status ?? null,
    businessName: row?.business_name ?? null,
    discountPercent: isTradeAccount ? row!.trade_discount_percent : null,
  })
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
