// GET /admin-activity-log — feeds the Settings > Activity log panel.
// Read-only: the activity_log table (migration 0018) is written only by
// _lib/activity-log.ts from the admin write paths that call it (login,
// settings changes, order fulfilment/status actions). Newest first, capped
// at 200 rows — this is an audit trail to scan, not a dataset to page
// through from the dashboard.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database }
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Activity log storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  let entries: unknown[] = []
  try {
    const result = await env.ORDERS_DB.prepare(
      'SELECT id, created_at, actor, action, resource, detail_json FROM activity_log ORDER BY created_at DESC, id DESC LIMIT 200'
    ).all()
    entries = result.results || []
  } catch {
    // activity_log may not exist yet on a fresh DB before migrations run
    entries = []
  }

  return reply({ entries, limit: 200 })
}
