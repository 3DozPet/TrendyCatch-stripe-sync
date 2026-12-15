// GET /admin-visitor-analytics?group=day|month|year
// GET /admin-visitor-analytics?date=YYYY-MM-DD | YYYY-MM | YYYY
//
// Powers the Analytics tab's "Visitor analytics" panel: a visits graph —
// grouped by day, month or year — total visits to date, and — for whichever
// bar someone clicks — which countries and which products those visitors
// looked at.
//
// Backed entirely by daily_view_stats (migrations/0024_daily_view_stats.sql),
// a permanent (never pruned) aggregate of (date, country, page) -> count,
// upserted by visitor-ping.ts on every genuinely new page view. Unlike
// product_view_events (admin-product-views.ts), which is pruned to a rolling
// 90-day window, this table keeps every day's totals forever, so the graph
// and the drill-down both work indefinitely far back — not just 90 days.
//
// `date` here is the UTC calendar day the view landed in (see visitor-ping.ts)
// — this endpoint doesn't attempt to convert that to the browser's local
// timezone, the same no-timezone-awareness simplification the rest of this
// codebase's epoch-ms handling already makes.
//
// No date param: returns the whole history for the graph (one point per day,
// month or year, per `group`), the running all-time total, and an all-time
// "which product, from which country" breakdown (unaffected by `group` — the
// all-time table is always all-time). With a date param: returns that one
// period's country + product breakdown — a single day for a full
// "YYYY-MM-DD", or every day's rows summed together for a "YYYY-MM" month or
// a bare "YYYY" year (so clicking a month/year bar on the graph works too).
import { hasValidSession } from "./_lib/auth"
import { ensureDailyViewStatsTable } from "./_lib/daily-view-stats"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

const FULL_DAY = /^\d{4}-\d{2}-\d{2}$/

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
  const groupParam = url.searchParams.get("group")
  const group = groupParam === "month" || groupParam === "year" ? groupParam : "day"

  try {
    await ensureDailyViewStatsTable(env.ORDERS_DB)

    if (date) {
      // A single day ("YYYY-MM-DD") matches exactly; a month ("YYYY-MM") or
      // year ("YYYY") matches every day inside it via a LIKE prefix, summed
      // together — either way this answers "who looked at what, from where"
      // for the clicked bar's whole period.
      const isFullDay = FULL_DAY.test(date)
      const whereSql = isFullDay ? "date = ?" : "date LIKE ?"
      const bindVal = isFullDay ? date : `${date}-%`

      const result = await env.ORDERS_DB.prepare(
        `SELECT country, page, SUM(count) as count FROM daily_view_stats WHERE ${whereSql} GROUP BY country, page ORDER BY count DESC`,
      )
        .bind(bindVal)
        .all()
      const rows = (result.results || []) as Array<{ country: string | null; page: string | null; count: number }>
      const total = rows.reduce((sum, r) => sum + (r.count || 0), 0)
      return json({
        date,
        total,
        rows: rows.map((r) => ({ country: r.country || "UNKNOWN", page: r.page || "/", count: r.count })),
      })
    }

    // Whole-history view: one point per day/month/year (for the graph) + the
    // all-time running total + an all-time product-by-country breakdown.
    const periodExpr = group === "year" ? "substr(date, 1, 4)" : group === "month" ? "substr(date, 1, 7)" : "date"

    const [daysResult, totalResult, byProductResult] = await Promise.all([
      env.ORDERS_DB.prepare(
        `SELECT ${periodExpr} as period, SUM(count) as total FROM daily_view_stats GROUP BY period ORDER BY period ASC`,
      ).all(),
      env.ORDERS_DB.prepare(`SELECT SUM(count) as total FROM daily_view_stats`).first<{ total: number | null }>(),
      env.ORDERS_DB.prepare(
        `SELECT page, country, SUM(count) as count FROM daily_view_stats GROUP BY page, country ORDER BY count DESC`,
      ).all(),
    ])

    const days = (daysResult.results || []) as Array<{ period: string; total: number }>
    const byProductCountryAllTime = (byProductResult.results || []) as Array<{
      page: string | null
      country: string | null
      count: number
    }>

    return json({
      group,
      totalAllTime: totalResult?.total || 0,
      days: days.map((d) => ({ date: d.period, total: d.total || 0 })),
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
