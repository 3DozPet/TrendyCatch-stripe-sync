// POST /customer-password-reset-confirm — step 2 of "forgot password".
// Exchanges a one-time reset token (emailed by customer-password-reset-
// request.ts) for a new password. The token is consumed the instant it's
// read, so it can never be replayed, and signs the customer straight in
// afterwards so they don't have to also re-enter the new password on a
// separate login screen.

import { consumePasswordResetToken, createCustomerSessionCookie, hashPassword, isValidPassword } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)

  let body: { token?: string; password?: string } = {}
  try {
    body = await request.json()
  } catch {
    // validated below
  }

  const token = body.token || ""
  const password = body.password || ""
  if (!isValidPassword(password)) return json({ error: "Password must be at least 8 characters." }, 400)

  const email = await consumePasswordResetToken(env.ORDERS_KV, token)
  if (!email) return json({ error: "That link has expired or was already used. Request a new one." }, 401)

  const passwordHash = await hashPassword(password)
  const now = new Date().toISOString()
  const existing = await env.ORDERS_DB.prepare("SELECT email FROM customers WHERE email = ?").bind(email).first()
  if (existing) {
    await env.ORDERS_DB.prepare("UPDATE customers SET password_hash = ?, updated_at = ? WHERE email = ?").bind(passwordHash, now, email).run()
  } else {
    await env.ORDERS_DB.prepare("INSERT INTO customers (email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)").bind(email, passwordHash, now, now).run()
  }

  const cookie = await createCustomerSessionCookie(env.ORDERS_KV, email)
  return json({ ok: true, email }, 200, cookie)
}

function json(data: unknown, status = 200, setCookie?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" }
  if (setCookie) headers["set-cookie"] = setCookie
  return new Response(JSON.stringify(data), { status, headers })
}
