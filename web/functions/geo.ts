// GET /geo — tells the page which market the visitor is in, using
// Cloudflare's own edge geolocation (request.cf.country), the same trick used
// on the LunaHug/Pureglow pages. Falls back to AU for anywhere we don't sell to.
//
// Cached in a cookie for 30 days: Cloudflare's edge geolocation isn't fully
// stable for every visitor — VPNs, mobile carriers, and especially US/Canada
// border traffic can get routed through different edge PoPs between
// requests — so re-resolving fresh on every single page load (the previous
// behaviour) could show the SAME visitor a different country, and therefore
// a different price and currency, on a reload or a return visit. Once a
// visitor is assigned a country, this cookie keeps them on it instead of
// re-detecting every time, so the displayed price stays stable for them.
interface CfRequest extends Request {
  cf?: { country?: string }
}

const SUPPORTED = new Set(["AU", "NZ", "US", "CA", "EU"])

// Any of these real ISO country codes resolve to the single pseudo-market
// "EU": one EUR price list, one Stripe Checkout currency, and (via
// create-checkout.ts) Stripe Tax calculates each buyer's actual country-level
// VAT automatically from the real shipping address collected at checkout —
// the storefront only ever needs to know about the one "EU" bucket.
const EU_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
  "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK",
  "SI", "ES", "SE",
])

const COOKIE_NAME = "tc_country"
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30 // 30 days

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return undefined
}

export const onRequestGet: PagesFunction = async ({ request }) => {
  // A previously-assigned country wins over a fresh edge lookup, so the same
  // visitor keeps seeing the same market/price on every later request.
  const cached = readCookie(request.headers.get("Cookie"), COOKIE_NAME)
  if (cached && SUPPORTED.has(cached)) {
    return new Response(JSON.stringify({ country: cached }), {
      headers: { "content-type": "application/json" },
    })
  }

  const detected = (request as CfRequest).cf?.country ?? "AU"
  const resolved = SUPPORTED.has(detected) ? detected : EU_COUNTRIES.has(detected) ? "EU" : "AU"
  return new Response(JSON.stringify({ country: resolved }), {
    headers: {
      "content-type": "application/json",
      // HttpOnly: only this endpoint needs to read it back; no client script
      // needs to touch it. Secure + SameSite=Lax since the whole site is
      // served over HTTPS and this is same-site navigation only.
      "set-cookie": `${COOKIE_NAME}=${resolved}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; Secure; SameSite=Lax`,
    },
  })
}
