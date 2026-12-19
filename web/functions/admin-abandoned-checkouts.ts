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
// Every expired session is returned here, with or without customer_details --
// the shopper wants to see who left a cart at all, not just the ones Stripe
// happened to capture an email for. See send-abandoned-reminder.ts for the
// email-identified ones specifically.
//
// Stripe never populates customer_details for a session that never
// completed (confirmed by hand against production: null on every real
// abandoned session, list endpoint or single-session fetch alike), so the
// only emails this view can ever show come from our own
// abandoned_checkout_contacts table -- recorded at checkout-creation time
// by create-checkout.ts, from a signed-in customer's own session or the
// storefront's "keep my cart" prompt. See migrations/0016.
import { hasValidSession } from './_lib/auth'
import { listAbandonedCheckoutSessions } from './_lib/stripe-orders'
import { queryInChunks } from './_lib/d1-batch'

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
  const showArchived = new URL(request.url).searchParams.get('showArchived') === '1'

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

  // Backfill emails from our own abandoned_checkout_contacts table (see the
  // comment above) for every session -- customer_details.email is used
  // first when Stripe does happen to have it, so this never overrides real
  // Stripe data, only fills the gap where there is none.
  const contactEmailBySession = new Map<string, string>()
  if (env.ORDERS_DB && raw.length) {
    try {
      const rows = await queryInChunks<{ session_id: string; email: string }>(
        env.ORDERS_DB, raw.map((s) => s.id),
        (placeholders) => `SELECT session_id, email FROM abandoned_checkout_contacts WHERE session_id IN (${placeholders})`,
      )
      for (const row of rows) {
        if (row.session_id && row.email) contactEmailBySession.set(String(row.session_id), String(row.email).toLowerCase())
      }
    } catch (error) {
      failures.push(`Contact-email lookup failed: ${(error as Error).message}`)
    }
  }
  const emailFor = (s: any): string | null =>
    (s.customer_details?.email || '').toLowerCase() || contactEmailBySession.get(s.id) || null

  // Build email -> [paid order created_at (ms)] so each abandoned checkout
  // can be checked against this store's own order history.
  const recoveredByEmail = new Map<string, number[]>()
  const emails = Array.from(new Set(raw.map((s) => emailFor(s)).filter((e): e is string => !!e)))
  if (env.ORDERS_DB && emails.length) {
    try {
      const rows = await queryInChunks<{ customer_email: string; created_at: string }>(
        env.ORDERS_DB, emails,
        (placeholders) => `SELECT customer_email, created_at FROM orders WHERE payment_status = 'paid' AND customer_email IN (${placeholders})`,
      )
      for (const row of rows) {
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

  // Archive/Delete status (migration 0025) -- a local flag per Stripe
  // session id, since these rows have no other local record of their own.
  // 'deleted' is always dropped from the list; 'archived' is dropped too
  // unless the "Show archived" toggle is on, same as Order history.
  const statusBySession = new Map<string, string>()
  if (env.ORDERS_DB && raw.length) {
    try {
      const rows = await queryInChunks<{ session_id: string; status: string }>(
        env.ORDERS_DB, raw.map((s) => s.id),
        (placeholders) => `SELECT session_id, status FROM abandoned_checkout_status WHERE session_id IN (${placeholders})`,
      )
      for (const row of rows) statusBySession.set(row.session_id, row.status)
    } catch (error) {
      // abandoned_checkout_status may not exist yet if migration 0025 hasn't
      // been applied -- fail open (nothing hidden) rather than error the
      // whole panel out, same as every other best-effort lookup above.
      failures.push(`Archive/delete status lookup failed: ${(error as Error).message}`)
    }
  }

  const checkouts = raw
    .filter((s) => {
      const status = statusBySession.get(s.id)
      if (status === 'deleted') return false
      if (status === 'archived' && !showArchived) return false
      return true
    })
    .sort((a, b) => Number(b.created || 0) - Number(a.created || 0))
    .slice(0, 200)
    .map((s) => {
      const email = emailFor(s)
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
        status: statusBySession.get(s.id) || null,
      }
    })

  return reply({ checkouts, truncated, failures: failures.slice(0, 20) })
}
