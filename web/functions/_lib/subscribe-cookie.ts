// Signed, stateless "this browser has subscribed" cookie — same technique
// as flash-timer.ts's per-visitor window cookie and customer-auth.ts's
// session cookie: nothing to look up in a database to verify it, and a
// tampered/forged cookie just fails verification (treated exactly like "no
// cookie yet"), never as a crash or an exploit.
//
// What it's for: the flash-clearance discount on product.html is only ever
// issued at checkout (see create-checkout.ts) to a shopper who has
// subscribed via /subscribe — no email on file, no discount, however long
// their flash-timer window has been running. subscribe.ts sets this cookie
// the moment a signup succeeds; create-checkout.ts verifies it alongside
// the existing time-window check before creating the flash coupon.
//
// One cookie for the whole site (not per-product, unlike flash-timer.ts's
// cookie) — subscribing once unlocks the flash discount on every product,
// which matches how /subscribe itself works (one subscriber list, not one
// per product).
//
// HttpOnly: nothing on the client needs to read this cookie's value — the
// client-side "have I subscribed" UI state (showing the inline unlock
// form vs. the live countdown) is tracked separately in localStorage
// (tc_subscribed), set right after a successful /subscribe call. This
// cookie exists purely for the server to verify at checkout time, so it's
// not exposed to page JS or readable/forgeable via document.cookie.

const SECRET_KEY = "subscribe:cookie_secret"
const COOKIE_NAME = "tc_subscribed"
// Generous but not forever: a year covers any realistic repeat-visit gap
// without the cookie needing to be refreshed on every single visit.
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365

function b64urlEncode(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let bin = ""
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i])
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function b64urlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4)
  const bin = atob(padded)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return arr
}

async function getSecret(kv: KVNamespace): Promise<Uint8Array> {
  let raw = await kv.get(SECRET_KEY)
  if (!raw) {
    raw = b64urlEncode(crypto.getRandomValues(new Uint8Array(32)))
    await kv.put(SECRET_KEY, raw)
  }
  return b64urlDecode(raw)
}

async function hmac(key: Uint8Array, message: string): Promise<string> {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message))
  return b64urlEncode(sig)
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  return out
}

// Builds the Set-Cookie header value for a brand-new "subscribed" cookie.
// subscribedAt is kept in the signed payload (rather than signing a bare
// constant) purely so two subscribe events are never bit-for-bit identical
// signatures, and in case a future need to expire/compare it comes up.
export async function createSubscribedCookie(kv: KVNamespace): Promise<string> {
  const payload = { subscribedAt: Date.now() }
  const encoded = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)))
  const sig = await hmac(await getSecret(kv), encoded)
  return `${COOKIE_NAME}=${encoded}.${sig}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}`
}

// Returns true only if a validly-signed subscribed cookie is present —
// false for no cookie, a malformed one, or one whose signature doesn't
// check out (tampered or forged without the secret in KV).
export async function hasSubscribedCookie(request: Request, kv: KVNamespace): Promise<boolean> {
  const value = parseCookies(request.headers.get("Cookie"))[COOKIE_NAME]
  if (!value) return false
  const dot = value.indexOf(".")
  if (dot === -1) return false
  const payload = value.slice(0, dot)
  const sig = value.slice(dot + 1)
  const expected = await hmac(await getSecret(kv), payload)
  if (expected !== sig) return false
  try {
    const parsed = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)))
    return typeof parsed?.subscribedAt === "number"
  } catch {
    return false
  }
}
