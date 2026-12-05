// Trendler — Discover settings. One setting today: how many new products
// the daily trend search should surface for review. Stored in D1 (not an
// env var) so it's editable from the admin dashboard without a redeploy.
//
// GET is readable by either the human admin session or the automation
// key, so the scheduled search job can read today's target count.
// POST (changing the setting) is admin-session only — that's a judgment
// call only the human makes.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; TRENDLER_AUTOMATION_KEY?: string }

const DAILY_PUSH_COUNT_KEY = 'daily_push_count'
const DEFAULT_DAILY_PUSH_COUNT = 3
const MIN_DAILY_PUSH_COUNT = 1
const MAX_DAILY_PUSH_COUNT = 10

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function hasAutomationKey(request: Request, env: Env): boolean {
  const key = env.TRENDLER_AUTOMATION_KEY
  if (!key) return false
  const header = request.headers.get('Authorization') || ''
  return header === `Bearer ${key}`
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  const authed = (env.ORDERS_KV && (await hasValidSession(request, env.ORDERS_KV))) || hasAutomationKey(request, env)
  if (!authed) return reply({ error: 'Unauthorized' }, 401)

  const row = await env.ORDERS_DB.prepare('SELECT value FROM trendler_settings WHERE key = ?')
    .bind(DAILY_PUSH_COUNT_KEY).first()
  const dailyPushCount = row ? Number((row as any).value) : DEFAULT_DAILY_PUSH_COUNT
  return reply({ dailyPushCount: Number.isFinite(dailyPushCount) ? dailyPushCount : DEFAULT_DAILY_PUSH_COUNT })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Order storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const count = Number(input.dailyPushCount)
  if (!Number.isInteger(count) || count < MIN_DAILY_PUSH_COUNT || count > MAX_DAILY_PUSH_COUNT) {
    return reply({ error: `Pick a whole number between ${MIN_DAILY_PUSH_COUNT} and ${MAX_DAILY_PUSH_COUNT}` }, 400)
  }

  const now = new Date().toISOString()
  await env.ORDERS_DB.prepare(
    `INSERT INTO trendler_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(DAILY_PUSH_COUNT_KEY, String(count), now).run()

  return reply({ ok: true, dailyPushCount: count })
}
