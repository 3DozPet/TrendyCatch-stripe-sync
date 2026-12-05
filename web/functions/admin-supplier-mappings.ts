// Trendler — supplier link manager.
// GET: list every mapping (product_id + variant label -> a supplier's
//      product URL), newest first.
// POST: create or update a mapping (upsert on product_id + variant_label).
// DELETE: remove one mapping by id.
//
// A mapping is just a stored link plus which platform it's on. Saving one
// here never places an order, charges a card, or sends customer data
// anywhere — it only changes what the /admin-supplier-queue dashboard shows
// next to a matching order item.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const PLATFORMS = ['aliexpress', 'alibaba', 'shein', 'temu', 'cjdropshipping', 'eprolo', 'other']

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const result = await env.ORDERS_DB.prepare(
    `SELECT id, product_id, variant_label, supplier_platform, supplier_product_url, note, active, created_at, updated_at
     FROM supplier_mappings ORDER BY product_id ASC, variant_label ASC`
  ).all()
  return reply({ mappings: result.results || [] })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const productId = clean(input.productId, 200)
  const variantLabel = clean(input.variantLabel, 300)
  const platform = clean(input.platform, 50)
  const url = clean(input.supplierUrl, 1000)
  const note = clean(input.note, 500)

  if (!productId) return reply({ error: 'Pick a product' }, 400)
  if (!PLATFORMS.includes(platform)) return reply({ error: 'Invalid platform' }, 400)
  if (!url) return reply({ error: 'Paste the supplier product link' }, 400)
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error()
  } catch {
    return reply({ error: 'Supplier link must be a valid URL' }, 400)
  }

  const now = new Date().toISOString()
  await env.ORDERS_DB.prepare(
    `INSERT INTO supplier_mappings (product_id, variant_label, supplier_platform, supplier_product_url, note, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (product_id, variant_label) DO UPDATE SET
       supplier_platform = excluded.supplier_platform,
       supplier_product_url = excluded.supplier_product_url,
       note = excluded.note,
       active = 1,
       updated_at = excluded.updated_at`
  ).bind(productId, variantLabel, platform, url, note || null, now, now).run()

  return reply({ ok: true })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const id = Number(input.id)
  if (!Number.isInteger(id) || id <= 0) return reply({ error: 'Invalid mapping id' }, 400)

  await env.ORDERS_DB.prepare('DELETE FROM supplier_mappings WHERE id = ?').bind(id).run()
  return reply({ ok: true })
}
