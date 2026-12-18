// Receives 17TRACK's TRACKING_UPDATED push (registered live at 17TRACK ->
// Settings -> Package Webhook -> https://trendycatch.us/track17-webhook) and
// is what makes delivery detection actually real-time, instead of waiting
// for cron-track17-refresh.ts's next 4-hourly sweep.
//
// This used to read track_info.time_metrics.milestone[].key_stage -- the
// same field that turned out not to exist anywhere in 17TRACK's real
// response (see _lib/track17.ts and cron-track17-refresh.ts for where this
// was confirmed directly against the live API on 2026-12-12), so `milestones`
// was always undefined and this handler silently did nothing for every
// single push it ever received. On top of that, even a "fixed" version of
// the old code only ever wrote to an ORDERS_KV key
// (tracking:milestones:<hash of number>) that nothing else in the codebase
// reads -- it never touched the orders table at all, so a push here could
// never have flipped an order to Delivered even if the parsing had been
// right. Both are fixed now: this parses the real
// track_info.tracking.providers[].events[].stage shape (same as
// track-order.js / cron-track17-refresh.ts), and on a genuine Delivered
// status writes delivered_at straight to D1 for every order using that
// tracking number, the same column the dashboard's "Mark delivered" button
// and the cron sweep both write.
import { registerTrack17NumbersWithFallbacks } from './_lib/track17'

export async function onRequestPost({ request, env }) {
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } })
  if (!env.TRACK17_API_KEY || !env.ORDERS_KV) return reply({ error: "not configured" }, 503)
  const length = Number(request.headers.get("content-length") || 0)
  if (length > 262144) return reply({ error: "too large" }, 413)
  const raw = await request.text()
  if (new TextEncoder().encode(raw).length > 262144) return reply({ error: "too large" }, 413)
  const supplied = (request.headers.get("sign") || "").toLowerCase()
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw + "/" + env.TRACK17_API_KEY))
  const expected = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
  if (!/^[0-9a-f]{64}$/.test(supplied)) return reply({ error: "unauthorized" }, 401)
  let difference = 0; for (let i = 0; i < 64; i++) difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i)
  if (difference !== 0) return reply({ error: "unauthorized" }, 401)
  let payload; try { payload = JSON.parse(raw) } catch { return reply({ error: "invalid JSON" }, 400) }
  if (payload.event !== "TRACKING_UPDATED") return reply({ ok: true })

  const STAGE_LABELS = ["Arrival", "AvailableForPickup", "OutForDelivery", "Delivered"]
  const data = Array.isArray(payload.data?.accepted) ? payload.data.accepted : [payload.data]
  const deliveredAtByNumber = new Map()
  const notFound = []

  for (const shipment of data) {
    const number = shipment?.number
    if (typeof number !== "string" || !/^[A-Za-z0-9-]{5,100}$/.test(number)) continue
    const upper = number.toUpperCase()

    // Destination-only milestone cache -- harmless to keep even though
    // nothing reads it today, now actually populated with the real stage
    // field instead of always coming back empty.
    const providers = shipment?.track_info?.tracking?.providers
    const safe = []
    if (Array.isArray(providers)) {
      for (const p of providers) {
        const events = p?.events
        if (!Array.isArray(events)) continue
        for (const e of events) {
          if (!STAGE_LABELS.includes(e?.stage)) continue
          const time = e.time_utc || e.time_iso
          if (typeof time !== "string" || Number.isNaN(Date.parse(time))) continue
          safe.push({ stage: e.stage, time })
        }
      }
    }
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(upper))
    const id = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")
    await env.ORDERS_KV.put("tracking:milestones:" + id, JSON.stringify({ milestones: safe }), { expirationTtl: 15552000 })

    // The actual sync: 17TRACK's own computed top-level status, same check
    // cron-track17-refresh.ts uses -- as soon as it says Delivered, mark it,
    // right now, instead of waiting for the next sweep.
    const status = shipment?.track_info?.latest_status?.status
    if (status === "Delivered") {
      const time = shipment?.track_info?.latest_event?.time_utc || shipment?.track_info?.latest_event?.time_iso
      if (typeof time === "string" && !Number.isNaN(Date.parse(time))) deliveredAtByNumber.set(upper, new Date(time).toISOString())
    } else if (status === "NotFound" || !status) {
      notFound.push(number)
    }
  }

  let delivered = 0
  if (deliveredAtByNumber.size && env.ORDERS_DB) {
    const now = new Date().toISOString()
    const stmts = []
    for (const [num, atIso] of deliveredAtByNumber) {
      const rows = await env.ORDERS_DB.prepare(
        `SELECT id FROM orders WHERE UPPER(tracking_number) = ? AND delivered_at IS NULL AND archived_at IS NULL`
      ).bind(num).all()
      for (const row of (rows.results || [])) {
        stmts.push(env.ORDERS_DB.prepare('UPDATE orders SET delivered_at = ?, updated_at = ? WHERE id = ? AND delivered_at IS NULL').bind(atIso, now, row.id))
        stmts.push(
          env.ORDERS_DB.prepare('INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)')
            .bind(row.id, 'tracking_auto_delivered', now, JSON.stringify({ deliveredAt: atIso, source: 'webhook' }))
        )
        delivered++
      }
    }
    if (stmts.length) await env.ORDERS_DB.batch(stmts)
  }

  // A number this push says is carrier-ambiguous/unresolved is worth a
  // fallback-carrier registration attempt too, same as the cron sweep does
  // for anything it can't resolve -- cheap, debounced, best-effort.
  if (notFound.length) await registerTrack17NumbersWithFallbacks(env, notFound)

  return reply({ ok: true, delivered })
}
