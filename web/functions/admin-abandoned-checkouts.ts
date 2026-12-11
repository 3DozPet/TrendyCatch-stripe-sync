// GET /admin-abandoned-checkouts
//
// Feeds the "Abandoned checkouts" panel on /admin.html — the TrendyCatch
// equivalent of Shopify's Orders > Abandoned checkouts page. TrendyCatch has
// no Shopify checkout of its own; every abandoned checkout here is a Stripe
// Checkout Session that EXPIRED without ever being paid (status: 'expired'),
// across every configured Stripe account.
//
// Each checkout is cross-referenced against this store's own paid orders
// (by customer email) to mark whether the customer went on to complete a
// paid order afterwards — the same "Recovered" / "Not recovered" status
// Shopify shows, computed here instead of relying on a recovery email we
// don't send.
//
// Only sessions that actually have customer_details (i.e. the shopper got
// at least as far as typing an email before leaving) are returned — a
// session with none is unidentifiable and un-reachable, so it's filtered
// out rather than shown as a blank row.
import { hasValidSession } from './_lib/auth'
import { listAbandonedCheckoutSessions } from './_lib/stripe-orders'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

// A customer counts as "recovered" if a paid order with the same email was
// created any time from the abandoned checkout onward, up to 30 days later
// (a small backward buffer absorbs clock skew between Stripe and D1 clocks).
const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const RECOVERY_BACK_BUFFER_MS = 60 * 60 * 1000

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Session storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const accounts: { label: string; key: string }[] = []
  if (env.STRIPE_SECRET_KEY) accounts.push({ label: 'account 1', key: env.STRIPE_SECRET_KEY })
  if (env.STRIPE_SECRET_KEY_2) accounts.push({ label: 'account 2', key: env.STRIPE_SECRET_KEY_2 })
  if (accounts.length === 0) return reply({ error: 'Stripe is not configured' }, 503)

  const raw: any[] = []
  const failures: string[] = []
  let truncated = false
  for (const account of accounts) {
    try {
      const { sessions, truncated: t } = await listAbandonedCheckoutSessions(account.key)
      truncated = truncated || t
      // Tag each session with which Stripe account it came from — the detail
      // and send-reminder endpoints need to know which secret key to use
      // when they look this one session up again.
      for (const s of sessions) raw.push({ ...s, __account: account.label })
    } catch (error) {
      failures.push(`[${account.label}] ${(error as Error).message || 'Stripe request failed'}`)
    }
  }

  // Build email -> [paid order created_at (ms)] so each abandoned checkout
  // can be checked against this store's own order history.
  const recoveredByEmail = new Map<string, number[]>()
  const emails = Array.from(new Set(raw.map((s) => (s.customer_details?.email || '').toLowerCase()).filter(Boolean)))
  if (env.ORDERS_DB && emails.length) {
    try {
      const placeholders = emails.map(() => '?').join(',')
      const rows = await env.ORDERS_DB.prepare(
        `SELECT customer_email, created_at FROM orders WHERE payment_status = 'paid' AND customer_email IN (${placeholders})`,
      ).bind(...emails).all()
      for (const row of (rows.results || []) as any[]) {
        const email = String(row.customer_email || '').toLowerCase()
        if (!email) continue
        const ts = new Date(row.created_at).getTime()
        if (!Number.isFinite(ts)) continue
        const list = recoveredByEmail.get(email) || []
        list.push(ts)
        recoveredByEmail.set(email, list)
      }
    } catch (error) {
      failures.push(`Recovery lookup failed: ${(error as Error).message}`)
    }
  }

  // Only sessions where the customer actually got as far as entering an
  // email count as a usable "abandoned checkout" — without one there's no
  // way to identify who it was or send them a reminder, so a session with
  // no customer_details at all is just noise in this list.
  const checkouts = raw
    .filter((s) => !!s.customer_details?.email)
    .sort((a, b) => Number(b.created || 0) - Number(a.created || 0))
    .slice(0, 200)
    .map((s) => {
      const email = (s.customer_details?.email || '').toLowerCase() || null
      const createdMs = Number(s.created || 0) * 1000
      const paidTimestamps = email ? recoveredByEmail.get(email) || [] : []
      const recovered = paidTimestamps.some((ts) => ts >= createdMs - RECOVERY_BACK_BUFFER_MS && ts <= createdMs + RECOVERY_WINDOW_MS)
      return {
        id: s.id,
        account: s.__account,
        created: s.created || null,
        name: s.customer_details?.name || null,
        email,
        phone: s.customer_details?.phone || null,
        country: s.customer_details?.address?.country || null,
        currency: String(s.currency || '').toUpperCase(),
        amount_total: s.amount_total ?? null,
        recovered,
      }
    })

  return reply({ checkouts, truncated, failures: failures.slice(0, 20) })
}
