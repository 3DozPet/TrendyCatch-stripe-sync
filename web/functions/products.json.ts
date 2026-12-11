// GET /products.json — the storefront's product catalog. Public, no
// session required (same as the static file this replaces). Pages
// Functions take priority over a static file at the same path, so this
// now serves every request that used to go straight to the static
// web/products.json — see _lib/products.ts for where the data actually
// comes from (D1 once the dashboard's Products panel has been used to add
// or edit anything, the original static file until then).
import { getAllProducts } from './_lib/products'

interface Env {
  ORDERS_DB?: D1Database
  ASSETS?: Fetcher
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  const products = await getAllProducts(env, request.url)
  return new Response(JSON.stringify(products), {
    headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' },
  })
}
