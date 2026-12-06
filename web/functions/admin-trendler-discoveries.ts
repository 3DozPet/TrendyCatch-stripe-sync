// Trendler — Discover. Candidate products an AI trend search found,
// waiting for a human decision. This endpoint never publishes anything by
// itself and the search job never calls it to approve its own work —
// "insert" (the automation key) only ever creates 'pending' rows; only an
// admin-session "approve" call can turn a row live.
//
// GET     — list discoveries (admin session OR automation key, so the daily
//           search job can check what's already pending/published before
//           proposing more and avoid suggesting the same product twice).
// POST action:
//   "insert"  — automation key only. Adds one or more new 'pending' rows.
//   "approve" — admin session only. Appends the discovery's product object
//               to web/products.json via a GitHub commit (which Cloudflare
//               Pages then auto-deploys from), and marks the row 'published'.
//   "reject"  — admin session only. Marks the row 'rejected' with a reason.
//
// Approving is the one step that touches the live site, so it happens only
// on an explicit admin click here — never automatically from the search job,
// and never as a side effect of "insert".

import { hasValidSession } from './_lib/auth'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  TRENDLER_AUTOMATION_KEY?: string
  GITHUB_TOKEN?: string
  GITHUB_REPO?: string // defaults to 3DozPet/TrendyCatch-stripe-sync below
  GITHUB_BRANCH?: string // defaults to main below
}

const PLATFORMS = ['aliexpress', 'alibaba', 'shein', 'cjdropshipping', 'other']
const PRODUCTS_JSON_PATH = 'web/products.json'

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  return !!(env.ORDERS_KV && (await hasValidSession(request, env.ORDERS_KV)))
}

function slugify(title: string): string {
  return title.toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'product'
}

