// POST /cron-track17-refresh
//
// Periodic sweep (every 4 hours via .github/workflows/track17-refresh.yml)
// that pulls the latest 17TRACK status for every shipped-but-not-yet-
// delivered order and, once 17TRACK reports the parcel actually Delivered,
// sets delivered_at here automatically -- the exact same column
// admin-order-status.ts writes from the dashboard's "Mark delivered"
// button, so the existing post-delivery follow-up email
// (cron-delivery-followup.ts, which fires FOLLOWUP_DAYS after
// delivered_at) picks it up the same way either path got there. This never
// sends an email itself -- that's cron-delivery-followup.ts's job on its
// own schedule.
//
// Complements, rather than replaces, the on-save/on-view registration added
// in _lib/track17.ts: that fix makes sure every number eventually gets
// registered with 17TRACK; this sweep is what actually checks on them
// afterwards, so a parcel that's quietly delivered doesn't just sit there
// showing "Shipped" until someone happens to reopen that order.
//
// Same auth pattern as cron-abandoned-reminders.ts / cron-delivery-followup.ts
// -- protected by TRENDLER_AUTOMATION_KEY, meant to be called by an external
// scheduler, no admin session involved.
import { registerTrack17NumbersWithFallbacks } from './_lib/track17'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  TRACK17_API_KEY?: string
  TRENDLER_AUTOMATION_KEY?: string
}

// 17TRACK's gettrackinfo accepts up to 40 numbers per call. MAX_PER_RUN caps
// total work per invocation (a handful of batched API calls plus one D1
// batch) well under Cloudflare Pages Functions' execution limits.
const BATCH_SIZE = 40
const MAX_PER_RUN = 200

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB || !env.TRACK17_API_KEY) return reply({ error: 'Not configured' }, 503)
  if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)

  // Oldest-updated first, so a long backlog works through every order across
  // a few runs rather than the same newest handful every time.
  const rows = await env.ORDERS_DB.prepare(
    `SELECT id, tracking_number FROM orders
     WHERE fulfillment_status = 'fulfilled' AND tracking_number IS NOT NULL AND tracking_number != ''
       AND delivered_at IS NULL AND archived_at IS NULL
     ORDER BY updated_at ASC LIMIT ?`
  ).bind(MAX_PER_RUN).all()
  const orders = (rows.results || []) as Array<{ id: string; tracking_number: string }>
  if (!orders.length) return reply({ ok: true, checked: 0, delivered: 0, reregistered: 0 })

  // Several orders can share one tracking number (rare, but a merged/split
  // shipment can), so key by the number and fan the result out to every
  // order id that uses it.
  const orderIdsByNumber = new Map<string, string[]>()
  for (const o of orders) {
    const n = (o.tracking_number || '').trim()
    if (!/^[A-Za-z0-9-]{5,100}$/.test(n)) continue
    const key = n.toUpperCase()
    if (!orderIdsByNumber.has(key)) orderIdsByNumber.set(key, [])
    orderIdsByNumber.get(key)!.push(o.id)
  }
  const numbers = Array.from(orderIdsByNumber.keys())

  const deliveredAtByNumber = new Map<string, string>()
  const notFound: string[] = []

  for (let i = 0; i < numbers.length; i += BATCH_SIZE) {
    const batch = numbers.slice(i, i + BATCH_SIZE)
    try {
      const response = await fetch('https://api.17track.net/track/v2.4/gettrackinfo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', '17token': env.TRACK17_API_KEY },
        body: JSON.stringify(batch.map((number) => ({ number }))),
      })
      if (!response.ok) { for (const n of batch) notFound.push(n); continue }
      const data: any = await response.json()
      if (data.code !== 0) { for (const n of batch) notFound.push(n); continue }
      const accepted = Array.isArray(data.data?.accepted) ? data.data.accepted : []
      const acceptedNumbers = new Set<string>()
      for (const s of accepted) {
        const num = typeof s?.number === 'string' ? s.number.toUpperCase() : ''
        if (num) acceptedNumbers.add(num)
        const milestones = s?.track_info?.time_metrics?.milestone
        if (!Array.isArray(milestones)) continue
        const delivered = milestones.find((m: any) => m?.key_stage === 'Delivered' && typeof m.time_utc === 'string' && !Number.isNaN(Date.parse(m.time_utc)))
        if (delivered && num) deliveredAtByNumber.set(num, new Date(delivered.time_utc).toISOString())
      }
      // Not in "accepted" at all -- 17TRACK still has no record of this
      // number (shouldn't normally happen once _lib/track17.ts has been
      // live a while, but covers an order whose tracking widget nobody has
      // viewed yet, so it never hit the lazy register path).
      for (const n of batch) if (!acceptedNumbers.has(n)) notFound.push(n)
    } catch {
      // Best-effort per batch -- still try to register these numbers (the
      // most common reason a lookup errors here is that 17TRACK has no
      // record of the number at all, e.g. couldn't auto-detect a carrier
      // for it), then keep going with the rest.
      for (const n of batch) notFound.push(n)
    }
  }

  if (notFound.length) await registerTrack17NumbersWithFallbacks(env, notFound)

  let deliveredCount = 0
  if (deliveredAtByNumber.size) {
    const now = new Date().toISOString()
    const stmts: any[] = []
    for (const [num, atIso] of deliveredAtByNumber) {
      for (const id of orderIdsByNumber.get(num) || []) {
        stmts.push(
          env.ORDERS_DB.prepare('UPDATE orders SET delivered_at = ?, updated_at = ? WHERE id = ? AND delivered_at IS NULL').bind(atIso, now, id)
        )
        stmts.push(
          env.ORDERS_DB
            .prepare('INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)')
            .bind(id, 'tracking_auto_delivered', now, JSON.stringify({ deliveredAt: atIso }))
        )
        deliveredCount++
      }
    }
    if (stmts.length) await env.ORDERS_DB.batch(stmts)
  }

  return reply({ ok: true, checked: numbers.length, delivered: deliveredCount, reregistered: notFound.length })
}
