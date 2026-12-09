// POST /customer-password-reset-request — step 1 of "forgot password".
// Same anti-enumeration shape as customer-login.ts: always the same generic
// response, timing evened out to a floor, and the email is only actually
// sent if an account with a password exists for it.

import { allowPasswordResetRequest, createPasswordResetToken } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  RESEND_API_KEY?: string
}

const GENERIC_MESSAGE = "If that email has an account, we've just sent a password reset link. It expires in 30 minutes."
const MIN_RESPONSE_MS = 400

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  const started = Date.now()
  const respond = async (body: Record<string, unknown>, status = 200) => {
    const elapsed = Date.now() - started
    if (elapsed < MIN_RESPONSE_MS) await new Promise((r) => setTimeout(r, MIN_RESPONSE_MS - elapsed))
    return json(body, status)
  }

  if (!env.ORDERS_KV || !env.ORDERS_DB) return respond({ error: "Server not configured." }, 500)

  let body: { email?: string } = {}
  try {
    body = await request.json()
  } catch {
    // validated below
  }
  const email = (body.email || "").trim().toLowerCase()
  if (!isLikelyEmail(email)) return respond({ error: "Please enter a valid email address." }, 400)

  const ip = request.headers.get("cf-connecting-ip") || "unknown"
  const allowed = await allowPasswordResetRequest(env.ORDERS_KV, email, ip)
  if (!allowed) return respond({ ok: true, message: GENERIC_MESSAGE })

  const row = await env.ORDERS_DB.prepare("SELECT password_hash FROM customers WHERE email = ?").bind(email).first<{ password_hash: string | null }>()

  if (row?.password_hash && env.RESEND_API_KEY) {
    const token = await createPasswordResetToken(env.ORDERS_KV, email)
    await sendResetEmail(env.RESEND_API_KEY, email, token).catch(() => {})
  }

  return respond({ ok: true, message: GENERIC_MESSAGE })
}

async function sendResetEmail(apiKey: string, to: string, token: string): Promise<void> {
  const link = `https://trendycatch.us/my-orders.html?reset=${encodeURIComponent(token)}`
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:480px;margin:0 auto;color:#2b2230;">
    <h2 style="font-size:20px;margin:0 0 12px;">Reset your TrendyCatch password</h2>
    <p style="font-size:15px;line-height:1.6;">Click below to choose a new password. This link works once and expires in 30 minutes.</p>
    <p style="margin:20px 0;"><a href="${link}" style="background:#5a3ec8;color:#fff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700;display:inline-block;">Reset password</a></p>
    <p style="font-size:12px;line-height:1.6;color:#9b93a8;">If you didn't request this, you can safely ignore this email — your password hasn't been changed.</p>
  </div>`
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: "TrendyCatch <support@trendycatch.us>", to: [to], subject: "Reset your TrendyCatch password", html }),
  })
}

function isLikelyEmail(value: string): boolean {
  return /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[^\s@<>"'&]+$/.test(value) && value.length <= 254
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
