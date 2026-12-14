// POST /admin-inbox-reply — send a plain-text reply (or a brand-new message)
// from the dashboard's inbox window. Same gate as every other admin write:
// valid session + same-origin request. Defaults to support@trendycatch.us;
// pass `from: "robbie@trendycatch.us"` to reply as Robbie's own address
// instead (e.g. when replying to a thread that came in on robbie@) — that
// address additionally requires the X-Admin-Key header (ADMIN_INBOX_KEY, a
// Cloudflare secret) once the store owner sets that secret — the same
// second password that gates reading robbie@'s mail in /admin-inbox. Until
// it's set, sending as robbie@ needs no second password either.
//
// After a successful send, the reply is also logged to ORDERS_KV under
// `sentmail:<mailbox>:<recipient>` (a small rolling array, newest last, same
// shape as the "orders:feed"/"subscribers:all" single-key pattern — never
// KV.list(), which admin-orders.ts explains is capped at 1,000 calls/day).
// /admin-inbox.ts reads that key back when a thread is opened, so a reply
// shows up in its own thread instead of only ever existing as Resend's
// fire-and-forget send and a status line that disappears on reopen.
import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
  RESEND_API_KEY?: string
  ADMIN_INBOX_KEY?: string
}

const ALLOWED_FROM = new Set(["support@trendycatch.us", "robbie@trendycatch.us", "trade@trendycatch.us"])

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return json({ error: "Unauthorized" }, 401)
  const origin = request.headers.get("Origin")
  if (!origin || origin !== new URL(request.url).origin) return json({ error: "Invalid request origin" }, 403)
  if (!env.RESEND_API_KEY) return json({ error: "Email sending isn't set up yet." }, 503)

  let input: any
  try { input = await request.json() } catch { return json({ error: "Invalid request" }, 400) }
  const to = typeof input.to === "string" ? input.to.trim() : ""
  const subject = typeof input.subject === "string" ? input.subject.trim().slice(0, 200) : ""
  const text = typeof input.text === "string" ? input.text.trim().slice(0, 10000) : ""
  const messageId = typeof input.messageId === "string" ? input.messageId.trim().slice(0, 300) : ""
  // Optional photo attachments from the dashboard's "Attach photo" button —
  // base64 content only (the client already stripped the data: URI prefix),
  // capped here so one send can't blow past Resend's request-size limit.
  const MAX_ATTACHMENTS = 5
  const MAX_ATTACHMENT_BASE64_CHARS = 7_000_000 // ~5MB raw per file
  let attachments: { filename: string; content: string }[] | undefined
  if (Array.isArray(input.attachments) && input.attachments.length) {
    if (input.attachments.length > MAX_ATTACHMENTS) return json({ error: `Attach at most ${MAX_ATTACHMENTS} photos.` }, 400)
    attachments = []
    for (const raw of input.attachments) {
      const filename = typeof raw?.filename === "string" ? raw.filename.trim().slice(0, 150) : ""
      const content = typeof raw?.content === "string" ? raw.content.replace(/^data:[^;]+;base64,/, "") : ""
      if (!filename || !content) return json({ error: "One of the attached photos is missing its name or data." }, 400)
      if (content.length > MAX_ATTACHMENT_BASE64_CHARS) return json({ error: `"${filename}" is too large — keep each photo under 5MB.` }, 400)
      if (!/^[A-Za-z0-9+/=]+$/.test(content)) return json({ error: `"${filename}" isn't valid image data.` }, 400)
      attachments.push({ filename, content })
    }
  }
  const fromAddress = typeof input.from === "string" && ALLOWED_FROM.has(input.from.trim().toLowerCase())
    ? input.from.trim().toLowerCase()
    : "support@trendycatch.us"
  if (fromAddress === "robbie@trendycatch.us" && env.ADMIN_INBOX_KEY) {
    const given = request.headers.get("X-Admin-Key") || ""
    if (given !== env.ADMIN_INBOX_KEY) return json({ error: "wrong_password" }, 403)
  }
  if (!/^[^\s@<>"'&,;]+@[^\s@<>"'&,;]+\.[^\s@<>"'&,;]+$/.test(to) || to.length > 254) return json({ error: "That email address doesn't look right." }, 400)
  if (!text) return json({ error: "Write a reply first." }, 400)

  const body: Record<string, unknown> = {
    from: `TrendyCatch <${fromAddress}>`,
    to: [to],
    subject: subject || "Re: your message to TrendyCatch",
    text,
  }
  if (/^<[^<>\s]+>$/.test(messageId)) body.headers = { "In-Reply-To": messageId, References: messageId }
  if (attachments && attachments.length) body.attachments = attachments

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY.trim()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!res.ok) return json({ error: `Email provider declined to send (status ${res.status}).` }, 502)
  } catch {
    return json({ error: "Could not reach the email provider. Try again shortly." }, 502)
  }

  if (env.ORDERS_KV) {
    try {
      const mailbox = fromAddress === "robbie@trendycatch.us" ? "admin" : fromAddress === "trade@trendycatch.us" ? "trade" : "customer"
      const key = `sentmail:${mailbox}:${to.toLowerCase()}`
      const raw = await env.ORDERS_KV.get(key)
      let sent: any[] = []
      if (raw) {
        try { const parsed = JSON.parse(raw); if (Array.isArray(parsed)) sent = parsed } catch { sent = [] }
      }
      // Filenames only — the actual image bytes aren't kept once sent, same
      // as every other field here; renderAttachments() on the dashboard
      // already shows a filename-only chip (no downloadUrl) for that case.
      const sentAttachments = attachments && attachments.length ? attachments.map((a) => ({ filename: a.filename })) : undefined
      sent.push({ from: fromAddress, to, subject: body.subject, text, createdAt: new Date().toISOString(), ...(sentAttachments ? { attachments: sentAttachments } : {}) })
      if (sent.length > 20) sent = sent.slice(-20)
      await env.ORDERS_KV.put(key, JSON.stringify(sent))
    } catch {
      // Best-effort — the reply already sent; losing the thread copy isn't
      // worth failing the request over.
    }
  }

  return json({ ok: true })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
