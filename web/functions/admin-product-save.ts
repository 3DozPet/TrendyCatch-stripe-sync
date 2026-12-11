// POST /admin-product-save — create or update one product from the
// dashboard's Products panel, writing straight to D1 instead of someone
// hand-editing web/products.json and pushing it through GitHub.
//
// The form only edits a handful of "core" fields (title, hook, images,
// variant text, per-country prices and compare-at prices) — everything
// else an existing product might carry (variants[], detail{}, bundleItems,
// saleTimerHours...) round-trips through the Advanced JSON box untouched,
// so editing a simple product's price never risks mangling a bundle's
// rich content, and a brand-new product can be created with just the core
// fields and no Advanced JSON at all.

import { hasValidSession } from './_lib/auth'
import { ensureProductsSeeded } from './_lib/products'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; ASSETS?: Fetcher }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const CURRENCIES = ['AU', 'NZ', 'US', 'CA', 'EU'] as const
const CORE_KEYS = new Set(['id', 'title', 'hook', 'images', 'video', 'variant', 'variants', 'prices', 'compareAt', 'hidden', 'seo'])

function slugify(title: string): string {
  return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'product'
}

// { AU: 10, NZ: '', US: null, ... } -> { AU: 10, NZ: 10, US: 10, ... },
// filling any blank currency from AU so every product always prices in
// all five, same as every existing entry in products.json. Returns null
// if AU itself is blank (nothing to fill from) or any provided value
// isn't a valid non-negative number.
function normalizeCurrencyMap(input: any): Record<string, number> | null | 'invalid' {
  if (input == null || typeof input !== 'object') return null
  const au = input.AU
  if (au === '' || au === null || au === undefined) {
    // Allowed only when every currency is also blank (an optional map, e.g. compareAt).
    const anyFilled = CURRENCIES.some((c) => input[c] !== '' && input[c] !== null && input[c] !== undefined)
    return anyFilled ? 'invalid' : null
  }
  const auNum = Number(au)
  if (!Number.isFinite(auNum) || auNum < 0) return 'invalid'
  const out: Record<string, number> = {}
  for (const c of CURRENCIES) {
    const raw = input[c]
    if (raw === '' || raw === null || raw === undefined) { out[c] = auNum; continue }
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) return 'invalid'
    out[c] = n
  }
  return out
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Product storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const title = typeof input.title === 'string' ? input.title.trim().slice(0, 200) : ''
  if (!title) return reply({ error: 'Title is required.' }, 400)

  const hook = typeof input.hook === 'string' ? input.hook.trim().slice(0, 500) : ''

  const images = Array.isArray(input.images)
    ? input.images
    : typeof input.images === 'string'
    ? input.images.split('\n')
    : []
  const cleanImages = images.map((u: unknown) => String(u || '').trim()).filter(Boolean).slice(0, 20)
  for (const url of cleanImages) {
    try { if (new URL(url).protocol !== 'https:') return reply({ error: `Image URL must use HTTPS: ${url}` }, 400) }
    catch { return reply({ error: `Not a valid image URL: ${url}` }, 400) }
  }

  const variant = typeof input.variant === 'string' ? input.variant.trim().slice(0, 500) : ''

  let video = typeof input.video === 'string' ? input.video.trim().slice(0, 500) : ''
  if (video) {
    try { if (new URL(video).protocol !== 'https:') return reply({ error: 'Video URL must use HTTPS.' }, 400) }
    catch { return reply({ error: 'Not a valid video URL.' }, 400) }
  }

  const prices = normalizeCurrencyMap(input.prices)
  if (prices === 'invalid' || prices === null) return reply({ error: 'A valid AU price is required (and every other price must be a non-negative number if given).' }, 400)

  const compareAt = normalizeCurrencyMap(input.compareAt)
  if (compareAt === 'invalid') return reply({ error: 'Compare-at prices must be non-negative numbers if given.' }, 400)

  // Variant rows -- one option name (plain "variant" text, e.g. "Color") plus
  // a list of choices, each optionally with its own per-country price and
  // compare-at (same shape every existing variant in products.json already
  // uses). A row with no price at all is fine -- it just has no price
  // override of its own; a row with any price given still needs a valid AU
  // value to fill the rest from, same rule as the top-level price.
  let variants: Array<Record<string, unknown>> | undefined
  if (Array.isArray(input.variants)) {
    variants = []
    for (const raw of input.variants) {
      if (!raw || typeof raw !== 'object') continue
      const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 100) : ''
      if (!label) continue
      const sku = typeof raw.sku === 'string' ? raw.sku.trim().slice(0, 50) : ''
      const vPrices = normalizeCurrencyMap(raw.prices)
      if (vPrices === 'invalid') return reply({ error: `Variant "${label}": a valid AU price is required if any price is given.` }, 400)
      const vCompareAt = normalizeCurrencyMap(raw.compareAt)
      if (vCompareAt === 'invalid') return reply({ error: `Variant "${label}": compare-at prices must be non-negative numbers if given.` }, 400)
      const v: Record<string, unknown> = { label }
      if (sku) v.sku = sku
      if (vPrices) v.prices = vPrices
      if (vCompareAt) v.compareAt = vCompareAt
      variants.push(v)
    }
  }

  const hidden = input.hidden === true

  let seo: { title?: string; description?: string; keywords?: string[] } | undefined
  if (input.seo && typeof input.seo === 'object') {
    const seoTitle = typeof input.seo.title === 'string' ? input.seo.title.trim().slice(0, 70) : ''
    const seoDesc = typeof input.seo.description === 'string' ? input.seo.description.trim().slice(0, 320) : ''
    const seoKeywords = Array.isArray(input.seo.keywords)
      ? input.seo.keywords.map((k: unknown) => String(k || '').trim()).filter(Boolean).slice(0, 15)
      : typeof input.seo.keywords === 'string'
      ? input.seo.keywords.split(',').map((k: string) => k.trim()).filter(Boolean).slice(0, 15)
      : []
    if (seoTitle || seoDesc || seoKeywords.length) {
      seo = { ...(seoTitle ? { title: seoTitle } : {}), ...(seoDesc ? { description: seoDesc } : {}), ...(seoKeywords.length ? { keywords: seoKeywords } : {}) }
    }
  }

  let extra: Record<string, unknown> = {}
  if (typeof input.extraJson === 'string' && input.extraJson.trim()) {
    try {
      const parsed = JSON.parse(input.extraJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
      extra = parsed
    } catch {
      return reply({ error: 'Advanced (JSON) must be a valid JSON object, e.g. {"variants": [...]}.' }, 400)
    }
  }
  for (const key of CORE_KEYS) delete extra[key]

  await ensureProductsSeeded(env, request.url)

  let id = typeof input.id === 'string' ? input.id.trim().slice(0, 100) : ''
  let isNew = false
  if (id) {
    const existing = await env.ORDERS_DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first()
    if (!existing) return reply({ error: 'Product not found.' }, 404)
  } else {
    isNew = true
    const base = slugify(title)
    id = base
    let n = 2
    while (await env.ORDERS_DB.prepare('SELECT id FROM products WHERE id = ?').bind(id).first()) {
      id = `${base}-${n}`; n += 1
    }
  }

  const product: Record<string, unknown> = { id, title, hook, images: cleanImages, variant, prices, ...extra }
  if (video) product.video = video
  if (compareAt) product.compareAt = compareAt
  if (variants && variants.length) product.variants = variants
  if (hidden) product.hidden = true
  if (seo) product.seo = seo

  const now = new Date().toISOString()
  if (isNew) {
    const row = await env.ORDERS_DB.prepare('SELECT COALESCE(MAX(position), -1) AS maxPos FROM products').first()
    const position = Number((row as any)?.maxPos ?? -1) + 1
    await env.ORDERS_DB.prepare('INSERT INTO products (id, data_json, position, updated_at) VALUES (?, ?, ?, ?)')
      .bind(id, JSON.stringify(product), position, now).run()
  } else {
    await env.ORDERS_DB.prepare('UPDATE products SET data_json = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(product), now, id).run()
  }
  await logActivity(env, 'robbie@trendycatch.us', isNew ? 'product_created' : 'product_updated', `product:${id}`, { title })

  return reply({ ok: true, id, product })
}