function rowToDiscovery(r: any) {
  return {
    id: r.id,
    productId: r.product_id,
    title: r.title,
    hook: r.hook,
    bullets: JSON.parse(r.bullets_json || '[]'),
    features: JSON.parse(r.features_json || '[]'),
    faq: JSON.parse(r.faq_json || '[]'),
    images: JSON.parse(r.images_json || '[]'),
    prices: JSON.parse(r.prices_json || '{}'),
    supplierPlatform: r.supplier_platform,
    supplierUrl: r.supplier_product_url,
    sourceNote: r.source_note,
    status: r.status,
    rejectReason: r.reject_reason,
    createdAt: r.created_at,
    publishedAt: r.published_at,
  }
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  const admin = await isAdmin(request, env)
  if (!admin && !hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)

  const url = new URL(request.url)
  const status = clean(url.searchParams.get('status') || '', 20)
  const query = status
    ? env.ORDERS_DB.prepare('SELECT * FROM trendler_discoveries WHERE status = ? ORDER BY created_at DESC LIMIT 200').bind(status)
    : env.ORDERS_DB.prepare('SELECT * FROM trendler_discoveries ORDER BY created_at DESC LIMIT 200')
  const result = await query.all()
  return reply({ discoveries: (result.results || []).map(rowToDiscovery) })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const action = clean(input.action, 20)

  if (action === 'insert') {
    if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)
    const items = Array.isArray(input.items) ? input.items : []
    if (items.length === 0) return reply({ error: 'No items to insert' }, 400)

    const now = new Date().toISOString()
    const inserted: number[] = []
    for (const item of items.slice(0, 20)) {
      const title = clean(item.title, 200)
      const hook = clean(item.hook, 300)
      const platform = clean(item.supplierPlatform, 30)
      const supplierUrl = clean(item.supplierUrl, 1000)
      const bullets = Array.isArray(item.bullets) ? item.bullets.map((b: unknown) => clean(b, 200)).filter(Boolean) : []
      const images = Array.isArray(item.images) ? item.images.map((i: unknown) => clean(i, 1000)).filter(Boolean) : []
      const prices = item.prices && typeof item.prices === 'object' ? item.prices : null

      if (!title || !hook || !PLATFORMS.includes(platform) || !supplierUrl || bullets.length === 0 || images.length === 0 || !prices) continue
      try {
        const parsed = new URL(supplierUrl)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue
      } catch { continue }

      const productId = clean(item.productId, 60) || slugify(title)
      const features = Array.isArray(item.features) ? item.features.slice(0, 6) : []
      const faq = Array.isArray(item.faq) ? item.faq.slice(0, 6) : []
      const sourceNote = clean(item.sourceNote, 500)

      const res = await env.ORDERS_DB.prepare(
        `INSERT INTO trendler_discoveries
           (product_id, title, hook, bullets_json, features_json, faq_json, images_json, prices_json,
            supplier_platform, supplier_product_url, source_note, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      ).bind(
        productId, title, hook, JSON.stringify(bullets), JSON.stringify(features), JSON.stringify(faq),
        JSON.stringify(images), JSON.stringify(prices), platform, supplierUrl, sourceNote || null, now, now,
      ).run()
      if (res.meta?.last_row_id) inserted.push(res.meta.last_row_id as number)
    }
    return reply({ ok: true, insertedCount: inserted.length, insertedIds: inserted })
  }

  // Everything past this point changes a human decision — admin session only.
  if (!(await isAdmin(request, env))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  const id = Number(input.id)
  if (!Number.isInteger(id) || id <= 0) return reply({ error: 'Invalid discovery id' }, 400)

  if (action === 'reject') {
    const reason = clean(input.reason, 500)
    const now = new Date().toISOString()
    await env.ORDERS_DB.prepare(
      `UPDATE trendler_discoveries SET status = 'rejected', reject_reason = ?, updated_at = ? WHERE id = ? AND status = 'pending'`
    ).bind(reason || null, now, id).run()
    return reply({ ok: true })
  }

  if (action === 'approve') {
    const row: any = await env.ORDERS_DB.prepare('SELECT * FROM trendler_discoveries WHERE id = ?').bind(id).first()
    if (!row) return reply({ error: 'Discovery not found' }, 404)
    if (row.status !== 'pending') return reply({ error: `Already ${row.status}` }, 409)
    if (!env.GITHUB_TOKEN) return reply({ error: 'GITHUB_TOKEN is not configured — see web/README.md' }, 503)

    const repo = env.GITHUB_REPO || '3DozPet/TrendyCatch-stripe-sync'
    const branch = env.GITHUB_BRANCH || 'main'
    const ghHeaders = {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'trendycatch-trendler',
    }

    try {
      const getRes = await fetch(
        `https://api.github.com/repos/${repo}/contents/${PRODUCTS_JSON_PATH}?ref=${branch}`,
        { headers: ghHeaders },
      )
      if (!getRes.ok) return reply({ error: `Could not read products.json from GitHub (${getRes.status})` }, 502)
      const fileData: any = await getRes.json()
      const currentJson = decodeBase64Utf8(fileData.content)
      const products = JSON.parse(currentJson)
      if (!Array.isArray(products)) return reply({ error: 'products.json is not a JSON array' }, 500)

      let productId = row.product_id
      if (products.some((p: any) => p.id === productId)) {
        productId = `${productId}-${id}`
      }

      const newProduct = {
        id: productId,
        title: row.title,
        hook: row.hook,
        images: JSON.parse(row.images_json || '[]'),
        variant: '',
        variants: [],
        prices: JSON.parse(row.prices_json || '{}'),
        detail: {
          eyebrow: 'TRENDING NOW',
          bullets: JSON.parse(row.bullets_json || '[]'),
          features: JSON.parse(row.features_json || '[]'),
          faq: JSON.parse(row.faq_json || '[]'),
        },
      }
      products.push(newProduct)

      const newContent = encodeBase64Utf8(JSON.stringify(products, null, 2) + '\n')
      const putRes = await fetch(
        `https://api.github.com/repos/${repo}/contents/${PRODUCTS_JSON_PATH}`,
        {
          method: 'PUT',
          headers: { ...ghHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: `Trendler: add "${row.title}"`,
            content: newContent,
            sha: fileData.sha,
            branch,
          }),
        },
      )
      if (!putRes.ok) {
        const errBody = await putRes.text()
        return reply({ error: `Could not commit products.json (${putRes.status}): ${errBody.slice(0, 300)}` }, 502)
      }

      const now = new Date().toISOString()
      await env.ORDERS_DB.prepare(
        `UPDATE trendler_discoveries SET status = 'published', published_at = ?, updated_at = ? WHERE id = ?`
      ).bind(now, now, id).run()

      // Carry the discovery's own supplier link over to the supplier_mappings
      // table, so it shows up under "Supplier links" / the fulfilment queue
      // without the admin having to re-enter it by hand.
      await env.ORDERS_DB.prepare(
        `INSERT INTO supplier_mappings (product_id, variant_label, supplier_platform, supplier_product_url, note, active, created_at, updated_at)
         VALUES (?, '', ?, ?, ?, 1, ?, ?)
         ON CONFLICT (product_id, variant_label) DO UPDATE SET
           supplier_platform = excluded.supplier_platform,
           supplier_product_url = excluded.supplier_product_url,
           note = excluded.note,
           active = 1,
           updated_at = excluded.updated_at`
      ).bind(productId, row.supplier_platform, row.supplier_product_url, row.source_note || null, now, now).run()

      return reply({ ok: true, productId, note: 'Pushed to GitHub — Cloudflare Pages will auto-deploy it live within a minute or two.' })
    } catch (e: any) {
      return reply({ error: `Publish failed: ${String(e?.message || e)}` }, 500)
    }
  }

  return reply({ error: 'Unknown action' }, 400)
}

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\n/g, ''))
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new TextDecoder('utf-8').decode(bytes)
}

function encodeBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}
