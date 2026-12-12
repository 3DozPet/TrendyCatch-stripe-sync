// POST /admin-track17-backfill — one-off catch-up run for every order that
// was shipped before the register() fix (see _lib/track17.ts) existed.
//
// Those orders already have a tracking number saved in D1, but 17TRACK never
// got told to track it, so each one is stuck showing "Shipped" forever no
// matter what actually happened to the parcel — including ones already
// delivered. New orders fix themselves automatically from here on (the
// fulfilment save in admin-order-history.ts registers the number right
// away, and track-order.js registers any number it still doesn't recognise
// the next time the widget is viewed), but the existing backlog needs a
// single explicit push so it doesn't just sit there until someone happens to
// reopen each of those orders individually.
//
// Admin-only, like every other admin-*.ts endpoint. Registering an
// already-registered number is harmless, so this is safe to run more than
// once (e.g. after shipping a fresh batch) — it will mostly just re-confirm
// numbers 17TRACK already has.
import { hasValidSession } from './_lib/auth'
import { registerTrack17NumbersWithFallbacks } from './_lib/track17'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; TRACK17_API_KEY?: string }
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  if (!env.TRACK17_API_KEY) return reply({ error: '17TRACK is not configured' }, 503)

  const rows = await env.ORDERS_DB.prepare(
    `SELECT DISTINCT tracking_number FROM orders WHERE tracking_number IS NOT NULL AND tracking_number != '' AND fulfillment_status = 'fulfilled'`
  ).all()
  const numbers = (rows.results || []).map((r: any) => r.tracking_number as string).filter(Boolean)
  const { attempted } = await registerTrack17NumbersWithFallbacks(env, numbers)
  return reply({ ok: true, found: numbers.length, attempted })
}
