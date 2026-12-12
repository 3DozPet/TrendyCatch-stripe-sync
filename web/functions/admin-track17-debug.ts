// POST /admin-track17-debug
//
// Temporary diagnostic endpoint: returns the RAW gettrackinfo response for a
// given tracking number, so the exact shape 17TRACK's v2.4 API actually
// returns can be inspected directly -- track-order.js's milestone parsing
// (track_info.time_metrics.milestone[].key_stage) was written against the
// documented shape, but live testing on 2026-12-12 showed even a dashboard-
// confirmed "Delivered" Australia Post order (36YPH932422301000931500) comes
// back from our own widget as "just started tracking", meaning either the
// milestone array isn't populating for real shipments the way expected, or
// something else about the response shape differs. This endpoint exists
// purely to see the raw JSON and build the real fix with certainty instead
// of guessing against undocumented quirks.
//
// Gated by the same admin-session check the dashboard itself uses
// (hasValidSession) rather than the automation key, so it can be called
// straight from an authenticated admin browser tab without needing a secret
// that's only stored in Cloudflare/CI. Not linked from any UI.
import { hasValidSession } from './_lib/auth'

interface Env {
  TRACK17_API_KEY?: string
  ORDERS_KV?: KVNamespace
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.TRACK17_API_KEY) return reply({ error: 'Not configured' }, 503)
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  let input: any
  try {
    input = await request.json()
  } catch {
    return reply({ error: 'Invalid JSON body' }, 400)
  }
  const number = typeof input?.number === 'string' ? input.number.trim() : ''
  if (!/^[A-Za-z0-9-]{5,100}$/.test(number)) return reply({ error: 'number required' }, 400)
  const carrier = typeof input?.carrier === 'number' ? input.carrier : undefined

  const entry: any = carrier ? { number, carrier } : { number }
  try {
    const response = await fetch('https://api.17track.net/track/v2.4/gettrackinfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', '17token': env.TRACK17_API_KEY },
      body: JSON.stringify([entry]),
    })
    const text = await response.text()
    let parsed: any
    try {
      parsed = JSON.parse(text)
    } catch {
      return reply({ ok: response.ok, status: response.status, rawText: text })
    }
    return reply({ ok: response.ok, status: response.status, body: parsed })
  } catch (e: any) {
    return reply({ error: 'fetch failed', detail: String(e?.message || e) }, 500)
  }
}
