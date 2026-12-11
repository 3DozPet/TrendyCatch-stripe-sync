// Products -> Inventory, replicating Shopify's own Inventory page.
//
// On the real 3Doz.pet Shopify store this page shows a flat "50 on hand"
// placeholder for essentially every product/variant -- it isn't tracking
// real supplier stock (that's EPROLO/the dropship suppliers, which don't
// expose a live feed to Shopify), it's a cosmetic "in stock" number so the
// storefront reads as well-stocked. This endpoint reproduces exactly that:
// every product defaults to DEFAULT_QUANTITY unless someone has set an
// override, which is the only thing actually stored in D1.
//
// GET: every product from products.json, merged with any stored override.
// POST: set (or clear, by omitting quantity) one product's override.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const DEFAULT_QUANTITY = 50

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  let products: Array<{ id: string; title: string; images?: string[] }> = []
  try {
    const origin = new URL(request.url).origin
    const res = await fetch(`${origin}/products.json`)
    if (res.ok) products = await res.json()
  } catch {
    // fall through with an empty catalog rather than failing the whole page
  }

  const overrides = await env.ORDERS_DB.prepare('SELECT product_id, quantity, updated_at FROM inventory_overrides').all()
  const overrideMap = new Map<string, { quantity: number; updated_at: string }>()
  for (const row of (overrides.results || []) as any[]) overrideMap.set(row.product_id, { quantity: row.quantity, updated_at: row.updated_at })

  const items = (Array.isArray(products) ? products : []).map((p) => {
    const override = overrideMap.get(p.id)
    return {
      productId: p.id,
      title: p.title || p.id,
      image: Array.isArray(p.images) && p.images[0] ? p.images[0] : null,
      quantity: override ? override.quantity : DEFAULT_QUANTITY,
      isOverride: !!override,
      updatedAt: override ? override.updated_at : null,
    }
  })

  return reply({ items, defaultQuantity: DEFAULT_QUANTITY })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const productId = typeof input.productId === 'string' ? input.productId.trim().slice(0, 200) : ''
  if (!productId) return reply({ error: 'Missing productId' }, 400)

  if (input.quantity === null || input.quantity === undefined || input.quantity === '') {
    // Clear the override -- back to the default placeholder quantity.
    await env.ORDERS_DB.prepare('DELETE FROM inventory_overrides WHERE product_id = ?').bind(productId).run()
    return reply({ ok: true, quantity: DEFAULT_QUANTITY, isOverride: false })
  }

  const quantity = Number(input.quantity)
  if (!Number.isFinite(quantity) || quantity < 0 || quantity > 1000000 || !Number.isInteger(quantity)) {
    return reply({ error: 'Quantity must be a whole number, 0 or more' }, 400)
  }

  const now = new Date().toISOString()
  await env.ORDERS_DB.prepare(
    `INSERT INTO inventory_overrides (product_id, quantity, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (product_id) DO UPDATE SET quantity = excluded.quantity, updated_at = excluded.updated_at`
  ).bind(productId, quantity, now).run()

  return reply({ ok: true, quantity, isOverride: true })
}
