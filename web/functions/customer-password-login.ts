// POST /customer-password-login — sign in with email + password, an
// alternative to the magic-link flow (customer-login.ts). Produces the exact
// same kind of session cookie, so every page downstream of sign-in treats a
// password sign-in and a magic-link sign-in identically.
//
// Deliberately generic on failure ("Incorrect email or password") so this
// can't be used to tell apart "no such account" from "wrong password".

import { allowPasswordLoginAttempt, createCustomerSessionCookie, verifyPassword } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

const GENERIC_ERROR = "Incorrect email or password."

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)

  let body: { email?: string; password?: string } = {}
  try {
    body = await request.json()
  } catch {
    // validated below
  }

  const email = (body.email || "").trim().toLowerCase()
  const password = body.password || ""
  if (!email || !password) return json({ error: GENERIC_ERROR }, 400)

  const ip = request.headers.get("cf-connecting-ip") || "unknown"
  const allowed = await allowPasswordLoginAttempt(env.ORDERS_KV, email, ip)
  if (!allowed) return json({ error: "Too many attempts. Please try again later, or use 'Email me a sign-in link' instead." }, 429)

  const row = await env.ORDERS_DB.prepare("SELECT password_hash FROM customers WHERE email = ?").bind(email).first<{ password_hash: string | null }>()
  const ok = await verifyPassword(password, row?.password_hash ?? null)
  if (!ok) return json({ error: GENERIC_ERROR }, 401)

  const cookie = await createCustomerSessionCookie(env.ORDERS_KV, email)
  return json({ ok: true, email }, 200, cookie)
}

function json(data: unknown, status = 200, setCookie?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" }
  if (setCookie) headers["set-cookie"] = setCookie
  return new Response(JSON.stringify(data), { status, headers })
}
