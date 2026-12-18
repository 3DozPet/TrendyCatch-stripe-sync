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

// Carrier codes to try explicitly whenever plain (auto-detect) registration
// doesn't get a number tracking. 17TRACK's auto-detection works from the
// number's format alone and can't always place a smaller/regional last-mile
// courier -- confirmed directly on a real stuck order: the exact same
// number that 17TRACK's own dashboard showed as "No data yet" under plain
// auto-detect registration returned full delivered history the moment it
// was registered with carrier 100555 (Intelcom (CA)) specified. Add a line
// here whenever a new courier turns up that auto-detect can't resolve --
// from then on every order that uses it registers correctly automatically,
// with nobody needing to type a carrier in by hand.
const FALLBACK_CARRIER_CODES: number[] = [
  100555, // Intelcom (CA) -- AliExpress/supplier labels sometimes spell this "Intelcon Express"
]

async function registerWithCarrier(env: Track17Env, numbers: string[], carrier: number): Promise<void> {
  if (!env.TRACK17_API_KEY || !numbers.length) return
  const toTry: string[] = []
  for (const n of numbers) {
    const key = `tracking:register-attempted:${await numberKey(n)}:${carrier}`
    if (env.ORDERS_KV) {
      try {
        if (await env.ORDERS_KV.get(key)) continue
      } catch {
        // KV read failed -- fall through and try anyway.
      }
    }
    toTry.push(n)
  }
  if (!toTry.length) return
  const BATCH_SIZE = 40
  for (let i = 0; i < toTry.length; i += BATCH_SIZE) {
    const batch = toTry.slice(i, i + BATCH_SIZE)
    try {
      await fetch("https://api.17track.net/track/v2.4/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "17token": env.TRACK17_API_KEY },
        body: JSON.stringify(batch.map((number) => ({ number, carrier }))),
      })
    } catch {
      // Best-effort per batch.
    }
  }
  if (env.ORDERS_KV) {
    for (const n of toTry) {
      try {
        await env.ORDERS_KV.put(`tracking:register-attempted:${await numberKey(n)}:${carrier}`, "1", { expirationTtl: RETRY_AFTER_SECONDS })
      } catch {
        // Non-fatal.
      }
    }
  }
}

// Drop-in replacements for the two functions above that also try every
// known fallback carrier code, each debounced separately per (number,
// carrier) pair so a number already resolved by plain auto-detect isn't
// re-registered pointlessly. Safe and cheap to call for every number --
// the fallback attempts only add real API/quota cost for the minority of
// numbers plain auto-detect can't place at all.
export async function registerTrack17NumberWithFallbacks(env: Track17Env, number: string): Promise<void> {
  await registerTrack17Number(env, number)
  const n = typeof number === "string" ? number.trim() : ""
  if (!/^[A-Za-z0-9-]{5,100}$/.test(n)) return
  for (const carrier of FALLBACK_CARRIER_CODES) await registerWithCarrier(env, [n], carrier)
}

export async function registerTrack17NumbersWithFallbacks(env: Track17Env, numbers: string[]): Promise<{ attempted: number }> {
  const result = await registerTrack17Numbers(env, numbers)
  const clean = Array.from(new Set(numbers.map((n) => (typeof n === "string" ? n.trim() : "")).filter((n) => /^[A-Za-z0-9-]{5,100}$/.test(n))))
  for (const carrier of FALLBACK_CARRIER_CODES) await registerWithCarrier(env, clean, carrier)
  return result
}

// --- Live lookups, with the same carrier-ambiguity problem registration has ---
//
// A number 17TRACK can't place a carrier for doesn't just fail to
// register cleanly -- an unqualified gettrackinfo lookup for it can also
// come back accepted-but-empty (or not accepted at all), even once the
// number IS registered under an explicit carrier. Confirmed directly: the
// same stuck order's number returned nothing over the plain API lookup,
// but 17TRACK's own dashboard showed full delivered history once queried
// with carrier 100555. So the live widget and the cron sweep both need the
// same fallback treatment on reads, not just on registration.
function gettrackinfoEntries(numbers: string[], carrier?: number): Array<{ number: string; carrier?: number }> {
  return numbers.map((number) => (carrier ? { number, carrier } : { number }))
}

