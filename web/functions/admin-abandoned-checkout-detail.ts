// GET /admin-abandoned-checkout-detail?id=cs_...&account=account%201
//
// The Abandoned checkouts list (admin-abandoned-checkouts.ts) stays lean —
// just enough per row to render the list. Clicking a row calls this
// endpoint for the full picture: whatever the customer actually typed in
// (name/email/phone/shipping & billing address) and what was in their cart
// (line items with images), the same way Shopify's abandoned-checkout
// detail page shows it. Uses the same expanded single-session fetch
// (fetchFullCheckoutSession) the live order webhook already relies on —
// deliberately NOT the list endpoint, since Stripe's own docs warn that
// deep nested expansions are unreliable on LIST requests specifically.
import { hasValidSession } from './_lib/auth'
import { fetchFullCheckoutSession } from './_lib/stripe-orders'
import { withContactEmailFallback } from './_lib/abandoned-reminder'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Session storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const url = new URL(request.url)
  const id = url.searchParams.get('id') || ''
  const account = url.searchParams.get('account') || ''
  if (!/^[a-zA-Z0-9_]{1,200}$/.test(id)) return reply({ error: 'Invalid checkout id' }, 400)

  const keysByAccount: Record<string, string | undefined> = { 'account 1': env.STRIPE_SECRET_KEY, 'account 2': env.STRIPE_SECRET_KEY_2 }
  const key = keysByAccount[account]
  if (!key) return reply({ error: 'Unknown Stripe account for this checkout' }, 400)

  let session: any
  try {
    session = await fetchFullCheckoutSession(key, id)
    session = await withContactEmailFallback(env.ORDERS_DB, session, id)
  } catch (error) {
    return reply({ error: (error as Error).message || 'Could not reach Stripe' }, 502)
  }

  const customer = session.customer_details ?? {}
  // Newer Checkout Sessions nest shipping under collected_information; older
  // ones (and the webhook's own handling) fall back to the flat field — same
  // either/or already used in recordOrderHistory for paid orders.
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details ?? null
  const items = Array.isArray(session.line_items?.data)
    ? session.line_items.data.map((item: any) => {
        const product = typeof item.price?.product === 'object' ? item.price.product : null
        const imageUrl = Array.isArray(product?.images) && typeof product.images[0] === 'string' ? product.images[0] : null
        return {
          title: product?.name || item.description || 'Item',
          variant: product?.metadata?.variant || session.metadata?.variant || null,
          quantity: item.quantity ?? 1,
          unitAmountMinor: item.price?.unit_amount ?? null,
          imageUrl,
          productId: product?.metadata?.product_id || session.metadata?.product_id || null,
        }
      })
    : []

  const reminderSentAt = await env.ORDERS_KV.get(`abandoned_reminder:${id}`)

  return reply({
    id: session.id,
    created: session.created || null,
    currency: String(session.currency || '').toUpperCase(),
    amountTotal: session.amount_total ?? null,
    customer: {
      name: customer.name || null,
      email: customer.email || null,
      phone: customer.phone || null,
      address: customer.address || null,
    },
    shipping: shipping ? { name: shipping.name || null, address: shipping.address || null } : null,
    items,
    reminderSentAt: reminderSentAt || null,
  })
}
