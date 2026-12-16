// POST /admin-send-followup — manual trigger for the same "how's everything
// going?" email cron-delivery-followup.ts sends automatically ~7 days after
// an order is marked Delivered. Lets staff send it early (e.g. a customer
// who emailed in and seems happy, or a VIP order) instead of waiting for the
// cron sweep. Mirrors admin-send-confirmation.ts's shape; the one addition
// is requiring delivered_at to be set first, since the "delivered" email
// template assumes the order has already arrived.
//
// sendOrderEmail() itself logs the delivery_followup_sent order_event on a
// successful send — the same event the cron's own idempotency check and the
// Order history list's "Review email" status both read — so a manual send
// here and an automatic one later are indistinguishable to either of those,
// and the cron won't re-send once this has gone out by hand.
import { hasValidSession } from './_lib/auth'
import { sendOrderEmail } from './_lib/order-email'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; RESEND_API_KEY?: string }
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  if (typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(input.id)) return reply({ error: 'Invalid order' }, 400)

  const existing = await env.ORDERS_DB.prepare('SELECT delivered_at FROM orders WHERE id = ?').bind(input.id).first()
  if (!existing) return reply({ error: 'Order not found' }, 404)
  if (!existing.delivered_at) return reply({ error: 'This order isn’t marked Delivered yet' }, 409)

  const result = await sendOrderEmail(env, input.id, 'delivered')
  if (!result.ok) return reply({ error: result.error || 'Unable to send follow-up email' }, 502)
  return reply({ ok: true })
}
