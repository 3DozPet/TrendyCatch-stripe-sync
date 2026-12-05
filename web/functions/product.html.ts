// GET /product.html?id=... — server-side SEO/share tags for product pages.
// (See git history for the full rationale comment; trimmed here while
// debugging why the rewrite wasn't applying live — DIAGNOSTIC BUILD.)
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

export const onRequestGet: PagesFunction<Env> = async ({ request, env, next }) => {
  const response = await next()
  try {
    const url = new URL(request.url)
    const id = url.searchParams.get("id")
    if (!id) {
      const h = new Headers(response.headers)
      h.set("x-tc-diag", "no-id")
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h })
    }

    const assetsReq = new Request(new URL("/products.json", url.origin).toString(), { method: "GET" })
    const productsRes = await env.ASSETS.fetch(assetsReq)
    if (!productsRes.ok) {
      const h = new Headers(response.headers)
      h.set("x-tc-diag", "products-json-status-" + productsRes.status)
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h })
    }
    const products = (await productsRes.json()) as Product[]
    const product = Array.isArray(products) ? products.find((p) => p.id === id) : undefined
    if (!product) {
      const h = new Headers(response.headers)
      h.set("x-tc-diag", "no-product-match-for-" + id)
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h })
    }

    const title = `${product.title} — TrendyCatch`
    const description = product.hook || product.title
    const canonicalUrl = `${url.origin}/product.html?id=${encodeURIComponent(product.id)}`
    const images = (product.images && product.images.length ? product.images : [product.image]).filter(
      (v): v is string => Boolean(v),
    )
    const image = images[0] || `${url.origin}/images/og-default.jpg`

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
          el.append(`<link rel="canonical" href="${canonicalUrl.replace(/"/g, "&quot;")}" />`, { html: true })
        },
      })
      .transform(response)

    const outHeaders = new Headers(rewritten.headers)
    outHeaders.set("x-tc-diag", "rewritten-for-" + id)
    return new Response(rewritten.body, { status: rewritten.status, statusText: rewritten.statusText, headers: outHeaders })
  } catch (err) {
    const h = new Headers(response.headers)
    h.set("x-tc-diag", "error:" + String((err as Error)?.message || err).slice(0, 180))
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers: h })
  }
}
