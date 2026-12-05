// POST /customer-signup — create a password-based account.
//
// Unlike the magic-link flow's login endpoint, signup legitimately has to
// say whether an email is already registered (that's normal for any signup
// form, and there's no way to collect a password otherwise) — so this one
// endpoint is deliberately not held to the same anti-enumeration standard
// as customer-login.ts/customer-password-reset-request.ts.

import { allowSignupAttempt, createCustomerSessionCookie, hashPassword, isValidPassword } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)

  let body: { email?: string; password?: string; fullName?: string } = {}
  try {
    body = await request.json()
  } catch {
    // validated below
  }

  const email = (body.email || "").trim().toLowerCase()
  const password = body.password || ""
  const fullName = (body.fullName || "").trim().slice(0, 200)

  if (!isLikelyEmail(email)) return json({ error: "Please enter a valid email address." }, 400)
  if (!isValidPassword(password)) return json({ error: "Password must be at least 8 characters." }, 400)

  const ip = request.headers.get("cf-connecting-ip") || "unknown"
  const allowed = await allowSignupAttempt(env.ORDERS_KV, ip)
  if (!allowed) return json({ error: "Too many attempts. Please try again later." }, 429)

  const existing = await env.ORDERS_DB.prepare("SELECT email, password_hash FROM customers WHERE email = ?").bind(email).first<{ email: string; password_hash: string | null }>()
  if (existing?.password_hash) {
    return json({ error: "An account with that email already exists. Try signing in instead." }, 409)
  }

  const passwordHash = await hashPassword(password)
  const now = new Date().toISOString()

  if (existing) {
    // A customers row can already exist with no password (created the first
    // time this email saved an address while signed in via magic link) —
    // this just adds a password to it rather than erroring.
    await env.ORDERS_DB.prepare("UPDATE customers SET password_hash = ?, full_name = COALESCE(?, full_name), updated_at = ? WHERE email = ?")
      .bind(passwordHash, fullName || null, now, email)
      .run()
  } else {
    await env.ORDERS_DB.prepare("INSERT INTO customers (email, password_hash, full_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .bind(email, passwordHash, fullName || null, now, now)
      .run()
  }

  const cookie = await createCustomerSessionCookie(env.ORDERS_KV, email)
  return json({ ok: true, email }, 200, cookie)
}

function isLikelyEmail(value: string): boolean {
  return /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[^\s@<>"'&]+$/.test(value) && value.length <= 254
}

function json(data: unknown, status = 200, setCookie?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" }
  if (setCookie) headers["set-cookie"] = setCookie
  return new Response(JSON.stringify(data), { status, headers })
}
