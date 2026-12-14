// GET /admin-trade-accounts — list every Trade Account application
// (pending, approved, rejected), newest first.
// POST /admin-trade-accounts — review one: { email, action: "approve" |
// "reject" | "update", discountPercent?, notes? }. "update" lets the admin
// change an already-approved account's discount percent without a full
// re-review.
import { hasValidSession } from "./_lib/auth"
import { logActivity } from "./_lib/activity-log"
import { sendTradeEmail } from "./_lib/trade-email"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  RESEND_API_KEY?: string
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: "Unauthorized" }, 401)
  if (!env.ORDERS_DB) return reply({ error: "Server not configured." }, 500)

  // customers.email is the table's primary key (no numeric id column), so a
  // stable "Account #" for display is assigned here by application order —
  // oldest applicant is #1 — independent of the newest-first sort the list
  // is actually returned in.
  const rows = await env.ORDERS_DB.prepare(
    `SELECT email, full_name, business_name, abn, acn, licence_number, licence_state, trade_phone, trade_status, trade_discount_percent, trade_applied_at, trade_reviewed_at, trade_notes,
       ROW_NUMBER() OVER (ORDER BY trade_applied_at ASC) AS account_number
     FROM customers WHERE trade_status IS NOT NULL ORDER BY trade_applied_at DESC`,
  ).all()

  return reply({ accounts: rows.results ?? [] })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: "Unauthorized" }, 401)
  if (!env.ORDERS_DB) return reply({ error: "Server not configured." }, 500)

  let body: { email?: string; action?: string; discountPercent?: number; notes?: string } = {}
  try {
    body = await request.json()
  } catch {
    return reply({ error: "Invalid JSON body" }, 400)
  }

  const email = (body.email || "").trim().toLowerCase()
  if (!email) return reply({ error: "Missing email" }, 400)

  const existing = await env.ORDERS_DB.prepare("SELECT email, business_name FROM customers WHERE email = ?").bind(email).first<{ email: string; business_name: string | null }>()
  if (!existing) return reply({ error: "No such customer" }, 404)
  const businessName = existing.business_name || ""

  const now = new Date().toISOString()
  const notes = typeof body.notes === "string" ? body.notes.slice(0, 2000) : null

  if (body.action === "approve") {
    const pct = Number(body.discountPercent)
    if (!Number.isFinite(pct) || pct <= 0 || pct > 90) {
      return reply({ error: "Enter a discount percent between 1 and 90." }, 400)
    }
    await env.ORDERS_DB.prepare(
      "UPDATE customers SET trade_status = 'approved', trade_discount_percent = ?, trade_reviewed_at = ?, trade_notes = COALESCE(?, trade_notes) WHERE email = ?",
    )
      .bind(pct, now, notes, email)
      .run()
    await logActivity(env, "admin", "trade_account_approved", email, { discountPercent: pct })
    await sendTradeEmail(env, email, businessName, "approved", pct)
    return reply({ ok: true, status: "approved", discountPercent: pct })
  }

  if (body.action === "reject") {
    await env.ORDERS_DB.prepare(
      "UPDATE customers SET trade_status = 'rejected', trade_reviewed_at = ?, trade_notes = COALESCE(?, trade_notes) WHERE email = ?",
    )
      .bind(now, notes, email)
      .run()
    await logActivity(env, "admin", "trade_account_rejected", email, {})
    await sendTradeEmail(env, email, businessName, "rejected")
    return reply({ ok: true, status: "rejected" })
  }

  if (body.action === "update") {
    const pct = Number(body.discountPercent)
    if (!Number.isFinite(pct) || pct <= 0 || pct > 90) {
      return reply({ error: "Enter a discount percent between 1 and 90." }, 400)
    }
    await env.ORDERS_DB.prepare("UPDATE customers SET trade_discount_percent = ? WHERE email = ? AND trade_status = 'approved'")
      .bind(pct, email)
      .run()
    await logActivity(env, "admin", "trade_account_discount_updated", email, { discountPercent: pct })
    return reply({ ok: true, status: "approved", discountPercent: pct })
  }

  return reply({ error: "Unknown action" }, 400)
}
