// Per-visitor "my own 3-hour window" flash-discount timer.
//
// Unlike a single clock the whole site shares, this starts the moment a
// shopper actually lands on the product page -- clicking the ad link, a
// bookmark, wherever -- not at some fixed UTC time nobody chose. Everyone
// gets a fresh 3-hour window once per calendar day (UTC): land on the page,
// your own clock starts (or keeps running, if you already started one
// today); come back later the SAME day after it's run out and you get
// nothing until a new UTC day begins and you land on the page again.
//
// Signed, stateless cookie (HMAC over {productId, day, start}), same
// technique as customer-auth.ts's session cookie: nothing to look up in a
// database to verify it, and a tampered/forged cookie just fails
// verification -- treated exactly like "no cookie yet" (a fresh window
// starts), never as a crash or an exploit. The one thing a shopper truly
// cannot do by editing the cookie client-side is extend an
// already-ticking window: they can only unsign it (reset to "not started")
// or try to forge a fresh one, which requires the secret this file keeps in
// KV and never exposes.

const SECRET_KEY = "flash:timer_secret"
const COOKIE_PREFIX = "tc_flash_"
// Covers one UTC day's cookie plus buffer on both sides so it never expires
// mid-window from the browser's own clock running slightly fast/slow.
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 36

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

// One cookie per product (not one shared cookie for the whole site) so a
// future second product with its own flashDiscount config gets its own
// independent per-visitor clock, never confused with this one's.
function cookieName(productId: string): string {
  return COOKIE_PREFIX + productId.replace(/[^a-zA-Z0-9_-]/g, "")
}

export interface FlashCookiePayload {
  p: string // product id, redundant with the cookie's own name but kept in
  // the signed payload so a forged/copied cookie can't be replayed under a
  // different product's name
  day: string // UTC date this window belongs to, "YYYY-MM-DD"
  start: number // ms epoch when this visitor's window started
}

export function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10)
}

// Builds the Set-Cookie header value for a brand-new window starting right
// now. Not HttpOnly: product.html's own script reads it (via document.cookie)
// to show the live per-visitor countdown without an extra round trip to the
// server just to ask "is it still running?".
export async function createFlashCookie(kv: KVNamespace, productId: string, day: string): Promise<string> {
  const payload: FlashCookiePayload = { p: productId, day, start: Date.now() }
  const encoded = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)))
  const sig = await hmac(await getSecret(kv), encoded)
  return `${cookieName(productId)}=${encoded}.${sig}; Path=/; Secure; SameSite=Lax; Max-Age=${COOKIE_MAX_AGE_SECONDS}`
}

// Verifies and decodes an existing cookie for this product, or returns null
// if there isn't one, it's malformed, it's signed for a different product,
// or its signature doesn't check out (tampered or forged without the
// secret).
export async function verifyFlashCookie(request: Request, kv: KVNamespace, productId: string): Promise<FlashCookiePayload | null> {
  const value = parseCookies(request.headers.get("Cookie"))[cookieName(productId)]
  if (!value) return null
  const dot = value.indexOf(".")
  if (dot === -1) return null
  const payload = value.slice(0, dot)
  const sig = value.slice(dot + 1)
  const expected = await hmac(await getSecret(kv), payload)
  if (expected !== sig) return null
  try {
    const parsed = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)))
    if (typeof parsed?.p !== "string" || typeof parsed?.day !== "string" || typeof parsed?.start !== "number") return null
    if (parsed.p !== productId) return null
    return parsed as FlashCookiePayload
  } catch {
    return null
  }
}

// True only while this specific shopper's own window (started whenever they
// first landed on the page today) is still running: same UTC day as the
// cookie says, and under windowHours since their own start timestamp. A
// cookie left over from a previous day never counts, however recently it
// was issued -- the window resets to "not started" at every new UTC day.
export function isWithinOwnWindow(cookie: FlashCookiePayload | null, windowHours: number, now = Date.now()): boolean {
  if (!cookie) return false
  if (cookie.day !== todayUtcDate()) return false
  return now - cookie.start < windowHours * 60 * 60 * 1000
}
