// POST /admin-send-abandoned-reminder  { id, account }
//
// The "Send reminder" button on an abandoned checkout's detail view —
// TrendyCatch's stand-in for Shopify's "Recover abandoned checkout"
// automation, since there's no Shopify Flow here to run it automatically.
// Re-fetches the session fresh (never trusts a client-supplied item list)
// and emails the customer what they left in their cart, from
// support@trendycatch.us via Resend. Records a timestamp in ORDERS_KV
// purely so the dashboard can show "Reminder sent" — sending again is still
// allowed, same as Shopify lets you resend.
import { hasValidSession } from './_lib/auth'
import { fetchFullCheckoutSession } from './_lib/stripe-orders'
import { sendAbandonedReminderEmail, withContactEmailFallback } from './_lib/abandoned-reminder'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
  RESEND_API_KEY?: string
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Session storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const id = typeof input.id === 'string' ? input.id : ''
  const account = typeof input.account === 'string' ? input.account : ''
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

  try {
    const { sentAt } = await sendAbandonedReminderEmail(env as any, session, id)
    return reply({ ok: true, sentAt })
  } catch (error) {
    const message = (error as Error).message || 'Could not send reminder'
    return reply({ error: message }, message.includes('no email on file') ? 400 : message.includes("isn't set up") ? 503 : 502)
  }
}
