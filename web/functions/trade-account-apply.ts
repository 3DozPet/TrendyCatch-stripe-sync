// POST /trade-account-apply — public endpoint behind trade-account.html.
// Creates (or upgrades) a password-based customer account exactly like
// customer-signup.ts, but also records a Trade Account application:
// business name, ABN and a phone number, with trade_status set to
// 'pending'. Nothing about pricing changes yet — a human reviews the ABN
// via the free ABN Lookup tool (abr.business.gov.au) and approves or
// rejects it from the dashboard's "Trade accounts" panel
// (admin-trade-accounts.ts), the same two-step pattern used for every other
// real trade-account program researched for this feature (Bunnings
// PowerPass, Reece maX, Midland Brick): apply first, verified human review
// before any discount applies.
import { allowSignupAttempt, createCustomerSessionCookie, hashPassword, isValidPassword } from "./_lib/customer-auth"
import { logActivity } from "./_lib/activity-log"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)

  let body: {
    email?: string
    password?: string
    fullName?: string
    businessName?: string
    abn?: string
    phone?: string
  } = {}
  try {
    body = await request.json()
  } catch {
    // validated below
  }

  const email = (body.email || "").trim().toLowerCase()
  const password = body.password || ""
  const fullName = (body.fullName || "").trim().slice(0, 200)
  const businessName = (body.businessName || "").trim().slice(0, 200)
  const abnDigits = (body.abn || "").replace(/\s+/g, "")
  const phone = (body.phone || "").trim().slice(0, 40)

  if (!isLikelyEmail(email)) return json({ error: "Please enter a valid email address." }, 400)
  if (!isValidPassword(password)) return json({ error: "Password must be at least 8 characters." }, 400)
  if (!businessName) return json({ error: "Please enter your business name." }, 400)
  if (!/^\d{11}$/.test(abnDigits)) return json({ error: "Please enter your 11-digit ABN (no spaces needed, we'll format it)." }, 400)
  if (!isValidAbn(abnDigits)) return json({ error: "That ABN doesn't look right — please double-check it." }, 400)

  const ip = request.headers.get("cf-connecting-ip") || "unknown"
  const allowed = await allowSignupAttempt(env.ORDERS_KV, ip)
  if (!allowed) return json({ error: "Too many attempts. Please try again later." }, 429)

  const abn = formatAbn(abnDigits)
  const now = new Date().toISOString()

  const existing = await env.ORDERS_DB.prepare("SELECT email, password_hash, trade_status FROM customers WHERE email = ?")
    .bind(email)
    .first<{ email: string; password_hash: string | null; trade_status: string | null }>()

  if (existing?.password_hash && existing.trade_status === "approved") {
    return json({ error: "This email already has an approved Trade Account. Sign in instead." }, 409)
  }
  if (existing?.trade_status === "pending") {
    return json({ error: "An application for this email is already awaiting review. We'll be in touch once it's processed." }, 409)
  }
  if (existing?.password_hash && !existing.trade_status) {
    return json({ error: "An account with that email already exists. Sign in, then apply for a Trade Account from there." }, 409)
  }

  const passwordHash = await hashPassword(password)

  if (existing) {
    await env.ORDERS_DB.prepare(
      "UPDATE customers SET password_hash = ?, full_name = COALESCE(?, full_name), business_name = ?, abn = ?, trade_phone = ?, trade_status = 'pending', trade_applied_at = ?, trade_reviewed_at = NULL, updated_at = ? WHERE email = ?",
    )
      .bind(passwordHash, fullName || null, businessName, abn, phone || null, now, now, email)
      .run()
  } else {
    await env.ORDERS_DB.prepare(
      "INSERT INTO customers (email, password_hash, full_name, business_name, abn, trade_phone, trade_status, trade_applied_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)",
    )
      .bind(email, passwordHash, fullName || null, businessName, abn, phone || null, now, now, now)
      .run()
  }

  await logActivity(env, "customer", "trade_account_applied", email, { businessName, abn })

  // Sign them in right away — a pending applicant can browse at retail
  // pricing immediately, and their account flips to Trade pricing the
  // moment it's approved, with no second signup step.
  const cookie = await createCustomerSessionCookie(env.ORDERS_KV, email)
  return json({ ok: true, email, status: "pending" }, 200, cookie)
}

function isLikelyEmail(value: string): boolean {
  return /^[^\s@<>"'&]+@[^\s@<>"'&]+\.[^\s@<>"'&]+$/.test(value) && value.length <= 254
}

function formatAbn(digits: string): string {
  return `${digits.slice(0, 2)} ${digits.slice(2, 5)} ${digits.slice(5, 8)} ${digits.slice(8, 11)}`
}

// Standard ABN checksum (ATO algorithm): subtract 1 from the first digit,
// weight each of the 11 digits, and the total must be divisible by 89.
// Catches typos (transposed/mistyped digits) before an application is ever
// reviewed — it does not confirm the ABN is real or currently registered,
// only that it's structurally valid; the human review step still checks it
// against abr.business.gov.au.
function isValidAbn(digits: string): boolean {
  const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]
  const nums = digits.split("").map(Number)
  nums[0] -= 1
  const total = nums.reduce((sum, n, i) => sum + n * weights[i], 0)
  return total % 89 === 0
}

function json(data: unknown, status = 200, setCookie?: string): Response {
  const headers: Record<string, string> = { "content-type": "application/json", "cache-control": "no-store" }
  if (setCookie) headers["set-cookie"] = setCookie
  return new Response(JSON.stringify(data), { status, headers })
}
