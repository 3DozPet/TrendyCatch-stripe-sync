// Trendler — order-fulfilment queue.
// GET: every unfulfilled, non-dismissed order's line items, each matched
//      (where a mapping exists) to its supplier platform + product link,
//      and whether it's already been marked "ordered from supplier".
// POST: mark one order item as ordered from its supplier (just a log entry
//      + note — it does not touch the order's own fulfilment status; use
//      the Order history panel's existing fulfilment form for that once
//      the supplier ships and you have a tracking number).
// DELETE: "Archive" or "Delete" on an order card — both hide the order from
//      this queue only (sets orders.trendler_dismissed, migration 0013; the
//      reason — 'archived' or 'deleted' — is just logged, migration 0014,
//      so a later DB lookup can tell them apart). Neither ever changes the
//      order's fulfilment status, tracking, or anything else — the order
//      stays exactly as-is in Order history / Customers / the order map.
//      There is no "undo" button in the UI; a direct DB fix (see the
//      migration 0013 notes) is the only way back, by design.
//
// This never places an order on a supplier site. It opens the supplier's
// own product page (in a new tab, for a human to check out on) and copies
// the shipping details so you don't have to retype them.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  // Only orders that still need fulfilling — once an order is marked
  // fulfilled/cancelled in Order history, it drops off this queue too.
  const orders = await env.ORDERS_DB.prepare(
    `WITH numbered AS (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS order_number FROM orders)
     SELECT o.id, o.created_at, o.customer_name, o.shipping_name, o.shipping_address_json, o.currency, n.order_number
     FROM orders o JOIN numbered n ON n.id = o.id
     WHERE o.fulfillment_status = 'unfulfilled' AND o.trendler_dismissed = 0
     ORDER BY o.created_at ASC, o.id ASC LIMIT 200`
  ).all()
  const orderRows = orders.results || []
  if (orderRows.length === 0) return reply({ orders: [] })

  const orderIds = orderRows.map((o: any) => o.id)
  const placeholders = orderIds.map(() => '?').join(',')

  const items = await env.ORDERS_DB.prepare(
    `SELECT id, order_id, product_id, title, variant, quantity FROM order_items WHERE order_id IN (${placeholders}) ORDER BY id`
  ).bind(...orderIds).all()
  const itemRows = items.results || []

  const mappings = await env.ORDERS_DB.prepare(
    `SELECT product_id, variant_label, supplier_platform, supplier_product_url, note FROM supplier_mappings WHERE active = 1`
  ).all()
  const mapByKey = new Map<string, any>()
  for (const m of mappings.results || []) {
    mapByKey.set(`${m.product_id}\u0000${(m.variant_label || '').trim()}`, m)
  }

  const itemIds = itemRows.map((i: any) => i.id)
  let logByItemId = new Map<number, any>()
  if (itemIds.length > 0) {
    const logPlaceholders = itemIds.map(() => '?').join(',')
    const log = await env.ORDERS_DB.prepare(
      `SELECT order_item_id, platform, supplier_url, note, placed_at FROM supplier_order_log WHERE order_item_id IN (${logPlaceholders})`
    ).bind(...itemIds).all()
    logByItemId = new Map((log.results || []).map((l: any) => [l.order_item_id, l]))
  }

  const itemsByOrder = new Map<string, any[]>()
  for (const item of itemRows) {
    // order_items.variant already holds the bare variant label verbatim
    // (e.g. "10Pcs 30x34cm"), stored separately from title — see
    // stripe-orders.ts's product?.metadata?.variant binding.
    const variantLabel = (typeof item.variant === 'string' ? item.variant : '').trim()
    const mapping = item.product_id
      ? mapByKey.get(`${item.product_id}\u0000${variantLabel}`) || mapByKey.get(`${item.product_id}\u0000`)
      : undefined
    const log = logByItemId.get(item.id)
    const row = {
      itemId: item.id,
      productId: item.product_id,
      title: item.title,
      variant: item.variant,
      quantity: item.quantity,
      supplierPlatform: mapping?.supplier_platform ?? null,
      supplierUrl: mapping?.supplier_product_url ?? null,
      supplierNote: mapping?.note ?? null,
      ordered: Boolean(log),
      orderedAt: log?.placed_at ?? null,
      orderedNote: log?.note ?? null,
    }
    const list = itemsByOrder.get(item.order_id) || []
    list.push(row)
    itemsByOrder.set(item.order_id, list)
  }

  const orders2 = orderRows.map((o: any) => {
    let address: any = {}
    try { address = o.shipping_address_json ? JSON.parse(o.shipping_address_json) : {} } catch { address = {} }
    return {
      id: o.id,
      orderNumber: o.order_number,
      createdAt: o.created_at,
      customerName: o.shipping_name || o.customer_name || '',
      address,
      items: itemsByOrder.get(o.id) || [],
    }
  })

  return reply({ orders: orders2 })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const itemId = Number(input.itemId)
  if (!Number.isInteger(itemId) || itemId <= 0) return reply({ error: 'Invalid item' }, 400)
  const ordered = Boolean(input.ordered)
  const platform = typeof input.platform === 'string' ? input.platform.trim().slice(0, 50) : ''
  const supplierUrl = typeof input.supplierUrl === 'string' ? input.supplierUrl.trim().slice(0, 1000) : ''
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 500) : ''

  const item = await env.ORDERS_DB.prepare('SELECT id FROM order_items WHERE id = ?').bind(itemId).first()
  if (!item) return reply({ error: 'Order item not found' }, 404)

  if (ordered) {
    const now = new Date().toISOString()
    await env.ORDERS_DB.prepare(
      `INSERT INTO supplier_order_log (order_item_id, platform, supplier_url, note, placed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (order_item_id) DO UPDATE SET platform = excluded.platform, supplier_url = excluded.supplier_url, note = excluded.note, placed_at = excluded.placed_at`
    ).bind(itemId, platform || 'other', supplierUrl || null, note || null, now).run()
  } else {
    await env.ORDERS_DB.prepare('DELETE FROM supplier_order_log WHERE order_item_id = ?').bind(itemId).run()
  }

  return reply({ ok: true })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const orderId = input.orderId
  if (typeof orderId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(orderId)) return reply({ error: 'Invalid order' }, 400)
  const reason = input.reason === 'deleted' ? 'deleted' : 'archived' // 'archived' is the default/fallback — both behave identically, see file header

  const existing = await env.ORDERS_DB.prepare('SELECT id FROM orders WHERE id = ?').bind(orderId).first()
  if (!existing) return reply({ error: 'Order not found' }, 404)

  const now = new Date().toISOString()
  await env.ORDERS_DB.batch([
    env.ORDERS_DB.prepare('UPDATE orders SET trendler_dismissed = 1, trendler_dismiss_reason = ?, updated_at = ? WHERE id = ?').bind(reason, now, orderId),
    env.ORDERS_DB.prepare('INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)').bind(orderId, 'trendler_queue_dismissed', now, JSON.stringify({ reason })),
  ])

  return reply({ ok: true })
}
