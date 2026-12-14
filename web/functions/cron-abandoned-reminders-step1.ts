// POST /cron-abandoned-reminders-step1
//
// The quick, first-touch half of the abandoned-cart sequence: a lighter
// nudge about an hour after a cart's abandoned, well before Stripe's own
// ~24h Checkout Session expiry that cron-abandoned-reminders.ts waits for.
// Deliberately stays on sessions that are still `status: open` (the
// shopper hasn't paid, but Stripe hasn't declared the session dead either)
// rather than waiting for `expired` — that's the whole point of this one.
//
// Protected by TRENDLER_AUTOMATION_KEY, same as the other cron endpoints;
// called on an hourly schedule by .github/workflows/abandoned-reminders-
// step1.yml. Shares the pause switch (store_settings.abandoned_reminders_
// enabled) and the recovered/contact-email logic with the final reminder
// (see _lib/abandoned-shared.ts) but tracks its own "already sent" marker
// (abandoned_reminder_step1:<id> in KV) so a session can get both emails,
// independently, without this one ever double-sending.
import { listOpenAbandonedCandidates, fetchFullCheckoutSession } from './_lib/stripe-orders'
import { sendQuickNudgeEmail, withContactEmailFallback } from './_lib/abandoned-reminder'
import { contactEmailsFor, alreadyRecovered } from './_lib/abandoned-shared'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
  RESEND_API_KEY?: string
  TRENDLER_AUTOMATION_KEY?: string
}

const MAX_PER_RUN = 20
// A session has to be at least this old before it's treated as "probably
// abandoned for now" -- recent enough browsing-elsewhere shouldn't trigger
// an email while the shopper might still come straight back and pay.
const MIN_AGE_MINUTES = 60

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)

  // Same master switch as the final reminder -- one toggle pauses both
  // steps of the sequence together. Missing row / missing table both mean
  // "on", same as cron-abandoned-reminders.ts.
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
      ;({ sessions } = await listOpenAbandonedCandidates(account.key, MIN_AGE_MINUTES))
    } catch (error) {
      failures.push(`[${account.label}] list failed: ${(error as Error).message}`)
      continue
    }
    const contactEmails = await contactEmailsFor(env.ORDERS_DB, sessions.map((s) => s.id))
    for (const s of sessions) {
      if (sent.length >= MAX_PER_RUN) break outer
      const email = (s.customer_details?.email || '').toLowerCase() || contactEmails.get(s.id) || ''
      if (!email) { skipped.noEmail++; continue }
      if (await env.ORDERS_KV.get(`abandoned_reminder_step1:${s.id}`)) { skipped.alreadySent++; continue }
      const createdMs = Number(s.created || 0) * 1000
      if (await alreadyRecovered(env.ORDERS_DB, email, createdMs)) { skipped.recovered++; continue }
      try {
        let full = await fetchFullCheckoutSession(account.key, s.id)
        full = await withContactEmailFallback(env.ORDERS_DB, full, s.id)
        await sendQuickNudgeEmail(env as any, full, s.id)
        sent.push(s.id)
      } catch (error) {
        failures.push(`${s.id}: ${(error as Error).message}`)
      }
    }
  }

  return reply({ sent: sent.length, sentIds: sent, skipped, failures: failures.slice(0, 20) })
}
