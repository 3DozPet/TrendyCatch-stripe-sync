// GET /admin-visitor-analytics
// GET /admin-visitor-analytics?date=YYYY-MM-DD
//
// Powers the Analytics tab's "Visitor analytics" panel: a day-by-day visits
// graph, total visits to date, and — for whichever day someone clicks on the
// graph — which countries and which products those visitors looked at.
//
// Backed entirely by daily_view_stats (migrations/0024_daily_view_stats.sql),
// a permanent (never pruned) aggregate of (date, country, page) -> count,
// upserted by visitor-ping.ts on every genuinely new page view. Unlike
// product_view_events (admin-product-views.ts), which is pruned to a rolling
// 90-day window, this table keeps every day's totals forever, so the graph
// and the day drill-down both work indefinitely far back — not just 90 days.
//
// `date` here is the UTC calendar day the view landed in (see visitor-ping.ts)
// — this endpoint doesn't attempt to convert that to the browser's local
// timezone, the same no-timezone-awareness simplification the rest of this
// codebase's epoch-ms handling already makes.
//
// No date param: returns the whole history (every day with at least one
// view) for the graph, the running total, and an all-time "which product,
// from which country" breakdown. With a date param: returns just that one
// day's country + product breakdown.
import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) {
    return json({ error: "ORDERS_KV not bound" })
  }

  if (!(await hasValidSession(request, env.ORDERS_KV))) {
    return json({ error: "unauthorized" }, 401)
  }

  if (!env.ORDERS_DB) {
    return json({ error: "ORDERS_DB not bound", totalAllTime: 0, days: [], byProductCountryAllTime: [] })
  }

  const url = new URL(request.url)
  const date = url.searchParams.get("date")

  try {
    if (date) {
      // One day's country + product breakdown, for the graph's drill-down.
      const result = await env.ORDERS_DB.prepare(
        `SELECT country, page, count FROM daily_view_stats WHERE date = ? ORDER BY count DESC`,
      )
        .bind(date)
        .all()
      const rows = (result.results || []) as Array<{ country: string | null; page: string | null; count: number }>
      const total = rows.reduce((sum, r) => sum + (r.count || 0), 0)
      return json({
        date,
        total,
        rows: rows.map((r) => ({ country: r.country || "UNKNOWN", page: r.page || "/", count: r.count })),
      })
    }

    // Whole-history view: one point per day (for the graph) + the all-time
    // running total + an all-time product-by-country breakdown.
    const [daysResult, totalResult, byProductResult] = await Promise.all([
      env.ORDERS_DB.prepare(
        `SELECT date, SUM(count) as total FROM daily_view_stats GROUP BY date ORDER BY date ASC`,
      ).all(),
      env.ORDERS_DB.prepare(`SELECT SUM(count) as total FROM daily_view_stats`).first<{ total: number | null }>(),
      env.ORDERS_DB.prepare(
        `SELECT page, country, SUM(count) as count FROM daily_view_stats GROUP BY page, country ORDER BY count DESC`,
      ).all(),
    ])

    const days = (daysResult.results || []) as Array<{ date: string; total: number }>
    const byProductCountryAllTime = (byProductResult.results || []) as Array<{
      page: string | null
      country: string | null
      count: number
    }>

    return json({
      totalAllTime: totalResult?.total || 0,
      days: days.map((d) => ({ date: d.date, total: d.total || 0 })),
      byProductCountryAllTime: byProductCountryAllTime.map((r) => ({
        page: r.page || "/",
        country: r.country || "UNKNOWN",
        count: r.count,
      })),
    })
  } catch (err) {
    console.error("admin-visitor-analytics query failed:", (err as Error).message)
    return json({ error: "query failed", totalAllTime: 0, days: [], byProductCountryAllTime: [] })
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
