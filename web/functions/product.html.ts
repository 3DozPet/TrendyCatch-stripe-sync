// GET /product.html?id=... — server-side SEO/share tags for product pages.
// product.html is one static file reused for every product via a ?id=
// query string; the real per-product <title>, canonical link, Open
// Graph/Twitter tags and Product JSON-LD were previously set only by
// client-side JS once products.json loaded. That works for a crawler that
// executes JavaScript, but social link-preview bots (Facebook, X/Twitter,
// Pinterest, iMessage, Slack) do not run JS at all, so every shared product
// link showed the generic "TrendyCatch" placeholder instead of the actual
// product. This rewrites the static HTML response with the correct
// per-product tags server-side, via HTMLRewriter, so every crawler sees the
// right ones immediately. IMPORTANT: every return path uses
// `new HTMLRewriter()...transform(response)` on the *original* next()
// response — never a manually reconstructed `new Response(response.body,
// ...)`, which appears to throw inside this runtime and silently reverts to
// serving the static asset untouched with no trace of this function having
// run (that was the root cause of this function doing nothing at all on a
// previous version, diagnosed by elimination against a throwaway route that
// had no static-asset counterpart).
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

function withDiag(response: Response, note: string): Response {
  return new HTMLRewriter()
    .on("head", {
      element(el) {
        el.append(`<!-- tc-diag: ${note.replace(/-->/g, "")} -->`, { html: true })
      },
    })
    .transform(response)
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env, next }) => {
  const response = await next()
  const url = new URL(request.url)
  const id = url.searchParams.get("id")

  if (!id) return withDiag(response, "no-id")
  if (!response.ok) return withDiag(response, "upstream-not-ok-" + response.status)

  const contentType = response.headers.get("content-type") || ""
  if (!contentType.includes("text/html")) return withDiag(response, "not-html-" + contentType)

  let product: Product | undefined
  try {
    const assetsReq = new Request(new URL("/products.json", url.origin).toString(), { method: "GET" })
    const productsRes = await env.ASSETS.fetch(assetsReq)
    if (productsRes.ok) {
      const products = (await productsRes.json()) as Product[]
      product = Array.isArray(products) ? products.find((p) => p.id === id) : undefined
    } else {
      return withDiag(response, "products-json-status-" + productsRes.status)
    }
  } catch (err) {
    return withDiag(response, "fetch-error-" + String((err as Error)?.message || err).slice(0, 120))
  }

  if (!product) return withDiag(response, "no-match-" + id)

  const title = `${product.title} — TrendyCatch`
  const description = product.hook || product.title
  const canonicalUrl = `${url.origin}/product.html?id=${encodeURIComponent(product.id)}`
  const images = (product.images && product.images.length ? product.images : [product.image]).filter(
    (v): v is string => Boolean(v),
  )
  const image = images[0] || `${url.origin}/images/og-default.jpg`
  const canonicalAttr = canonicalUrl.replace(/"/g, "&quot;")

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
        el.append(`<link rel="canonical" href="${canonicalAttr}" />`, { html: true })
        el.append(`<!-- tc-diag: rewritten-${id} -->`, { html: true })
      },
    })
    .transform(response)
}
