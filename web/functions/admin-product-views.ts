// GET /admin-product-views?from=<ms>&to=<ms>
// Historical "who looked at what, from where" breakdown for a chosen time
// window — unlike /live-visitors (a live snapshot of who's on the site right
// now), this reads the persisted product_view_events log so the owner can
// check today's totals, or any past day, not just this instant. Rows are
// written by visitor-ping.ts once per genuinely new page view (deduped —
// not once per ~20s heartbeat).
//
// from/to are epoch milliseconds, chosen by the caller (admin.html converts
// a <input type="date"> value into that day's local-midnight-to-midnight
// range before calling this). Defaults to the last 24 hours if omitted.

import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

// Rows older than this are pruned on every call so the table stays bounded —
// see visitor-ping.ts for where rows get written in the first place.
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) {
    return json({ rows: [], total: 0, error: "ORDERS_KV not bound" })
  }

  if (!(await hasValidSession(request, env.ORDERS_KV))) {
    return json({ error: "unauthorized" }, 401)
  }

  if (!env.ORDERS_DB) {
    return json({ rows: [], total: 0, error: "ORDERS_DB not bound" })
  }

  const now = Date.now()

  // Opportunistic cleanup — cheap (indexed on ts), and keeps this table from
  // growing forever past the 90-day retention window.
  try {
    await env.ORDERS_DB.prepare(`DELETE FROM product_view_events WHERE ts < ?`).bind(now - RETENTION_MS).run()
  } catch (err) {
    console.error("product_view_events prune failed:", (err as Error).message)
  }

  const url = new URL(request.url)
  const fromParam = Number(url.searchParams.get("from"))
  const toParam = Number(url.searchParams.get("to"))
  const to = Number.isFinite(toParam) && toParam > 0 ? toParam : now
  const from = Number.isFinite(fromParam) && fromParam > 0 ? fromParam : to - 24 * 60 * 60 * 1000

  const result = await env.ORDERS_DB.prepare(
    `SELECT country, page, COUNT(*) as count FROM product_view_events WHERE ts >= ? AND ts < ? GROUP BY country, page ORDER BY count DESC`,
  )
    .bind(from, to)
    .all()
  const rows = (result.results || []) as Array<{ country: string | null; page: string | null; count: number }>
  const total = rows.reduce((sum, r) => sum + (r.count || 0), 0)

  return json({
    from,
    to,
    total,
    rows: rows.map((r) => ({ country: r.country || "UNKNOWN", page: r.page || "/", count: r.count })),
  })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
