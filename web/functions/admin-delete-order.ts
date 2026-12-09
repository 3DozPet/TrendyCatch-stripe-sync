// POST /admin-delete-order — permanently removes one order and everything
// that references it: its order_items, its order_events, and any
// supplier_order_log rows logged against those items (0009_trendler.sql).
// There is no undo — the dashboard's own confirm() dialog is the only
// safety net, same pattern as the "Remove from Trendler queue" action.
//
// This is a hard delete, not a status change, so it's kept as its own
// endpoint rather than folded into admin-order-history.ts or
// admin-order-status.ts, which only ever update columns on an existing row.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  if (typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.id)) return reply({ error: 'Invalid order' }, 400)

  const existing = await env.ORDERS_DB.prepare('SELECT id FROM orders WHERE id = ?').bind(input.id).first()
  if (!existing) return reply({ error: 'Order not found' }, 404)

  await env.ORDERS_DB.batch([
    env.ORDERS_DB.prepare(
      `DELETE FROM supplier_order_log WHERE order_item_id IN (SELECT id FROM order_items WHERE order_id = ?)`
    ).bind(input.id),
    env.ORDERS_DB.prepare('DELETE FROM order_items WHERE order_id = ?').bind(input.id),
    env.ORDERS_DB.prepare('DELETE FROM order_events WHERE order_id = ?').bind(input.id),
    env.ORDERS_DB.prepare('DELETE FROM orders WHERE id = ?').bind(input.id),
  ])

  return reply({ ok: true })
}
