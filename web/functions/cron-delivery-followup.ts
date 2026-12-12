// POST /cron-delivery-followup
//
// Automatically emails every order a few days after it was marked
// Delivered, asking how everything went and inviting a reply if something's
// wrong — no admin click needed. Same shape as cron-abandoned-reminders.ts:
// protected by the same TRENDLER_AUTOMATION_KEY (nobody is logged in when
// this runs), meant to be called periodically by an external scheduler
// (.github/workflows/delivery-followup.yml), and idempotent via an
// order_events marker rather than a new column.
//
// Timing: FOLLOWUP_DAYS after delivered_at, not immediately on "Mark
// delivered" — the point is to catch a problem (missing/damaged/wrong
// item) once the customer's actually had a few days to open and use it,
// not to email them the moment the admin ticks a box.
//
// Skips: no delivered_at yet (not marked delivered), not enough days
// elapsed, already sent (delivery_followup_sent event already logged), and
// any order with an open or completed return (return_status set) — asking
// "how's it going?" mid-return, or right after a refund, is tone-deaf.
import { sendOrderEmail } from './_lib/order-email'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  RESEND_API_KEY?: string
  TRENDLER_AUTOMATION_KEY?: string
}

const MAX_PER_RUN = 20
const FOLLOWUP_DAYS = 5

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)

  // Settings panel master switch (store_settings.delivery_followup_enabled,
  // default on) — same pattern as abandoned_reminders_enabled. Missing row
  // / missing table both mean "on", so this is safe before that migration
  // (none needed here) or before the setting's ever been touched.
  try {
    const row = await env.ORDERS_DB.prepare('SELECT value FROM store_settings WHERE key = ?')
      .bind('delivery_followup_enabled').first()
    if (row && (row as any).value === 'false') return reply({ ok: true, sent: [], note: 'Paused from Settings' })
  } catch {
    // table not migrated yet — fall through, feature stays on
  }

  const cutoff = new Date(Date.now() - FOLLOWUP_DAYS * 24 * 60 * 60 * 1000).toISOString()

  const { results } = await env.ORDERS_DB.prepare(
    `SELECT o.id FROM orders o
     WHERE o.delivered_at IS NOT NULL
       AND o.delivered_at <= ?
       AND o.return_status IS NULL
       AND NOT EXISTS (SELECT 1 FROM order_events e WHERE e.order_id = o.id AND e.event_type = 'delivery_followup_sent')
     ORDER BY o.delivered_at ASC
     LIMIT ?`
  ).bind(cutoff, MAX_PER_RUN).all()

  const candidates = (results || []) as Array<{ id: string }>
  const sent: string[] = []
  const failures: string[] = []
  const skipped = { noEmail: 0, sendFailed: 0 }

  for (const row of candidates) {
    const result = await sendOrderEmail(env as any, row.id, 'delivered')
    if (result.ok) {
      sent.push(row.id)
    } else if (result.skipped) {
      skipped.noEmail++
    } else {
      skipped.sendFailed++
      failures.push(`${row.id}: ${result.error || 'unknown error'}`)
    }
  }

  return reply({ sent: sent.length, sentIds: sent, candidates: candidates.length, skipped, failures: failures.slice(0, 20) })
}
