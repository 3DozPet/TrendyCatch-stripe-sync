// POST /admin-abandoned-checkout-status — Archive / Delete / Restore for a
// row on the Abandoned checkouts panel.
//
// These rows aren't our own data (see admin-abandoned-checkouts.ts's own
// comment) — they're expired Stripe Checkout Sessions, re-listed live from
// Stripe on every load, so there's no local row to flag the way orders.ts's
// archived_at column does. This table (migration 0025) is that missing
// per-session flag:
//   - 'archived' hides the row from the default view, same as Order
//     history's "Show archived" pattern — toggling the checkbox there
//     brings it back, and this never touches Stripe.
//   - 'deleted' hides it permanently, no toggle brings it back. Stripe
//     itself has no delete for an expired Checkout Session, so this is
//     strictly a this-dashboard-only hide — the session still exists on
//     Stripe's side, same way Trendler's queue-dismiss never deletes the
//     underlying order.
//   - status: null clears either flag (un-archives / un-deletes) back to
//     the default visible state.
import { hasValidSession } from './_lib/auth'
import { logActivity } from './_lib/activity-log'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

const VALID_STATUSES = new Set(['archived', 'deleted'])

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const id = input?.id
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_]{1,200}$/.test(id)) return reply({ error: 'Invalid checkout id' }, 400)
  const status = input?.status ?? null
  if (status !== null && !VALID_STATUSES.has(status)) {
    return reply({ error: "status must be 'archived', 'deleted', or null" }, 400)
  }

  if (status === null) {
    await env.ORDERS_DB.prepare('DELETE FROM abandoned_checkout_status WHERE session_id = ?').bind(id).run()
  } else {
    const now = new Date().toISOString()
    await env.ORDERS_DB.prepare(
      'INSERT INTO abandoned_checkout_status (session_id, status, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(session_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at'
    ).bind(id, status, now).run()
  }

  await logActivity(env, 'robbie@trendycatch.us', 'abandoned_checkout_status_update', `abandoned:${id}`, { status })
  return reply({ ok: true, status })
}
