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
// Country (plus a rough lat/lon for the admin's live world map) comes from
// Cloudflare's own edge geolocation (request.cf), not anything the client
// claims, so it can't be spoofed. The lat/lon Cloudflare gives us is
// GeoIP-derived (city/ISP-level, not GPS) — plenty precise for a dot on a
// dashboard map, nowhere near precise enough to find anyone.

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
    | { country?: string; city?: string; latitude?: string; longitude?: string }
    | undefined
  const lat = cf?.latitude ? Number(cf.latitude) : NaN
  const lon = cf?.longitude ? Number(cf.longitude) : NaN
  const country = cf?.country ?? "UNKNOWN"
  const city = cf?.city || null
  const page = (body.page || "/").slice(0, 200)

  try {
    await env.ORDERS_DB.prepare(
      `INSERT INTO live_visitors (visitor_id, country, city, lat, lon, page, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(visitor_id) DO UPDATE SET
         country = excluded.country,
         city = excluded.city,
         lat = excluded.lat,
         lon = excluded.lon,
         page = excluded.page,
         last_seen_at = excluded.last_seen_at`,
    )
      .bind(
        visitorId,
        country,
        city,
        Number.isFinite(lat) ? lat : null,
        Number.isFinite(lon) ? lon : null,
        page,
        Date.now(),
      )
      .run()
  } catch (err) {
    console.error("visitor-ping D1 write failed:", (err as Error).message)
  }

  return new Response("ok", { status: 200 })
}
