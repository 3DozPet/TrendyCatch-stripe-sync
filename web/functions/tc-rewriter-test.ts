// Throwaway: isolates whether HTMLRewriter itself works in this deployment,
// independent of product.html.ts's other logic. Remove once resolved.
export const onRequestGet: PagesFunction = async () => {
  const base = new Response("<html><head><title>orig</title></head><body>hi</body></html>", {
    headers: { "content-type": "text/html; charset=utf-8" },
  })
  return new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent("rewritten-ok")
      },
    })
    .transform(base)
}
