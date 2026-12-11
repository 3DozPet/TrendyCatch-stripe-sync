// Shared product-catalog helpers for the Products panel (admin-products.ts,
// admin-product-save.ts, admin-product-delete.ts) and the public
// products.json.ts endpoint they all feed.
//
// The catalog lives in one of two places at any moment, never split
// between them:
//   - Nothing in the `products` D1 table yet -> the original static
//     web/products.json file is the whole catalog, read through the Pages
//     Functions ASSETS binding (bypasses this same route's own Function,
//     so it always reaches the real static file, never a redirect loop).
//   - Any rows in `products` -> D1 is the whole catalog. The first save or
//     delete made from the dashboard copies every product from the static
//     file into D1 (ensureProductsSeeded) before applying that one change,
//     so D1 is never a partial copy.

export interface ProductsEnv {
  ORDERS_DB?: D1Database
  ASSETS?: Fetcher
}

async function fetchStaticProducts(env: ProductsEnv, requestUrl: string): Promise<any[]> {
  if (!env.ASSETS) return []
  try {
    const res = await env.ASSETS.fetch(new URL('/products.json', requestUrl))
    if (!res.ok) return []
    const data = await res.json()
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

export async function getAllProducts(env: ProductsEnv, requestUrl: string): Promise<any[]> {
  if (env.ORDERS_DB) {
    try {
      const { results } = await env.ORDERS_DB.prepare('SELECT data_json FROM products ORDER BY position ASC, id ASC').all()
      if (results && results.length) {
        return (results as any[]).map((row) => JSON.parse(row.data_json))
      }
    } catch {
      // products table not migrated yet on a fresh database -- fall through to the static file
    }
  }
  return fetchStaticProducts(env, requestUrl)
}

// Copies the full static catalog into D1 if the table is still empty. Safe
// to call on every save/delete -- a no-op once D1 already holds the
// catalog. Never called from the public products.json.ts read path: a
// plain visit to the storefront must never write anything.
export async function ensureProductsSeeded(env: ProductsEnv, requestUrl: string): Promise<void> {
  if (!env.ORDERS_DB) return
  let count = 0
  try {
    const row = await env.ORDERS_DB.prepare('SELECT COUNT(*) AS n FROM products').first()
    count = Number((row as any)?.n || 0)
  } catch {
    return // table not migrated yet
  }
  if (count > 0) return

  const products = await fetchStaticProducts(env, requestUrl)
  if (!products.length) return
  const now = new Date().toISOString()
  const stmts = products.map((p, i) =>
    env.ORDERS_DB!.prepare('INSERT INTO products (id, data_json, position, updated_at) VALUES (?, ?, ?, ?)')
      .bind(String(p.id), JSON.stringify(p), i, now)
  )
  await env.ORDERS_DB.batch(stmts)
}
