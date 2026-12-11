// POST /cron-abandoned-reminders
//
// Automatically emails every newly-abandoned, email-identified checkout —
// no admin click needed. This is the automated version of the "Send
// reminder" button on the Abandoned checkouts detail view: same email,
// same KV "already sent" marker, just triggered on a schedule instead of by
// hand. Protected by TRENDLER_AUTOMATION_KEY (the same automation secret
// already used for the Trendler poller) rather than an admin session,
// because nobody is logged in when this runs — it's meant to be called
// periodically by an external scheduler (a GitHub Actions cron workflow is
// the simplest: see .github/workflows/abandoned-reminders.yml).
//
// Timing: a Stripe Checkout Session only reaches status 'expired' ~24 hours
// after it was created (Stripe's default), so a reminder goes out about a
// day after the cart was abandoned, not within the first hour or two like a
// typical "flash" abandoned-cart email. Sending sooner would mean emailing
// people whose session is still 'open' and might still complete normally --
// a bigger, riskier change than this one, so it's left for later if wanted.
//
// For each configured Stripe account: lists expired sessions, skips ones
// with no email, ones already reminded (abandoned_reminder:<id> in KV), and
// ones the customer already placed a paid order for since (so nobody gets
// "you left this in your cart" after they already bought it) -- then sends
// the same email the manual button sends, for everything left, up to
// MAX_PER_RUN per call so one run can't blow through Resend's rate limit or
// Cloudflare's per-request time limit.
import { listAbandonedCheckoutSessions, fetchFullCheckoutSession } from './_lib/stripe-orders'
import { sendAbandonedReminderEmail, withContactEmailFallback } from './_lib/abandoned-reminder'
import { queryInChunks } from './_lib/d1-batch'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
  RESEND_API_KEY?: string
  TRENDLER_AUTOMATION_KEY?: string
}

const MAX_PER_RUN = 20
const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const RECOVERY_BACK_BUFFER_MS = 60 * 60 * 1000

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

// Stripe's list endpoint never has customer_details for these (confirmed
// against production), so the only emails a run can ever find come from
// our own abandoned_checkout_contacts table -- batch-fetched once per
// account's page of sessions rather than one D1 query per session.
async function contactEmailsFor(db: D1Database, sessionIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  if (!sessionIds.length) return map
  const rows = await queryInChunks<{ session_id: string; email: string }>(
    db, sessionIds,
    (placeholders) => `SELECT session_id, email FROM abandoned_checkout_contacts WHERE session_id IN (${placeholders})`,
  )
  for (const row of rows) {
    if (row.session_id && row.email) map.set(String(row.session_id), String(row.email).toLowerCase())
  }
  return map
}

async function alreadyRecovered(db: D1Database, email: string, createdMs: number): Promise<boolean> {
  const row = await db.prepare(
    `SELECT created_at FROM orders WHERE payment_status = 'paid' AND customer_email = ? ORDER BY created_at ASC`,
  ).bind(email).all()
  for (const r of (row.results || []) as any[]) {
    const ts = new Date(r.created_at).getTime()
    if (Number.isFinite(ts) && ts >= createdMs - RECOVERY_BACK_BUFFER_MS && ts <= createdMs + RECOVERY_WINDOW_MS) return true
  }
  return false
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)

  // Settings panel master switch (store_settings.abandoned_reminders_enabled,
  // default on) -- lets the dashboard pause these emails without touching the
  // scheduler itself. Missing row / missing table both mean "on" (the
  // feature's original always-on behavior), so this is safe before the
  // 0017 migration has even run.
  try {
    const row = await env.ORDERS_DB.prepare('SELECT value FROM store_settings WHERE key = ?')
      .bind('abandoned_reminders_enabled').first()
    if (row && (row as any).value === 'false') return reply({ ok: true, sent: [], skipped: {}, note: 'Paused from Settings' })
  } catch {
    // table not migrated yet -- fall through, feature stays on
  }

  const accounts: { label: string; key: string }[] = []
  if (env.STRIPE_SECRET_KEY) accounts.push({ label: 'account 1', key: env.STRIPE_SECRET_KEY })
  if (env.STRIPE_SECRET_KEY_2) accounts.push({ label: 'account 2', key: env.STRIPE_SECRET_KEY_2 })
  if (accounts.length === 0) return reply({ error: 'Stripe is not configured' }, 503)

  const sent: string[] = []
  const skipped = { noEmail: 0, alreadySent: 0, recovered: 0 }
  const failures: string[] = []

  outer: for (const account of accounts) {
    let sessions: any[] = []
    try {
      ;({ sessions } = await listAbandonedCheckoutSessions(account.key))
    } catch (error) {
      failures.push(`[${account.label}] list failed: ${(error as Error).message}`)
      continue
    }
    const contactEmails = await contactEmailsFor(env.ORDERS_DB, sessions.map((s) => s.id))
    for (const s of sessions) {
      if (sent.length >= MAX_PER_RUN) break outer
      const email = (s.customer_details?.email || '').toLowerCase() || contactEmails.get(s.id) || ''
      if (!email) { skipped.noEmail++; continue }
      if (await env.ORDERS_KV.get(`abandoned_reminder:${s.id}`)) { skipped.alreadySent++; continue }
      const createdMs = Number(s.created || 0) * 1000
      if (await alreadyRecovered(env.ORDERS_DB, email, createdMs)) { skipped.recovered++; continue }
      try {
        let full = await fetchFullCheckoutSession(account.key, s.id)
        full = await withContactEmailFallback(env.ORDERS_DB, full, s.id)
        await sendAbandonedReminderEmail(env as any, full, s.id)
        sent.push(s.id)
      } catch (error) {
        failures.push(`${s.id}: ${(error as Error).message}`)
      }
    }
  }

  return reply({ sent: sent.length, sentIds: sent, skipped, failures: failures.slice(0, 20) })
}