async function gettrackinfoRaw(env: Track17Env, numbers: string[], carrier?: number): Promise<any[]> {
  if (!env.TRACK17_API_KEY || !numbers.length) return []
  const BATCH_SIZE = 40
  const out: any[] = []
  for (let i = 0; i < numbers.length; i += BATCH_SIZE) {
    const batch = numbers.slice(i, i + BATCH_SIZE)
    try {
      const response = await fetch("https://api.17track.net/track/v2.4/gettrackinfo", {
        method: "POST",
        headers: { "Content-Type": "application/json", "17token": env.TRACK17_API_KEY },
        body: JSON.stringify(gettrackinfoEntries(batch, carrier)),
      })
      if (!response.ok) continue
      const data: any = await response.json()
      if (data.code !== 0) continue
      if (Array.isArray(data.data?.accepted)) out.push(...data.data.accepted)
    } catch {
      // Best-effort per batch -- keep going with the rest.
    }
  }
  return out
}

// NOTE: 17TRACK's real gettrackinfo response has no `time_metrics.milestone`
// field at all -- confirmed directly against the live API on 2026-12-12 (a
// dashboard-confirmed Delivered order's own gettrackinfo response showed
// `time_metrics` with only day-count fields, no `milestone`). The actual
// per-stage event history lives at track_info.tracking.providers[].events[],
// each with a `stage` (Delivered, OutForDelivery, Arrival, ...), not
// `key_stage`. See track-order.js and cron-track17-refresh.ts for where
// that's parsed; this just needs to know whether a shipment has anything
// real to show yet.
function hasRealStatus(shipment: any): boolean {
  const status = shipment?.track_info?.latest_status?.status
  if (typeof status === "string" && status && status !== "NotFound") return true
  const providers = shipment?.track_info?.tracking?.providers
  if (!Array.isArray(providers)) return false
  return providers.some((p: any) => Array.isArray(p?.events) && p.events.length > 0)
}

// A single gettrackinfo call can come back with MORE THAN ONE entry for the
// same tracking number -- confirmed directly on a real order (Lindy Ramini's
// AP00863711239380): because every number gets registered twice (once plain
// auto-detect, once forced to carrier 100555/Intelcom (CA) for the CA
// fallback above), a plain no-carrier lookup returns BOTH registrations in
// one response, e.g. [{carrier:100555, status:"NotFound"}, {carrier:190271
// (Cainiao), status:"Delivered"}]. Using .find() here always grabbed
// whichever one 17TRACK listed first, which was consistently the empty
// Intelcom (CA) placeholder -- so every non-Canada order (the real carrier
// data sitting right next to it, unread) silently showed "just started
// tracking" forever, even fully delivered ones. This picks, among every
// entry that matches the number, the first one that actually has real
// status, and only falls back to the first entry at all if none do.
function pickMatch(entries: any[], n: string): any | undefined {
  const matches = entries.filter((s) => typeof s?.number === "string" && s.number.toUpperCase() === n.toUpperCase())
  if (!matches.length) return undefined
  return matches.find((m) => hasRealStatus(m)) || matches[0]
}

// Looks up every number's live status. For any number that comes back with
// nothing real from the plain (auto-detect) lookup -- not accepted, or
// accepted with no milestones yet, which is what a carrier-ambiguous
// number does even once registered -- retries the lookup once per known
// FALLBACK_CARRIER_CODES entry and keeps whichever answer actually has
// data. Returns a map keyed by the number in upper case.
export async function lookupTrack17WithFallbacks(env: Track17Env, numbers: string[]): Promise<Map<string, any>> {
  const clean = Array.from(new Set(numbers.map((n) => (typeof n === "string" ? n.trim() : "")).filter((n) => /^[A-Za-z0-9-]{5,100}$/.test(n))))
  const result = new Map<string, any>()
  if (!clean.length) return result
  const plain = await gettrackinfoRaw(env, clean)
  let unresolved = clean.filter((n) => {
    const match = pickMatch(plain, n)
    if (match && hasRealStatus(match)) { result.set(n.toUpperCase(), match); return false }
    return true
  })
  for (const carrier of FALLBACK_CARRIER_CODES) {
    if (!unresolved.length) break
    const withCarrier = await gettrackinfoRaw(env, unresolved, carrier)
    unresolved = unresolved.filter((n) => {
      const match = pickMatch(withCarrier, n)
      if (match && hasRealStatus(match)) { result.set(n.toUpperCase(), match); return false }
      return true
    })
  }
  return result
}
