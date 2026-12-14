// Shared by cron-abandoned-reminders.ts (the final, ~24h "expired" sweep)
// and cron-abandoned-reminders-step1.ts (the quick, ~1h "still open" nudge)
// -- both need the exact same answers to "do we actually have an email for
// this session" and "did this person already buy anyway since then", so
// that logic lives here once instead of drifting apart between the two.
import { queryInChunks } from './d1-batch'

// Stripe's list endpoint never has customer_details for an incomplete
// session (confirmed against production), so the only emails either sweep
// can ever find come from our own abandoned_checkout_contacts table --
// batch-fetched once per account's page of sessions rather than one D1
// query per session.
export async function contactEmailsFor(db: D1Database, sessionIds: string[]): Promise<Map<string, string>> {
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

// RECOVERY_WINDOW_MS / RECOVERY_BACK_BUFFER_MS: a paid order counts as
// "this abandoned checkout, recovered" if it lands anywhere from just
// before the cart was abandoned (clock skew / near-simultaneous retry)
// up to 30 days after -- wide enough to catch someone who came back days
// later and bought, without matching an unrelated purchase from months
// earlier by the same email.
const RECOVERY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
const RECOVERY_BACK_BUFFER_MS = 60 * 60 * 1000

export async function alreadyRecovered(db: D1Database, email: string, createdMs: number): Promise<boolean> {
  const row = await db.prepare(
    `SELECT created_at FROM orders WHERE payment_status = 'paid' AND customer_email = ? ORDER BY created_at ASC`,
  ).bind(email).all()
  for (const r of (row.results || []) as any[]) {
    const ts = new Date(r.created_at).getTime()
    if (Number.isFinite(ts) && ts >= createdMs - RECOVERY_BACK_BUFFER_MS && ts <= createdMs + RECOVERY_WINDOW_MS) return true
  }
  return false
}
