// GET /live-visitors
// Polled by /admin.html to show a Shopify-Live-View-style "N live on the
// page right now" count, broken down by country, plus a per-visitor list
// (id/lat/lon/country/city) that the Home tab's live world map plots as
// pins. Reads the still-fresh rows of the live_visitors D1 table written by
// visitor-ping.ts.
//
// This used to scan Workers KV with list(), but KV is eventually consistent
// across Cloudflare's edge — a write can take up to ~60s to reach another
// location — and the heartbeats were stored with a 60s TTL (KV's own
// minimum). So an entry could expire before this endpoint, read from a
// different region, ever saw it: "Live on site" stayed at 0 even with real
// ad traffic landing on the pages. D1 doesn't have that propagation lag, so
// a simple "last_seen_at within the live window" query is both correct and
// fast — no need for KV's list()-quota workaround or the 45s snapshot cache
// that used to sit in front of it.

import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

// How long since the last heartbeat a visitor still counts as "live". The
// client pings every ~20s, so this gives a couple of missed beats of grace
// before someone drops off the count.
const LIVE_WINDOW_MS = 45_000
// Rows older than this are deleted outright so the table doesn't grow
// unbounded — well past LIVE_WINDOW_MS so it never races the count above.
const PRUNE_WINDOW_MS = 5 * 60_000

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) {
    return json({ count: 0, byCountry: {}, visitors: [], error: "ORDERS_KV not bound" })
  }

  if (!(await hasValidSession(request, env.ORDERS_KV))) {
    return json({ error: "unauthorized" }, 401)
  }

  if (!env.ORDERS_DB) {
    return json({ count: 0, byCountry: {}, visitors: [], error: "ORDERS_DB not bound" })
  }

  const now = Date.now()

  // Opportunistic cleanup — cheap, and keeps the table from growing forever.
  // Safe to run on every poll: it only ever removes rows well outside the
  // live window, never ones this request is about to count.
  try {
    await env.ORDERS_DB.prepare(`DELETE FROM live_visitors WHERE last_seen_at < ?`).bind(now - PRUNE_WINDOW_MS).run()
  } catch (err) {
    console.error("live_visitors prune failed:", (err as Error).message)
  }

  const result = await env.ORDERS_DB.prepare(
    `SELECT visitor_id, country, city, region, postal_code, lat, lon, page, last_seen_at FROM live_visitors WHERE last_seen_at >= ?`,
  )
    .bind(now - LIVE_WINDOW_MS)
    .all()
  const rows = (result.results || []) as Array<{
    visitor_id: string
    country: string | null
    city: string | null
    region: string | null
    postal_code: string | null
    lat: number | null
    lon: number | null
    page: string | null
    last_seen_at: number
  }>

  const byCountry: Record<string, number> = {}
  // `page` rides along so the admin map's live-activity toast can say what a
  // visitor is actually looking at (e.g. "Viewing Heated Period Relief Belt"),
  // the way Shopify's Live View corner widget shows "Page view" — ours can be
  // more specific since visitor-ping.ts already captures the page/product path.
  // `region` + `postalCode` ride along too, so the toast can get closer to a
  // suburb than city alone (Cloudflare's edge geolocation has no "suburb"
  // field, but in Australia a postcode usually pins down one specific suburb).
  const visitors: Array<{
    id: string
    country: string
    city?: string
    region?: string
    postalCode?: string
    lat?: number
    lon?: number
    page?: string
    ts: number
  }> = []

  for (const row of rows) {
    const country = row.country ?? "UNKNOWN"
    byCountry[country] = (byCountry[country] ?? 0) + 1
    // Every live visitor goes in the list now, not just ones Cloudflare could
    // plot a lat/lon for — the admin map's "who's looking at what, from
    // where" swatches need country+page for all of them, even the rare ones
    // with no coordinates. lat/lon stay optional; the map still only drops a
    // pin for visitors that have them (see renderLiveMap in admin.html).
    visitors.push({
      id: row.visitor_id,
      country,
      city: row.city ?? undefined,
      region: row.region ?? undefined,
      postalCode: row.postal_code ?? undefined,
      lat: typeof row.lat === "number" ? row.lat : undefined,
      lon: typeof row.lon === "number" ? row.lon : undefined,
      page: row.page ?? undefined,
      ts: row.last_seen_at,
    })
  }

  return json({ count: rows.length, byCountry, visitors })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
