// Products -> Purchase orders, replicating Shopify's own Purchase orders page.
//
// On the real 3Doz.pet store this page has never been used (empty "Manage
// your purchase orders" state) -- it doesn't fit a pure dropship model,
// where Trendler places an order with a supplier per customer order rather
// than buying bulk stock into a warehouse. This is a simple manual log for
// the one case that *can* come up even without a warehouse: placing a bulk
// or sample order directly with a supplier (e.g. ordering extra stock of a
// fast seller from EPROLO to hand-fulfil, or a sample run). No automation,
// no stock-receiving flow into Inventory -- just a record of what was
// ordered, from whom, and whether it's arrived.
//
// GET: list every purchase order, most recent first.
// POST: create a purchase order.
// PATCH: update status (pending -> received/cancelled) and/or note.
// DELETE ?id=<id>: remove one.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

const STATUSES = new Set(['pending', 'received', 'cancelled'])

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const result = await env.ORDERS_DB.prepare(
    `SELECT id, supplier, product_id, product_title, quantity, unit_cost_cents, currency, status, note,
            created_at, updated_at, received_at
     FROM purchase_orders ORDER BY created_at DESC`
  ).all()
  return reply({ purchaseOrders: result.results || [] })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const supplier = clean(input.supplier, 150)
  const productTitle = clean(input.productTitle, 300)
  const productId = clean(input.productId, 200)
  const note = clean(input.note, 1000)
  const quantity = Number(input.quantity)
  const unitCost = input.unitCost === null || input.unitCost === undefined || input.unitCost === ''
    ? null
    : Number(input.unitCost)
  const currency = clean(input.currency, 10).toLowerCase() || 'usd'

  if (!supplier) return reply({ error: 'Supplier is required' }, 400)
  if (!productTitle) return reply({ error: 'Product is required' }, 400)
  if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isInteger(quantity)) {
    return reply({ error: 'Quantity must be a whole number greater than 0' }, 400)
  }
  if (unitCost !== null && (!Number.isFinite(unitCost) || unitCost < 0)) {
    return reply({ error: 'Unit cost must be 0 or more' }, 400)
  }

  const id = `po_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  const now = new Date().toISOString()
  await env.ORDERS_DB.prepare(
    `INSERT INTO purchase_orders
       (id, supplier, product_id, product_title, quantity, unit_cost_cents, currency, status, note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
  ).bind(
    id, supplier, productId || null, productTitle, quantity,
    unitCost !== null ? Math.round(unitCost * 100) : null, currency, note || null, now, now
  ).run()

  return reply({ ok: true, id })
}

export const onRequestPatch: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const id = clean(input.id, 100)
  if (!id) return reply({ error: 'Missing id' }, 400)
  const existing = await env.ORDERS_DB.prepare('SELECT id FROM purchase_orders WHERE id = ?').bind(id).first()
  if (!existing) return reply({ error: 'Purchase order not found' }, 404)

  const now = new Date().toISOString()
  const sets: string[] = ['updated_at = ?']
  const params: Array<string | null> = [now]

  if ('status' in input) {
    const status = clean(input.status, 20)
    if (!STATUSES.has(status)) return reply({ error: 'Invalid status' }, 400)
    sets.push('status = ?')
    params.push(status)
    sets.push('received_at = ?')
    params.push(status === 'received' ? now : null)
  }
  if ('note' in input) {
    sets.push('note = ?')
    params.push(clean(input.note, 1000) || null)
  }

  params.push(id)
  await env.ORDERS_DB.prepare(`UPDATE purchase_orders SET ${sets.join(', ')} WHERE id = ?`).bind(...params).run()
  return reply({ ok: true })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  const url = new URL(request.url)
  const id = url.searchParams.get('id')
  if (!id) return reply({ error: 'Missing id' }, 400)
  await env.ORDERS_DB.prepare('DELETE FROM purchase_orders WHERE id = ?').bind(id).run()
  return reply({ ok: true })
}
