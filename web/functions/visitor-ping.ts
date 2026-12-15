// POST /visitor-ping
// A tiny heartbeat the landing page (index.html) and product page
// (product.html) send every ~20s while someone has it open, so the admin
// dashboard can show "who's live on the page right now" — the same kind of
// thing Shopify's Live View shows.
//
// Stored in D1 (ORDERS_DB), not Workers KV. KV is eventually consistent
// across Cloudflare's edge network — a write can take up to ~60s to become
// visible from a different location — and the old version wrote heartbeats
// to KV with a 60s TTL (KV's own minimum). That meant an entry could expire
// before a read from the admin dashboard, in another region, ever saw it,
// so "Live on site" stayed at 0 even with real traffic. D1 reads see the
// latest write immediately, so it doesn't have that race.
//
// One row per visitor (upserted on every ping), so this never grows
// unbounded; live-visitors.ts also prunes rows that have gone stale.
//
// Country, region/state, postal code and a rough lat/lon (for the admin's
// live world map) all come from Cloudflare's own edge geolocation
// (request.cf), not anything the client claims, so none of it can be
// spoofed. It's still IP-based, not GPS, so it tops out at roughly
// city/postal-code precision — Cloudflare doesn't expose a "suburb" field at
// all. In Australia a postal code often lines up with a single suburb, so
// pairing city + postalCode gets the admin dashboard noticeably closer to
// suburb-level without pretending to a precision IP geolocation can't give.
import { ensureDailyViewStatsTable } from "./_lib/daily-view-stats"

interface Env {
  ORDERS_DB?: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return new Response("ok", { status: 200 })

  let body: { visitorId?: string; page?: string } = {}
  try {
    body = await request.json()
  } catch {
    // ignore malformed body, still record a heartbeat below with no page info
  }

  const visitorId = (body.visitorId || "").slice(0, 100)
  if (!visitorId) return new Response("missing visitorId", { status: 400 })

  const cf = (request as any).cf as
    | { country?: string; city?: string; region?: string; postalCode?: string; latitude?: string; longitude?: string }
    | undefined
  const lat = cf?.latitude ? Number(cf.latitude) : NaN
  const lon = cf?.longitude ? Number(cf.longitude) : NaN
  const country = cf?.country ?? "UNKNOWN"
  const city = cf?.city || null
  const region = cf?.region || null
  const postalCode = cf?.postalCode || null
  const page = (body.page || "/").slice(0, 200)

  // Looked up before the upsert below so we can tell a genuinely new page
  // view (new visitor, or they navigated somewhere else) apart from just
  // another ~20s heartbeat on the same page — only the former gets logged to
  // product_view_events, the historical "who looked at what, from where" log.
  let previousPage: string | null = null
  try {
    const existing = await env.ORDERS_DB.prepare(`SELECT page FROM live_visitors WHERE visitor_id = ?`)
      .bind(visitorId)
      .first<{ page: string | null }>()
    previousPage = existing ? existing.page : null
  } catch (err) {
    console.error("visitor-ping prior-page lookup failed:", (err as Error).message)
  }

  try {
    await env.ORDERS_DB.prepare(
      `INSERT INTO live_visitors (visitor_id, country, city, region, postal_code, lat, lon, page, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(visitor_id) DO UPDATE SET
         country = excluded.country,
         city = excluded.city,
         region = excluded.region,
         postal_code = excluded.postal_code,
         lat = excluded.lat,
         lon = excluded.lon,
         page = excluded.page,
         last_seen_at = excluded.last_seen_at`,
    )
      .bind(
        visitorId,
        country,
        city,
        region,
        postalCode,
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lon) ? lon : null,
        page,
        Date.now(),
      )
      .run()
  } catch (err) {
    console.error("visitor-ping D1 write failed:", (err as Error).message)
  }

  if (previousPage === null || previousPage !== page) {
    const now = Date.now()
    try {
      await env.ORDERS_DB.prepare(`INSERT INTO product_view_events (ts, country, region, page) VALUES (?, ?, ?, ?)`)
        .bind(now, country, region, page)
        .run()
    } catch (err) {
      console.error("product_view_events insert failed:", (err as Error).message)
    }

    // Same event, also folded into the permanent daily aggregate (see
    // migrations/0024_daily_view_stats.sql) so the Analytics tab's
    // day-by-day visits graph and "all-time" totals never lose history to
    // product_view_events's 90-day prune.
    try {
      await ensureDailyViewStatsTable(env.ORDERS_DB)
      const day = new Date(now).toISOString().slice(0, 10)
      await env.ORDERS_DB.prepare(
        `INSERT INTO daily_view_stats (date, country, page, count) VALUES (?, ?, ?, 1)
         ON CONFLICT(date, country, page) DO UPDATE SET count = count + 1`,
      )
        .bind(day, country, page)
        .run()
    } catch (err) {
      console.error("daily_view_stats upsert failed:", (err as Error).message)
    }
  }

  return new Response("ok", { status: 200 })
}
