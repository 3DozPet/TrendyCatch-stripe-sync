// GET /admin-abandoned-reminder-preview?id=...&account=...
//
// Lets the admin see exactly what the "Send reminder" button (and the
// automated sweep) actually emails the customer, before -- or instead of --
// sending it. Re-fetches the same full session admin-send-abandoned-reminder
// uses and runs it through the identical buildReminderEmailHtml, so this is
// a byte-for-byte preview of the real email, not a mockup. Read-only: no
// email is sent and no KV marker is written.
import { hasValidSession } from './_lib/auth'
import { fetchFullCheckoutSession } from './_lib/stripe-orders'
import { buildReminderEmailHtml, withContactEmailFallback } from './_lib/abandoned-reminder'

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

  const email = session.customer_details?.email || null
  const html = buildReminderEmailHtml(session)
  return reply({
    to: email,
    subject: 'Still in your cart at TrendyCatch',
    from: 'TrendyCatch <support@trendycatch.us>',
    html,
  })
}
