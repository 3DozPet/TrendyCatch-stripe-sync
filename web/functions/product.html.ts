// TEMP: minimal isolation test. Shadows the static product.html file and
// unconditionally rewrites its <title> via HTMLRewriter on next()'s
// response, with nothing else going on, to isolate whether the combination
// of "shadowing an existing static asset" + "next() + HTMLRewriter" is what
// fails (as opposed to HTMLRewriter alone, which already tested fine on a
// non-shadowed route, or shadowing alone, which already tested fine on
// admin.html.ts without HTMLRewriter).
export const onRequestGet: PagesFunction = async ({ next }) => {
  const response = await next()
  return new HTMLRewriter()
    .on("title", {
      element(el) {
        el.setInnerContent("SHADOW-TEST-OK")
      },
    })
    .transform(response)
}
