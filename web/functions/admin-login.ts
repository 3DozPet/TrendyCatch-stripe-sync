// POST /admin-login — verifies the password and issues the session cookie.
// Throttled per-IP against brute-force guessing.
import { verifyPassword, createSessionCookie, isLockedOut, recordFailedAttempt, clearFailedAttempts } from "./_lib/auth"
import { logActivity } from "./_lib/activity-log"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return json({ error: "Server not configured." }, 500)

  const ip = request.headers.get("cf-connecting-ip") || "unknown"
  if (await isLockedOut(env.ORDERS_KV, ip)) {
    return json({ error: "Too many attempts. Try again in a few minutes." }, 429)
  }

  let body: { password?: string; username?: string } = {}
  try {
    body = await request.json()
  } catch {
    // ignore, validated below
  }
  const password = (body.password || "").toString()

  const ok = (body.username || "").trim().toLowerCase() === "robbie@trendycatch.us" && await verifyPassword(env.ORDERS_KV, password)
  if (!ok) {
    await recordFailedAttempt(env.ORDERS_KV, ip)
    return json({ error: "Incorrect username or password." }, 401)
  }

  await clearFailedAttempts(env.ORDERS_KV, ip)
  const cookie = await createSessionCookie(env.ORDERS_KV)
  await logActivity(env, "robbie@trendycatch.us", "admin_login", null, { ip })
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json", "set-cookie": cookie },
  })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } })
}
