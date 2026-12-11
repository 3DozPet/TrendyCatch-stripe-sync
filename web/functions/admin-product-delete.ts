// POST /admin-product-delete — removes one product from the catalog.
// Always runs ensureProductsSeeded first: if D1 is still empty (nothing
// has ever been saved from the dashboard), the full static catalog is
// copied in before the one row is removed, so this never silently drops
// back to a static file that still has the "deleted" product in it.

import { hasValidSession } from './_lib/auth'
import { ensureProductsSeeded } from './_lib/products'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; ASSETS?: Fetcher }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Product storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const id = typeof input.id === 'string' ? input.id.trim().slice(0, 100) : ''
  if (!id) return reply({ error: 'Invalid product' }, 400)

  await ensureProductsSeeded(env, request.url)

  const existing = await env.ORDERS_DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first()
  if (!existing) return reply({ error: 'Product not found.' }, 404)

  await env.ORDERS_DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run()
  await logActivity(env, 'robbie@trendycatch.us', 'product_deleted', `product:${id}`)

  return reply({ ok: true })
}
