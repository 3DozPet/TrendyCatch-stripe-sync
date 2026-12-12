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
const CORE_KEYS = new Set(['id', 'title', 'hook', 'images', 'video', 'variant', 'variants', 'prices', 'compareAt', 'hidden', 'seo', 'barcode', 'stock', 'sku'])

// A valid, scannable EAN-13 under GS1's 200-299 "restricted circulation /
// internal use" prefix range -- not a registered retail GTIN (that needs an
// actual purchased GS1 company prefix), but any barcode scanner reads it
// fine, which is all a warehouse/fulfilment label needs. Mirrors the
// client-side generator in admin.html's "Generate" button, as a fallback
// for whenever a product is saved with no barcode at all (so every product
// always ends up with one, not just the ones created through the modal).
function generateBarcode(): string {
  let body = '20'
  for (let i = 0; i < 10; i++) body += Math.floor(Math.random() * 10)
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3)
  const check = (10 - (sum % 10)) % 10
  return body + String(check)
}

function slugify(title: string): string {
  return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'product'
}

// A readable, assigned-automatically SKU -- "TC-RAZOR-HOLDER-4821" style --
// so every product gets one without anyone having to type it in. Not
// guaranteed globally unique (no DB round-trip to check), but the random
// suffix makes a collision practically impossible, and it's never used as
// a lookup key (the product's own id already is) -- it's a label for
// warehouse/fulfilment use, same role as the barcode.
function generateSku(title: string, id: string): string {
  const base = (title ? slugify(title) : id).toUpperCase().replace(/-/g, '').slice(0, 14)
  const suffix = String(Math.floor(1000 + Math.random() * 9000))
  return `TC-${base}-${suffix}`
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

// Any uncaught exception here (a D1 error, a bad binding, etc.) comes back
// as a clean JSON error instead of Cloudflare's generic "Worker threw
// exception" page, so a future failure shows up as a readable message in
// the dashboard/network tab rather than a dead end. No stack trace in the
// response -- just the error's own message.
export const onRequestPost: PagesFunction<Env> = async (context) => {
  try {
    return await handlePost(context)
  } catch (err: any) {
    return reply({ error: 'Unexpected server error', detail: String((err && err.message) || err) }, 500)
  }
}

async function handlePost({ request, env }: { request: Request; env: Env }): Promise<Response> {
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

  // Digits only -- a barcode is numeric whether it's one we generated or a
  // real UPC/EAN the supplier gave. Anything shorter than 6 digits isn't a
  // real barcode, so it's rejected rather than silently saved as one.
  const barcodeDigits = typeof input.barcode === 'string' ? input.barcode.replace(/[^0-9]/g, '').slice(0, 14) : ''
  if (barcodeDigits && barcodeDigits.length < 6) return reply({ error: 'Barcode looks too short -- leave it blank to auto-generate one instead.' }, 400)

  // A quantity on hand, or no stock tracking at all for this product (blank).
  // Unlike barcode/SKU, the modal always shows the current value, so there's
  // no "leave blank to keep what's there" ambiguity -- blank here always
  // means "not tracking a count."
  let stock: number | null = null
  if (typeof input.stock === 'string' && input.stock.trim() !== '') {
    const n = Number(input.stock)
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) return reply({ error: 'Stock must be a whole number, 0 or more.' }, 400)
    stock = n
  } else if (typeof input.stock === 'number' && Number.isFinite(input.stock)) {
    if (input.stock < 0 || !Number.isInteger(input.stock)) return reply({ error: 'Stock must be a whole number, 0 or more.' }, 400)
    stock = input.stock
  }

  const hidden = input.hidden === true

  let seo: { title?: string; description?: string } | undefined
  if (input.seo && typeof input.seo === 'object') {
    const seoTitle = typeof input.seo.title === 'string' ? input.seo.title.trim().slice(0, 70) : ''
    const seoDesc = typeof input.seo.description === 'string' ? input.seo.description.trim().slice(0, 320) : ''
    if (seoTitle || seoDesc) seo = { ...(seoTitle ? { title: seoTitle } : {}), ...(seoDesc ? { description: seoDesc } : {}) }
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

  // A blank barcode always gets one -- either the auto-generated fallback
  // (new product, or an existing one that's never had one saved) or, when
  // editing a product that already has one, whatever's already on file, so
  // leaving the field untouched in the modal never silently reassigns it.
  // SKU is never sent by the client at all -- same carry-forward-or-assign
  // rule, just with no manual override.
  let barcode = barcodeDigits
  let sku = ''
  if (!isNew) {
    const existingRow = await env.ORDERS_DB.prepare('SELECT data_json FROM products WHERE id = ?').bind(id).first()
    if (existingRow) {
      try {
        const existingProduct = JSON.parse((existingRow as any).data_json)
        if (!barcode && typeof existingProduct.barcode === 'string' && existingProduct.barcode) barcode = existingProduct.barcode
        if (typeof existingProduct.sku === 'string' && existingProduct.sku) sku = existingProduct.sku
      } catch {}
    }
  }
  if (!barcode) barcode = generateBarcode()
  if (!sku) sku = generateSku(title, id)

  const product: Record<string, unknown> = { id, title, hook, images: cleanImages, variant, prices, barcode, sku, ...extra }
  if (video) product.video = video
  if (compareAt) product.compareAt = compareAt
  if (variants && variants.length) product.variants = variants
  if (hidden) product.hidden = true
  if (seo) product.seo = seo
  if (stock != null) product.stock = stock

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
