// POST /admin-order-status — the "rest of the lifecycle" past fulfilment:
// marking an order Delivered, and tracking a Return through Requested ->
// Received -> Refunded. Kept as its own endpoint (rather than folded into
// admin-order-history.ts's existing fulfilment POST) so the existing
// shipping/tracking save path is untouched — this only ever writes to the
// three additive columns from migration 0004 (delivered_at, return_status,
// return_updated_at), never fulfillment_status itself.
//
// Both fields are optional and independent: a request can set delivered,
// returnStatus, both, or neither (which would just be a no-op). Returns can
// happen on a delivered order or one still in transit, so this deliberately
// doesn't require or check fulfillment_status.

import { hasValidSession } from './_lib/auth'
import { sendOrderEmail } from './_lib/order-email'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; RESEND_API_KEY?: string }
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const RETURN_STATUSES = new Set(['requested', 'received', 'refunded'])

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  if (typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.id)) return reply({ error: 'Invalid order' }, 400)

  const existing = await env.ORDERS_DB.prepare('SELECT id, return_status FROM orders WHERE id = ?').bind(input.id).first()
  if (!existing) return reply({ error: 'Order not found' }, 404)

  const now = new Date().toISOString()
  const sets: string[] = []
  const params: Array<string | null> = []
  const eventDetail: Record<string, unknown> = {}

  if ('delivered' in input) {
    if (typeof input.delivered !== 'boolean') return reply({ error: 'delivered must be true or false' }, 400)
    sets.push('delivered_at = ?')
    params.push(input.delivered ? now : null)
    eventDetail.delivered = input.delivered
  }

  // Did this save newly turn the return into "refunded"? Compare against
  // the status before this update so re-saving (e.g. editing something
  // else on an already-refunded order) never re-sends the refund email —
  // only the requested -> refunded / received -> refunded transition does.
  let justRefunded = false
  if ('returnStatus' in input) {
    const value = input.returnStatus
    if (value !== null && !RETURN_STATUSES.has(value)) {
      return reply({ error: "returnStatus must be 'requested', 'received', 'refunded', or null" }, 400)
    }
    sets.push('return_status = ?', 'return_updated_at = ?')
    params.push(value, value ? now : null)
    eventDetail.returnStatus = value
    justRefunded = value === 'refunded' && existing.return_status !== 'refunded'
  }

  if ('archived' in input) {
    if (typeof input.archived !== 'boolean') return reply({ error: 'archived must be true or false' }, 400)
    sets.push('archived_at = ?')
    params.push(input.archived ? now : null)
    eventDetail.archived = input.archived
  }

  // { viewed: true } — just opened this order's detail page. Updates
  // admin_last_viewed_at (which clears its "new activity" dot on the order
  // row) but deliberately isn't logged to order_events or eventDetail:
  // opening the page isn't itself an event, and logging one would
  // immediately re-trip the dot it was just meant to clear.
  if ('viewed' in input) {
    if (input.viewed !== true) return reply({ error: 'viewed must be true' }, 400)
    sets.push('admin_last_viewed_at = ?')
    params.push(now)
  }

  if (!sets.length) return reply({ error: 'Nothing to update' }, 400)

  const hasRealChange = Object.keys(eventDetail).length > 0
  // A pure { viewed: true } ping shouldn't bump updated_at — nothing about
  // the order itself changed, and other things (exports, "changed since X"
  // checks) read updated_at as meaning exactly that.
  const sql = hasRealChange
    ? `UPDATE orders SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`
    : `UPDATE orders SET ${sets.join(', ')} WHERE id = ?`
  const sqlParams = hasRealChange ? [...params, now, input.id] : [...params, input.id]
  const stmts: any[] = [env.ORDERS_DB.prepare(sql).bind(...sqlParams)]
  if (hasRealChange) {
    stmts.push(env.ORDERS_DB.prepare('INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)').bind(input.id, 'order_status_update', now, JSON.stringify(eventDetail)))
  }
  await env.ORDERS_DB.batch(stmts)
  if (hasRealChange) {
    await logActivity(env, 'robbie@trendycatch.us', 'order_status_updated', `order:${input.id}`, eventDetail)
  }

  // Best-effort, same pattern as the shipped email in admin-order-history.ts
  // — a failed/unconfigured send never fails the status save that already
  // succeeded above.
  let email: { sent: boolean; error?: string } = { sent: false }
  if (justRefunded) {
    const result = await sendOrderEmail(env, input.id, 'refunded')
    email = result.ok ? { sent: true } : { sent: false, error: result.skipped ? undefined : result.error }
  }

  return reply({ ok: true, email })
}
