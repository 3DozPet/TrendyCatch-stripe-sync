// Products -> Collections, replicating Shopify's own Collections page.
//
// 3Doz.pet's real Collections are "smart" (rule-based, e.g. "Type is equal
// to Dog Food"), because Shopify products there carry a Type/tags field to
// filter on. TrendyCatch's catalog (web/products.json) has no such field —
// it's just id/title/images/prices — so there's nothing to build automatic
// rules from. These are manually curated collections instead: a title plus
// an ordered list of product ids, closer to Shopify's "manual" collection
// type (also a real, supported option there, just not what 3Doz.pet uses).
//
// GET: list every collection with its product count.
// GET ?id=<id>: one collection's full product id list, in order.
// POST: create or update a collection (title, description, ordered product ids).
// DELETE ?id=<id>: remove a collection (its collection_products rows cascade).

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'collection'
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const url = new URL(request.url)
  const id = url.searchParams.get('id')

  if (id) {
    const collection = await env.ORDERS_DB.prepare(
      'SELECT id, title, description, created_at, updated_at FROM collections WHERE id = ?'
    ).bind(id).first()
    if (!collection) return reply({ error: 'Collection not found' }, 404)
    const products = await env.ORDERS_DB.prepare(
      'SELECT product_id FROM collection_products WHERE collection_id = ? ORDER BY position ASC'
    ).bind(id).all()
    return reply({ collection, productIds: (products.results || []).map((r: any) => r.product_id) })
  }

  const collections = await env.ORDERS_DB.prepare(
    `SELECT c.id, c.title, c.description, c.created_at, c.updated_at,
            (SELECT COUNT(*) FROM collection_products cp WHERE cp.collection_id = c.id) AS product_count
     FROM collections c ORDER BY c.title ASC`
  ).all()
  return reply({ collections: collections.results || [] })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const title = clean(input.title, 150)
  if (!title) return reply({ error: 'Give the collection a title' }, 400)
  const description = clean(input.description, 1000)
  const productIds: string[] = Array.isArray(input.productIds)
    ? input.productIds.filter((p: unknown) => typeof p === 'string' && p.length > 0 && p.length <= 200).slice(0, 500)
    : []

  const now = new Date().toISOString()
  let id = clean(input.id, 100)

  if (id) {
    const existing = await env.ORDERS_DB.prepare('SELECT id FROM collections WHERE id = ?').bind(id).first()
    if (!existing) return reply({ error: 'Collection not found' }, 404)
    await env.ORDERS_DB.prepare('UPDATE collections SET title = ?, description = ?, updated_at = ? WHERE id = ?')
      .bind(title, description || null, now, id).run()
  } else {
    id = slugify(title)
    // Ensure uniqueness if two collections would slugify the same.
    let candidate = id
    let n = 2
    while (await env.ORDERS_DB.prepare('SELECT id FROM collections WHERE id = ?').bind(candidate).first()) {
      candidate = `${id}-${n}`
      n += 1
    }
    id = candidate
    await env.ORDERS_DB.prepare(
      'INSERT INTO collections (id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(id, title, description || null, now, now).run()
  }

  await env.ORDERS_DB.prepare('DELETE FROM collection_products WHERE collection_id = ?').bind(id).run()
  for (let i = 0; i < productIds.length; i++) {
    await env.ORDERS_DB.prepare(
      'INSERT INTO collection_products (collection_id, product_id, position) VALUES (?, ?, ?)'
    ).bind(id, productIds[i], i).run()
  }

  return reply({ ok: true, id })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  const url = new URL(request.url)
  const id = url.searchParams.get('id')
  if (!id) return reply({ error: 'Missing id' }, 400)
  await env.ORDERS_DB.prepare('DELETE FROM collections WHERE id = ?').bind(id).run()
  return reply({ ok: true })
}
