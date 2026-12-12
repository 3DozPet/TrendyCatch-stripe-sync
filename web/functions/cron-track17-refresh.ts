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
import { registerTrack17NumbersWithFallbacks, lookupTrack17WithFallbacks } from './_lib/track17'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  TRACK17_API_KEY?: string
  TRENDLER_AUTOMATION_KEY?: string
}

// Caps total work per invocation (a handful of batched API calls plus one D1
// batch) well under Cloudflare Pages Functions' execution limits.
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

  // lookupTrack17WithFallbacks handles the batching itself and already
  // retries every known carrier code for any number the plain auto-detect
  // lookup can't resolve -- the same carrier-ambiguity problem that stops
  // registration also stops a plain lookup from finding an already-
  // registered number's status (confirmed directly on a real stuck order).
  //
  // Delivered detection: track_info.latest_status.status is 17TRACK's own
  // computed top-level status ("Delivered" once it is), with
  // track_info.latest_event carrying that status change's own timestamp --
  // confirmed directly against the live API on 2026-12-12. This sweep used
  // to look for track_info.time_metrics.milestone[].key_stage === 'Delivered',
  // but that field doesn't exist in 17TRACK's real response at all, which
  // means delivered_at was never being set by this path for ANY order, not
  // just carrier-ambiguous ones -- the actual root cause of orders staying
  // stuck showing "Shipped" long after they'd been delivered.
  const found = await lookupTrack17WithFallbacks(env, numbers)
  const deliveredAtByNumber = new Map<string, string>()
  const notFound: string[] = []
  for (const n of numbers) {
    const shipment = found.get(n)
    if (!shipment) { notFound.push(n); continue }
    if (shipment?.track_info?.latest_status?.status !== 'Delivered') continue
    const time = shipment?.track_info?.latest_event?.time_utc || shipment?.track_info?.latest_event?.time_iso
    if (typeof time !== 'string' || Number.isNaN(Date.parse(time))) continue
    deliveredAtByNumber.set(n, new Date(time).toISOString())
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
