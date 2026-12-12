// GET /admin-order-comms?orderId=<id> — the order detail page's Timeline
// section: everything that's happened to this order AND every email that
// went to/from this customer, merged into one chronological list.
//
// Two sources, stitched together here rather than duplicated:
//   1. order_events (status changes, coupons issued, manual fulfilment
//      edits, Stripe fraud flags, and — already — sent confirmation/shipped
//      emails: see _lib/order-email.ts / admin-sent-emails.ts).
//   2. The customer's email thread, which this dashboard doesn't store
//      itself (inbound mail is never copied into KV — see admin-inbox.ts's
//      own comment on why) — so this calls back into /admin-inbox, the
//      endpoint that already knows how to build a merged in/out thread for
//      one address from Resend + the KV "what we sent" log, rather than
//      re-implementing that logic here. One internal fetch, same origin,
//      with the session cookie forwarded so it passes /admin-inbox's own
//      auth check.
//
// Best-effort throughout: a failed email-thread fetch (Resend down, no API
// key configured, nothing ever sent to this address) never fails the whole
// request — the order's own event history still comes back on its own.
import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
}

const EVENT_LABELS: Record<string, string> = {
  manual_fulfillment_update: "Fulfilment updated",
  order_status_update: "Order status updated",
  stripe_risk_flag: "Stripe flagged this payment",
  confirmation_email_sent: "Order confirmation sent",
  shipping_email_sent: "Shipping notice sent",
  delivery_followup_sent: "Delivery follow-up sent",
  trendler_queue_dismissed: "Removed from supplier queue",
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Order storage is not configured" }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return json({ error: "Unauthorized" }, 401)

  const url = new URL(request.url)
  const orderId = url.searchParams.get("orderId") || ""
  if (!orderId || !/^[a-zA-Z0-9_-]{1,100}$/.test(orderId)) return json({ error: "Invalid order" }, 400)

  const order = await env.ORDERS_DB.prepare("SELECT id, customer_email FROM orders WHERE id = ?").bind(orderId).first<{ id: string; customer_email: string | null }>()
  if (!order) return json({ error: "Order not found" }, 404)

  const eventRows = await env.ORDERS_DB
    .prepare("SELECT id, event_type, created_at, detail_json FROM order_events WHERE order_id = ? ORDER BY created_at ASC, id ASC")
    .bind(orderId)
    .all()

  const entries: Array<Record<string, unknown>> = (eventRows.results || []).map((row: any) => {
    let detail: Record<string, unknown> = {}
    try { detail = row.detail_json ? JSON.parse(row.detail_json) : {} } catch { detail = {} }
    return {
      kind: "event",
      eventType: row.event_type,
      label: EVENT_LABELS[row.event_type] || row.event_type,
      createdAt: row.created_at,
      detail,
    }
  })

  let emailError: string | null = null
  let gotThread = false
  if (order.customer_email) {
    try {
      const cookie = request.headers.get("Cookie") || ""
      const thread = await fetchThreadForAddress(url.origin, cookie, order.customer_email)
      gotThread = true
      for (const t of thread) {
        entries.push({
          kind: "email",
          direction: t.direction,
          from: t.from,
          to: t.to,
          subject: t.subject,
          text: t.text,
          attachments: Array.isArray(t.attachments) ? t.attachments.length : 0,
          createdAt: t.createdAt,
        })
      }
    } catch (error) {
      emailError = (error as Error).message
    }
  }

  // confirmation_email_sent / shipping_email_sent / delivery_followup_sent
  // order_events are the same sends the email thread above already shows in
  // full (subject + body) — keep the richer thread entry and drop the
  // plain duplicate line, but only once the thread actually loaded; if it
  // failed, these bare lines are the only record of "something was sent"
  // left to show.
  const DUPLICATE_WITH_THREAD = new Set(["confirmation_email_sent", "shipping_email_sent", "delivery_followup_sent"])
  const final = gotThread
    ? entries.filter((e) => !(e.kind === "event" && DUPLICATE_WITH_THREAD.has(e.eventType)))
    : entries

  final.sort((a, b) => Date.parse(String(a.createdAt || "")) - Date.parse(String(b.createdAt || "")))
  return json({ entries: final, emailError })
}

// Finds the full two-way thread for one customer address, reusing
// /admin-inbox rather than re-implementing its Resend + KV merge logic.
// Two steps because /admin-inbox's `id` lookup needs one specific inbound
// email's Resend id to seed the thread from — so first the general inbound
// list is checked for a match on this address; if there's no inbound mail
// yet (an outbound-only conversation, or no contact at all), `thread=` falls
// back to the sent-only view, which itself returns [] cleanly when there's
// truly nothing either way.
async function fetchThreadForAddress(origin: string, cookie: string, address: string): Promise<any[]> {
  const headers: Record<string, string> = cookie ? { Cookie: cookie } : {}
  const lower = address.trim().toLowerCase()

  const listRes = await fetch(`${origin}/admin-inbox?mailbox=customer`, { headers })
  if (listRes.ok) {
    const listData: any = await listRes.json()
    const match = (Array.isArray(listData?.emails) ? listData.emails : []).find(
      (e: any) => !e.outgoing && String(e.from || "").toLowerCase().includes(lower),
    )
    if (match?.id) {
      const idRes = await fetch(`${origin}/admin-inbox?mailbox=customer&id=${encodeURIComponent(match.id)}`, { headers })
      if (idRes.ok) {
        const idData: any = await idRes.json()
        if (Array.isArray(idData?.email?.thread)) return idData.email.thread
      }
    }
  }

  const threadRes = await fetch(`${origin}/admin-inbox?mailbox=customer&thread=${encodeURIComponent(lower)}`, { headers })
  if (threadRes.ok) {
    const threadData: any = await threadRes.json()
    if (Array.isArray(threadData?.email?.thread)) return threadData.email.thread
  }
  return []
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
