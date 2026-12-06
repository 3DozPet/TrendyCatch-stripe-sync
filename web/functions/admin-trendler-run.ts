// Trendler — "Run now". Lets the admin queue one on-demand search (picking
// how many products that one run should look for) instead of waiting for
// the daily scheduled search. This endpoint never runs a search itself —
// it only records the request; a separate scheduled poller (outside this
// codebase, same automation account as the daily search job) checks here
// every so often, and when it finds a pending row it kicks off one extra
// search for that many products and marks the row consumed.
//
// GET  — admin session OR automation key (so the poller can check for a
//        pending request the same way the daily job reads dailyPushCount).
// POST action:
//   "request"  — admin session only. Queues a new pending request (count +
//                optional supplier platform, "auto" meaning let the job
//                pick per candidate as the daily job already does), or
//                replaces the existing pending one's count/platform if
//                there already is one (never stacks more than one at a time).
//   "cancel"   — admin session only. Cancels the current pending request.
//   "consume"  — automation key only. Marks a request 'consumed' once the
//                poller has handed it off to the search job.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; TRENDLER_AUTOMATION_KEY?: string }

const MIN_COUNT = 1
const MAX_COUNT = 10

// "auto" lets the search job pick whichever of these fits each candidate
// best, same as the daily job already does. Never 'eprolo' — too expensive,
// excluded store-wide.
const PLATFORMS = ['auto', 'aliexpress', 'alibaba', '1688', 'taobao', 'cjdropshipping', 'shein', 'dhgate', 'temu', 'banggood']

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  return (request.headers.get('Authorization') || '') === `Bearer ${key}`
}

async function isAdmin(request: Request, env: Env): Promise<boolean> {
  return !!(env.ORDERS_KV && (await hasValidSession(request, env.ORDERS_KV)))
}

function rowToRequest(r: any) {
  return {
    id: r.id,
    requestedCount: r.requested_count,
    platform: r.platform || 'auto',
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    consumedAt: r.consumed_at,
  }
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  const admin = await isAdmin(request, env)
  if (!admin && !hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)

  const row = await env.ORDERS_DB.prepare(
    `SELECT * FROM trendler_run_requests WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1`
  ).first()
  return reply({ pending: row ? rowToRequest(row) : null })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const action = typeof input.action === 'string' ? input.action.trim().slice(0, 20) : ''

  if (action === 'consume') {
    if (!hasAutomationKey(request, env)) return reply({ error: 'Unauthorized' }, 401)
    const id = Number(input.id)
    if (!Number.isInteger(id) || id <= 0) return reply({ error: 'Invalid request id' }, 400)
    const now = new Date().toISOString()
    await env.ORDERS_DB.prepare(
      `UPDATE trendler_run_requests SET status = 'consumed', consumed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`
    ).bind(now, now, id).run()
    return reply({ ok: true })
  }

  // "request" and "cancel" change what the on-demand job will do next — admin-session only.
  if (!(await isAdmin(request, env))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  if (action === 'cancel') {
    const now = new Date().toISOString()
    await env.ORDERS_DB.prepare(
      `UPDATE trendler_run_requests SET status = 'cancelled', updated_at = ? WHERE status = 'pending'`
    ).bind(now).run()
    return reply({ ok: true })
  }

  if (action === 'request') {
    const count = Number(input.count)
    if (!Number.isInteger(count) || count < MIN_COUNT || count > MAX_COUNT) {
      return reply({ error: `Pick a whole number between ${MIN_COUNT} and ${MAX_COUNT}` }, 400)
    }
    const platformInput = typeof input.platform === 'string' ? input.platform.trim().toLowerCase() : 'auto'
    const platform = PLATFORMS.includes(platformInput) ? platformInput : 'auto'
    const now = new Date().toISOString()
    const existing: any = await env.ORDERS_DB.prepare(
      `SELECT id FROM trendler_run_requests WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1`
    ).first()
    if (existing) {
      await env.ORDERS_DB.prepare(
        `UPDATE trendler_run_requests SET requested_count = ?, platform = ?, updated_at = ? WHERE id = ?`
      ).bind(count, platform, now, existing.id).run()
      return reply({ ok: true, id: existing.id, requestedCount: count, platform })
    }
    const res = await env.ORDERS_DB.prepare(
      `INSERT INTO trendler_run_requests (requested_count, platform, status, created_at, updated_at) VALUES (?, ?, 'pending', ?, ?)`
    ).bind(count, platform, now, now).run()
    return reply({ ok: true, id: res.meta?.last_row_id, requestedCount: count, platform })
  }

  return reply({ error: 'Unknown action' }, 400)
}
