// GET    /admin-blocklist           — the list of blocked/reported-spam senders
// POST   /admin-blocklist           — block an address: { address, reason?: "blocked"|"spam", note? }
// DELETE /admin-blocklist?address=… — unblock one address
//
// Same single-KV-list pattern as admin-subscribers.ts (one get()/put() per
// call, never list() — Workers KV's free plan caps list() at 1,000 calls/day
// account-wide). Blocking an address doesn't touch Resend or the mail
// provider at all — it can't, since this app only reads inbound mail
// through Resend's API, it doesn't run the receiving MX itself. What
// blocking actually does: admin-inbox.ts filters any sender on this list out
// of the Inbox / Admin inbox / Trade inbox lists, so their mail stops
// showing up across every mailbox on the dashboard. "Report spam" uses the
// exact same mechanism, just tagged with reason:"spam" instead of "blocked"
// so the Blocked senders panel can show why each one is there — both have
// the identical effect of hiding that sender everywhere.
import { hasValidSession } from "./_lib/auth"

interface Env {
  ORDERS_KV?: KVNamespace
}

interface BlockedEntry {
  address: string
  reason: "blocked" | "spam"
  note?: string
  blockedAt: string
}

const KEY = "emailblocklist:all"

async function readList(kv: KVNamespace): Promise<BlockedEntry[]> {
  const raw = await kv.get(KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return json({ blocked: [], count: 0, error: "ORDERS_KV not bound" })
  if (!(await hasValidSession(request, env.ORDERS_KV))) return json({ error: "unauthorized" }, 401)

  const blocked = (await readList(env.ORDERS_KV)).sort((a, b) => (b.blockedAt > a.blockedAt ? 1 : -1))
  return json({ blocked, count: blocked.length })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return json({ error: "ORDERS_KV not bound" }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return json({ error: "unauthorized" }, 401)

  let body: any = {}
  try {
    body = await request.json()
  } catch {
    return json({ error: "Invalid JSON body" }, 400)
  }
  const address = String(body?.address || "").trim().toLowerCase()
  if (!/^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(address)) {
    return json({ error: "A valid email address is required" }, 400)
  }
  const reason: "blocked" | "spam" = body?.reason === "spam" ? "spam" : "blocked"
  const note = typeof body?.note === "string" ? body.note.slice(0, 500) : undefined

  const list = await readList(env.ORDERS_KV)
  const next = [
    { address, reason, note, blockedAt: new Date().toISOString() },
    ...list.filter((e) => e.address !== address),
  ]
  await env.ORDERS_KV.put(KEY, JSON.stringify(next))
  return json({ ok: true, blocked: next })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return json({ error: "ORDERS_KV not bound" }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return json({ error: "unauthorized" }, 401)

  const address = (new URL(request.url).searchParams.get("address") || "").trim().toLowerCase()
  if (!address) return json({ error: "address is required" }, 400)

  const list = await readList(env.ORDERS_KV)
  const next = list.filter((e) => e.address !== address)
  await env.ORDERS_KV.put(KEY, JSON.stringify(next))
  return json({ ok: true, blocked: next })
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}
