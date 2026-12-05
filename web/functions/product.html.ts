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
// (JS or not) sees the right ones immediately. The client-side JS in
// product.html is left in place as a harmless no-op fallback for the rare
// case this function doesn't run.
interface Product {
  id: string
  title: string
  hook?: string
  images?: string[]
  image?: string
  prices?: Record<string, number>
}

interface Env {
  ASSETS: Fetcher
}

const CURRENCY: Record<string, string> = { AU: "AUD", NZ: "NZD", US: "USD", CA: "CAD", EU: "EUR" }

function readCookieCountry(header: string | null): string {
  if (!header) return "AU"
  for (const part of header.split(";")) {
    const idx = part.indexOf("=")
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === "tc_country") {
      const v = part.slice(idx + 1).trim()
      return CURRENCY[v] ? v : "AU"
    }
  }
  return "AU"
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env, next }) => {
  const response = await next()
  // TEMP DIAGNOSTIC: confirms this function actually executes for a given
  // request, independent of whether a product match is found below. Remove
  // once the per-product tag rewrite is confirmed live.
  const diag = new Headers(response.headers)
  diag.set("x-tc-product-fn", "hit")
  const response2 = new Response(response.body, { status: response.status, headers: diag })
  const url = new URL(request.url)
  const id = url.searchParams.get("id")
  if (!id) return response2
  if (!response2.ok) return response2
  const contentType = response.headers.get("content-type") || ""
  if (!contentType.includes("text/html")) return response2

  let product: Product | undefined
  try {
    const productsRes = await env.ASSETS.fetch(new URL("/products.json", url.origin))
    if (productsRes.ok) {
      const products = (await productsRes.json()) as Product[]
      product = Array.isArray(products) ? products.find((p) => p.id === id) : undefined
    }
  } catch {
    // If products.json can't be read for any reason, fall through and
    // serve the static page untouched rather than erroring the request.
  }
  if (!product) return response2

  const title = `${product.title} — TrendyCatch`
  const description = product.hook || product.title
  const canonicalUrl = `${url.origin}/product.html?id=${encodeURIComponent(product.id)}`
  const images = (product.images && product.images.length ? product.images : [product.image]).filter(
    (v): v is string => Boolean(v),
  )
  const image = images[0] || `${url.origin}/images/og-default.jpg`
  const country = readCookieCountry(request.headers.get("Cookie"))
  const price = product.prices?.[country] ?? product.prices?.AU
  const currency = CURRENCY[country] ?? "AUD"

  const ld: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: product.title,
    description,
    image: images.length ? images : [image],
    brand: { "@type": "Brand", name: "TrendyCatch" },
  }
  if (typeof price === "number") {
    ld.offers = {
      "@type": "Offer",
      url: canonicalUrl,
      priceCurrency: currency,
      price,
      availability: "https://schema.org/InStock",
    }
  }

  const uA = escapeAttr(canonicalUrl)

  return new HTMLRewriter()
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
        el.append(`<link rel="canonical" href="${uA}" />`, { html: true })
        el.append(
          `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`,
          { html: true },
        )
      },
    })
    .transform(response2)
}
