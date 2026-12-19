// GET /product.html?id=... — server-side SEO/share tags for product pages.
//
// product.html is one static file reused for every product via a ?id=
// query string; the real per-product <title>, canonical link, Open
// Graph/Twitter tags and Product JSON-LD were previously set only by
// client-side JS once products.json loaded (see the "Per-product canonical"
// block in product.html's own script). That works for a crawler that
// executes JavaScript, but social link-preview bots (Facebook, X/Twitter,
// Pinterest, iMessage, Slack) do not run JS at all, so every shared product
// link showed the generic "TrendyCatch" placeholder title/description/image
// instead of the actual product — and search engines got no canonical hint
// until a render pass completed. This rewrites the real static HTML
// response with the correct per-product tags server-side, so every crawler
// (JS or not) sees the right ones immediately.
//
// IMPORTANT (found the hard way): fetch the static page via
// `env.ASSETS.fetch()`, never via `next()`. For a route that a Function
// shadows (a static file of the same name exists, e.g. product.html next to
// product.html.ts), next()'s Response can be piped straight back out
// unmodified, but passing it through `new HTMLRewriter().transform(...)`
// silently no-ops — no thrown error, no sign of anything, the untouched
// static page just serves through. A fresh env.ASSETS.fetch() of the exact
// same file does not have this problem and rewrites correctly. Confirmed by
// isolation testing: HTMLRewriter alone works fine (on a route with no
// static counterpart); shadowing alone works fine (admin.html.ts, which
// never touches HTMLRewriter); only the combination of shadowing + piping
// next()'s response through HTMLRewriter fails silently.
import { createFlashCookie, todayUtcDate, verifyFlashCookie } from "./_lib/flash-timer"

interface Product {
  id: string
  title: string
  hook?: string
  images?: string[]
  image?: string
  prices?: Record<string, number>
  // Daily flash-clearance discount: when present, this visitor's own
  // 3-hour (or whatever windowHours says) countdown starts the moment they
  // land on this page -- see the flash-timer cookie logic below and
  // _lib/flash-timer.ts for the full reasoning.
  flashDiscount?: { windowHours?: number }
}

interface Env {
  ASSETS: Fetcher
  ORDERS_KV?: KVNamespace
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const url = new URL(request.url)
  const id = url.searchParams.get("id")

  const pageReq = new Request(url.toString(), { method: "GET" })
  const response = await env.ASSETS.fetch(pageReq)

  if (!id) return response
  if (!response.ok) return response

  const contentType = response.headers.get("content-type") || ""
  if (!contentType.includes("text/html")) return response

  let product: Product | undefined
  try {
    const productsReq = new Request(new URL("/products.json", url.origin).toString(), { method: "GET" })
    const productsRes = await env.ASSETS.fetch(productsReq)
    if (productsRes.ok) {
      const products = (await productsRes.json()) as Product[]
      product = Array.isArray(products) ? products.find((p) => p.id === id) : undefined
    }
  } catch {
    // fall through and serve the static page untouched
  }
  if (!product) return response

  const title = `${product.title} — TrendyCatch`
  const description = product.hook || product.title
  const canonicalUrl = `${url.origin}/product.html?id=${encodeURIComponent(product.id)}`
  const images = (product.images && product.images.length ? product.images : [product.image]).filter(
    (v): v is string => Boolean(v),
  )
  const image = images[0] || `${url.origin}/images/og-default.jpg`
  const country = ["AU", "NZ", "US", "CA", "EU"].find((c) => {
    const cookie = request.headers.get("Cookie") || ""
    return cookie.split(";").some((part) => part.trim() === `tc_country=${c}`)
  })
  const CURRENCY: Record<string, string> = { AU: "AUD", NZ: "NZD", US: "USD", CA: "CAD", EU: "EUR" }
  const price = country ? product.prices?.[country] : undefined
  const resolvedPrice = typeof price === "number" ? price : product.prices?.AU
  const currency = country ? CURRENCY[country] : "AUD"
  const canonicalAttr = canonicalUrl.replace(/"/g, "&quot;")

  const ld: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.title,
    description,
    image: images.length ? images : [image],
    brand: { "@type": "Brand", name: "TrendyCatch" },
  }
  if (typeof resolvedPrice === "number") {
    ld.offers = {
      "@type": "Offer",
      url: canonicalUrl,
      priceCurrency: currency,
      price: resolvedPrice,
      availability: "https://schema.org/InStock",
    }
  }
  const ldJson = JSON.stringify(ld).replace(/</g, "\\u003c")

  const rewritten = new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent(title)
      },
    })
    .on('meta[name="description"]', {
      element(el) {
        el.setAttribute("content", description)
      },
    })
    .on('meta[property="og:title"]', {
      element(el) {
        el.setAttribute("content", title)
      },
    })
    .on('meta[property="og:description"]', {
      element(el) {
        el.setAttribute("content", description)
      },
    })
    .on('meta[property="og:url"]', {
      element(el) {
        el.setAttribute("content", canonicalUrl)
      },
    })
    .on('meta[property="og:image"]', {
      element(el) {
        el.setAttribute("content", image)
      },
    })
    .on('meta[name="twitter:title"]', {
      element(el) {
        el.setAttribute("content", title)
      },
    })
    .on('meta[name="twitter:description"]', {
      element(el) {
        el.setAttribute("content", description)
      },
    })
    .on("head", {
      element(el) {
        el.append(`<link rel="canonical" href="${canonicalAttr}" />`, { html: true })
        el.append(`<script type="application/ld+json">${ldJson}</script>`, { html: true })
      },
    })
    .transform(response)

  // Flash-clearance "my own 3-hour window" timer: starts the moment THIS
  // shopper lands on the page (not a fixed clock the whole site shares).
  // Only ever issued for a product that actually configures flashDiscount
  // (right now just this one) -- every other product gets no such cookie.
  // A visit with no existing cookie, or one left over from a previous UTC
  // day, gets a brand-new window starting right now; a visit that already
  // has today's cookie is left untouched so an existing window keeps
  // ticking down instead of being restarted by every page refresh.
  // Default stock-clearance window: every product gets this unless it
  // explicitly sets its own flashDiscount, or opts out with
  // `flashDiscount: false` / `null` in its catalog entry. Keeps the cookie
  // issuance (and so the live countdown) applied store-wide without having
  // to edit every product. Must mirror web/product.html's client-side
  // DEFAULT_FLASH_DISCOUNT and create-checkout.ts's own copy.
  if (product && !Object.prototype.hasOwnProperty.call(product, "flashDiscount")) {
    product.flashDiscount = { windowHours: 3 }
  }

  if (product.flashDiscount && env.ORDERS_KV) {
    try {
      const existing = await verifyFlashCookie(request, env.ORDERS_KV, product.id)
      const today = todayUtcDate()
      if (!existing || existing.day !== today) {
        const setCookie = await createFlashCookie(env.ORDERS_KV, product.id, today)
        const withCookie = new Response(rewritten.body, rewritten)
        withCookie.headers.append("Set-Cookie", setCookie)
        return withCookie
      }
    } catch {
      // Best-effort only -- a KV hiccup here must never break the page.
    }
  }

  return rewritten
}
