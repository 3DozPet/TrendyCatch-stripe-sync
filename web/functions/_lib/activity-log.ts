// Shared helper for the Settings > Activity log panel's activity_log table
// (migration 0018). Every admin-facing write path that changes store-wide
// state — logging in, changing a setting, acting on an order — calls this
// once it has actually made its change, so the panel shows who did what and
// when across the whole dashboard, not just one order's own timeline
// (order_events already covers that, per-order).
//
// Best-effort and silent: a logging failure (missing table before
// migrations run, a transient D1 error) must never fail or roll back the
// write it's describing. Callers fire-and-forget this; it never throws.

export interface ActivityLogEnv {
  ORDERS_DB?: D1Database
}

export async function logActivity(
  env: ActivityLogEnv,
  actor: string,
  action: string,
  resource?: string | null,
  detail?: Record<string, unknown>
): Promise<void> {
  if (!env.ORDERS_DB) return
  try {
    await env.ORDERS_DB.prepare(
      'INSERT INTO activity_log (created_at, actor, action, resource, detail_json) VALUES (?, ?, ?, ?, ?)'
    ).bind(new Date().toISOString(), actor, action, resource || null, detail ? JSON.stringify(detail) : null).run()
  } catch {
    // activity_log may not exist yet on a fresh DB before migrations run, or
    // D1 may be briefly unavailable — never let this break the caller.
  }
}
