// TEMP: isolation test #2. Instead of `next()`, fetch the static asset
// directly via env.ASSETS.fetch() and rewrite THAT response, to check
// whether next()'s response specifically is what HTMLRewriter chokes on
// (vs. a fresh fetch of the same static file via the ASSETS binding).
interface Env {
  ASSETS: Fetcher
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const assetReq = new Request(request.url, { method: "GET" })
  const response = await env.ASSETS.fetch(assetReq)
  return new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent("SHADOW-TEST-OK-V2")
      },
    })
    .transform(response)
}
