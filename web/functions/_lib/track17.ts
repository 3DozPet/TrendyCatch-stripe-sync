// Shared 17TRACK registration helper.
//
// 17TRACK's gettrackinfo endpoint (used by track-order.js, which feeds the
// admin dashboard's "SHIPMENT TRACKING" widget, my-orders.html, the homepage
// tracker and /apps/17TRACK) and its TRACKING_UPDATED webhook
// (track17-webhook.js) both only ever return data for a tracking number that
// has first been submitted to 17TRACK's own track/v2.4/register endpoint.
// Nothing in this codebase used to call register -- every parcel sat in
// 17TRACK's system as "Not found" forever, so the widget could never see
// anything past the "Shipped" step it already shows as soon as a tracking
// number exists, no matter what actually happened to the parcel (even an
// order delivered weeks ago stayed stuck on "Shipped").
//
// registerTrack17Number() is the fix: call it (fire-and-forget, via
// context.waitUntil) whenever a tracking number is saved on an order, and
// again whenever the widget looks one up and 17TRACK still doesn't recognise
// it. It debounces itself in ORDERS_KV so the same number is only ever
// pushed to 17TRACK's register endpoint a few times, not on every lookup --
// registering an already-registered number is harmless but there's no
// reason to spend an API call on it every page view.

interface Track17Env {
  TRACK17_API_KEY?: string
  ORDERS_KV?: KVNamespace
}

async function numberKey(number: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(number.trim().toUpperCase()))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
}

// Re-attempts every 3 days -- long enough not to hammer 17TRACK's API every
// time an order is viewed, short enough that a transient failure (17TRACK
// briefly down, a number corrected after a typo) doesn't stay broken forever.
const RETRY_AFTER_SECONDS = 3 * 24 * 60 * 60

export async function registerTrack17Number(env: Track17Env, number: string): Promise<void> {
  const n = typeof number === "string" ? number.trim() : ""
  if (!env.TRACK17_API_KEY || !/^[A-Za-z0-9-]{5,100}$/.test(n)) return
  const key = `tracking:register-attempted:${await numberKey(n)}`
  if (env.ORDERS_KV) {
    try {
      const already = await env.ORDERS_KV.get(key)
      if (already) return
    } catch {
      // KV read failed -- fall through and register anyway rather than
      // silently skipping it.
    }
  }
  try {
    await fetch("https://api.17track.net/track/v2.4/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", "17token": env.TRACK17_API_KEY },
      body: JSON.stringify([{ number: n }]),
    })
  } catch {
    // Best-effort -- a failed register call here never blocks the fulfilment
    // save or the customer's tracking lookup that triggered it. It gets
    // retried (see RETRY_AFTER_SECONDS) next time either happens.
  }
  if (env.ORDERS_KV) {
    try {
      await env.ORDERS_KV.put(key, "1", { expirationTtl: RETRY_AFTER_SECONDS })
    } catch {
      // Non-fatal -- worst case this number gets registered again sooner
      // than necessary next time.
    }
  }
}

// Batch version used by the one-off admin backfill (admin-track17-backfill.ts)
// to register every already-fulfilled order's tracking number in one 17TRACK
// API call, instead of one request per order. Skips the per-number debounce
// in ORDERS_KV (this is a deliberate, admin-triggered catch-up run, not a
// background lookup), but still records the attempt afterward so the normal
// lazy path in track-order.js doesn't immediately re-register the same
// numbers the next time a customer or the dashboard looks one up.
export async function registerTrack17Numbers(env: Track17Env, numbers: string[]): Promise<{ attempted: number }> {
  const clean = Array.from(new Set(numbers.map((n) => (typeof n === "string" ? n.trim() : "")).filter((n) => /^[A-Za-z0-9-]{5,100}$/.test(n))))
  if (!env.TRACK17_API_KEY || !clean.length) return { attempted: 0 }
  // 17TRACK's register endpoint accepts up to 40 numbers per call.
  const BATCH_SIZE = 40
  for (let i = 0; i < clean.length; i += BATCH_SIZE) {
    const batch = clean.slice(i, i + BATCH_SIZE)
    try {
      await fetch("https://api.17track.net/track/v2.4/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "17token": env.TRACK17_API_KEY },
        body: JSON.stringify(batch.map((number) => ({ number }))),
      })
    } catch {
      // Best-effort per batch -- keep going with the rest.
    }
  }
  if (env.ORDERS_KV) {
    for (const n of clean) {
      try {
        await env.ORDERS_KV.put(`tracking:register-attempted:${await numberKey(n)}`, "1", { expirationTtl: RETRY_AFTER_SECONDS })
      } catch {
        // Non-fatal.
      }
    }
  }
  return { attempted: clean.length }
}
