// GET /admin-products — feeds the dashboard's Products panel. Session-gated
// (unlike the public /products.json), and always reflects the current
// catalog whether it's still the static file or already in D1 — see
// _lib/products.ts.

import { hasValidSession } from './_lib/auth'
import { getAllProducts } from './_lib/products'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  ASSETS?: Fetcher
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const products = await getAllProducts(env, request.url)
  return reply({ products })
}
