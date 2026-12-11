// POST /admin-manual-order — add one order to Order history / Customers by
// hand, for a payment that never flowed through either Stripe webhook (e.g.
// a payment on a Stripe account that isn't wired into stripe-order-sync.ts /
// stripe-order-sync-2.ts / admin-backfill-stripe.ts). Writes into the exact
// same orders/order_items tables those paths use, so it shows up everywhere
// a normal order does (Order history, Customers, Order map, Trendler).
//
// id is generated here (manual_<timestamp>_<random>) rather than taken from
// Stripe, since there is no Stripe session behind it — orders.id doubles as
// stripe_session_id (UNIQUE) so it still satisfies that constraint without
// colliding with any real Stripe session ID.
import { hasValidSession } from './_lib/auth'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const clean = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const customerName = clean(input.customerName, 200)
  const customerEmail = clean(input.customerEmail, 254).toLowerCase()
  const customerPhone = clean(input.customerPhone, 50)
  const currency = clean(input.currency, 10).toUpperCase()
  const note = clean(input.note, 300)

  if (!customerName) return reply({ error: 'Customer name is required.' }, 400)
  if (!customerEmail || !/^[^\s@<>"'&,;]+@[^\s@<>"'&,;]+\.[^\s@<>"'&,;]+$/.test(customerEmail)) return reply({ error: "That customer email doesn't look right." }, 400)
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return reply({ error: 'Currency must be a 3-letter code, e.g. AUD.' }, 400)

  const shipping = {
    name: clean(input.shippingName, 200) || customerName,
    address: {
      line1: clean(input.addressLine1, 200),
      line2: clean(input.addressLine2, 200) || null,
      city: clean(input.city, 150),
      state: clean(input.region, 150) || null,
      postal_code: clean(input.postalCode, 30) || null,
      country: clean(input.country, 2).toUpperCase(),
    },
  }
  if (!shipping.address.line1 || !shipping.address.city || !shipping.address.country) {
    return reply({ error: 'Shipping address line 1, city and country are required.' }, 400)
  }
  if (!/^[A-Z]{2}$/.test(shipping.address.country)) return reply({ error: 'Country must be a 2-letter code, e.g. CA.' }, 400)

  const items: { title: string; variant: string | null; quantity: number; unitAmountMinor: number }[] = []
  if (!Array.isArray(input.items) || !input.items.length) return reply({ error: 'Add at least one item.' }, 400)
  for (const raw of input.items) {
    const title = clean(raw?.title, 200)
    const variant = clean(raw?.variant, 150) || null
    const quantity = Number(raw?.quantity)
    const unitAmount = Number(raw?.unitAmount)
    if (!title) return reply({ error: 'Every item needs a title.' }, 400)
    if (!Number.isFinite(quantity) || quantity < 1 || !Number.isInteger(quantity)) return reply({ error: `"${title}" needs a whole-number quantity of at least 1.` }, 400)
    if (!Number.isFinite(unitAmount) || unitAmount < 0) return reply({ error: `"${title}" needs a valid unit price.` }, 400)
    items.push({ title, variant, quantity, unitAmountMinor: Math.round(unitAmount * 100) })
  }

  let createdAt = new Date().toISOString()
  if (typeof input.createdAt === 'string' && input.createdAt) {
    const parsed = new Date(input.createdAt)
    if (Number.isNaN(parsed.getTime())) return reply({ error: 'Order date is invalid.' }, 400)
    createdAt = parsed.toISOString()
  }

  const totalMinor = items.reduce((sum, it) => sum + it.unitAmountMinor * it.quantity, 0)
  const now = new Date().toISOString()
  const id = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`

  const stmts = [
    env.ORDERS_DB.prepare(
      `INSERT INTO orders (id, stripe_session_id, created_at, customer_name, customer_email, customer_phone, shipping_name, shipping_address_json, billing_address_json, currency, total_minor, payment_status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, id, createdAt, customerName, customerEmail, customerPhone || null,
      shipping.name, JSON.stringify(shipping.address), JSON.stringify(shipping.address),
      currency, totalMinor, 'paid', now,
    ),
    env.ORDERS_DB.prepare(
      `INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)`
    ).bind(id, 'manual_order_created', now, JSON.stringify({ note: note || undefined })),
  ]
  items.forEach((item, i) => {
    stmts.push(
      env.ORDERS_DB!.prepare(
        `INSERT INTO order_items (order_id, stripe_line_id, product_id, title, variant, quantity, unit_amount_minor, image_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(id, `${id}_item_${i}`, null, item.title, item.variant, item.quantity, item.unitAmountMinor, null)
    )
  })

  try {
    await env.ORDERS_DB.batch(stmts)
  } catch (error) {
    return reply({ error: `Could not save this order: ${(error as Error).message}` }, 500)
  }
  await logActivity(env, 'robbie@trendycatch.us', 'order_created_manually', `order:${id}`, { customerEmail, totalMinor, currency })

  return reply({ ok: true, id })
}
