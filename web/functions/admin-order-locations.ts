// GET /admin-order-locations
// Feeds the "Order map" panel on /admin.html — a real, zoomable street map
// (Leaflet + OpenStreetMap tiles) with a pin for every recent order, placed
// at the customer's actual shipping city — not the flat world-SVG "live
// visitors" map, which is IP-based and only ever used for site traffic.
//
// Reads the last 200 orders straight from D1 (ORDERS_DB) and turns each
// order's stored shipping_address_json into a map pin. City/region/country
// text doesn't come with coordinates, so each unique "city, region, country"
// combination is geocoded once via OpenStreetMap's free Nominatim service
// and the result is cached in Workers KV forever (a city's coordinates never
// change) — so a dashboard left open and polling this endpoint never
// re-geocodes the same city twice, and stays well inside Nominatim's usage
// policy (max ~1 request/sec, descriptive User-Agent, cache results).
import { hasValidSession } from './_lib/auth'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

interface OrderRow {
  id: string
  created_at: string
  shipping_address_json: string | null
  billing_address_json: string | null
  currency: string
  total_minor: number
  fulfillment_status: string
  order_number: number
}

const GEOCODE_KV_PREFIX = 'geocode:'
const USER_AGENT = 'TrendyCatch-Admin-OrderMap/1.0 (support@trendycatch.us)'

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function parseAddress(json: string | null): { city?: string; region?: string; country?: string; zip?: string } | null {
  if (!json) return null
  try {
    const a = JSON.parse(json)
    return {
      city: a.city || a.address?.city,
      region: a.provinceCode || a.state || a.address?.state,
      country: a.countryCode || a.country || a.address?.country,
      zip: a.zip || a.postal_code || a.address?.postal_code,
    }
  } catch {
    return null
  }
}

async function geocode(env: Env, key: string, city: string, region: string | undefined, country: string): Promise<[number, number] | null> {
  if (!env.ORDERS_KV) return null
  const cacheKey = GEOCODE_KV_PREFIX + key
  const cached = await env.ORDERS_KV.get(cacheKey)
  if (cached) {
    if (cached === 'miss') return null
    const [lat, lon] = cached.split(',').map(Number)
    return Number.isFinite(lat) && Number.isFinite(lon) ? [lat, lon] : null
  }

  const q = [city, region, country].filter(Boolean).join(', ')
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'en' } })
    if (!res.ok) return null
    const results = (await res.json()) as Array<{ lat: string; lon: string }>
    if (!results.length) {
      await env.ORDERS_KV.put(cacheKey, 'miss', { expirationTtl: 60 * 60 * 24 * 30 })
      return null
    }
    const lat = Number(results[0].lat)
    const lon = Number(results[0].lon)
    // No TTL — a city's coordinates are permanent, and this keeps the
    // dashboard from ever re-hitting Nominatim for the same place twice.
    await env.ORDERS_KV.put(cacheKey, `${lat},${lon}`)
    return [lat, lon]
  } catch (err) {
    console.error('admin-order-locations geocode failed:', (err as Error).message)
    return null
  }
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB || !env.ORDERS_KV) return reply({ pins: [], error: 'Order storage is not configured' })
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const result = await env.ORDERS_DB.prepare(
    `WITH numbered AS (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS order_number FROM orders)
     SELECT o.id, o.created_at, o.shipping_address_json, o.billing_address_json, o.currency, o.total_minor, o.fulfillment_status, n.order_number
     FROM orders o JOIN numbered n ON n.id = o.id
     ORDER BY o.created_at DESC, o.id DESC LIMIT 200`
  ).all<OrderRow>()

  const orders = result.results || []
  // De-duplicate geocode lookups: several orders from the same city share one
  // Nominatim call (or one cached-KV read) instead of one per order.
  const cityKey = new Map<string, { city: string; region?: string; country: string }>()
  const pins: Array<Record<string, unknown>> = []
  const resolved = new Map<string, [number, number] | null>()

  for (const o of orders) {
    const addr = parseAddress(o.shipping_address_json) || parseAddress(o.billing_address_json)
    if (!addr?.city || !addr?.country) continue
    const key = `${addr.city}|${addr.region || ''}|${addr.country}`.toLowerCase()
    cityKey.set(key, { city: addr.city, region: addr.region, country: addr.country })
  }

  for (const [key, loc] of cityKey) {
    resolved.set(key, await geocode(env, key, loc.city, loc.region, loc.country))
  }

  for (const o of orders) {
    const addr = parseAddress(o.shipping_address_json) || parseAddress(o.billing_address_json)
    if (!addr?.city || !addr?.country) continue
    const key = `${addr.city}|${addr.region || ''}|${addr.country}`.toLowerCase()
    const coords = resolved.get(key)
    if (!coords) continue
    pins.push({
      id: o.id,
      orderName: `TC-${String(o.order_number).padStart(6, '0')}`,
      city: addr.city,
      region: addr.region || null,
      country: addr.country,
      total: o.total_minor / 100,
      currency: o.currency,
      status: o.fulfillment_status,
      createdAt: o.created_at,
      lat: coords[0],
      lon: coords[1],
    })
  }

  return reply({ pins, serverNow: Date.now() })
}
