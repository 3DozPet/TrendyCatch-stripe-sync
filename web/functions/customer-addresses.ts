// /customer-addresses — the signed-in customer's saved shipping address
// book: GET lists them, POST creates or updates one, DELETE removes one.
// Gated by the same session cookie the magic-link and password-login flows
// both produce, so it works no matter which way someone signed in — and,
// like customer-orders.ts, every query is scoped to the signed-in session's
// own email (never a client-supplied one), so one customer can never read or
// touch another's addresses.
//
// The address marked default is also pushed to a Stripe Customer object (one
// per email, created the first time this runs for them and reused after).
// create-checkout.ts then hands that Customer to a new Checkout Session so
// Stripe's own hosted page shows up pre-filled with name/phone/shipping —
// this is the one place that data leaves our own database, and only ever to
// Stripe, over the same API key the store's checkout already uses.

import { getCustomerSession } from "./_lib/customer-auth"

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
}

interface AddressInput {
  id?: number
  label?: string
  fullName?: string
  phone?: string
  addressLine1?: string
  addressLine2?: string
  city?: string
  region?: string
  postalCode?: string
  country?: string
  isDefault?: boolean
}

// AU/NZ/US/CA plus every real EU member-state code (same 27 as
// create-checkout.ts's EU_MEMBER_COUNTRIES) — a saved address always needs
// its own real country, never the storefront's single "EU" pricing bucket.
const ALLOWED_COUNTRIES = new Set([
  "AU", "NZ", "US", "CA",
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR",
  "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK",
  "SI", "ES", "SE",
])

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)
  const email = await getCustomerSession(request, env.ORDERS_KV)
  if (!email) return json({ error: "Please sign in." }, 401)

  const rows = await env.ORDERS_DB.prepare(
    `SELECT id, label, full_name, phone, address_line1, address_line2, city, region, postal_code, country, is_default
     FROM customer_addresses WHERE customer_email = ? ORDER BY is_default DESC, id DESC`
  ).bind(email).all()

  return json({ addresses: (rows.results || []).map(toClientAddress) })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)
  const email = await getCustomerSession(request, env.ORDERS_KV)
  if (!email) return json({ error: "Please sign in." }, 401)

  let body: AddressInput = {}
  try {
    body = await request.json()
  } catch {
    return json({ error: "Invalid request." }, 400)
  }

  const fullName = (body.fullName || "").trim().slice(0, 200)
  const addressLine1 = (body.addressLine1 || "").trim().slice(0, 200)
  const city = (body.city || "").trim().slice(0, 120)
  const country = (body.country || "").trim().toUpperCase()
  if (!fullName || !addressLine1 || !city || !ALLOWED_COUNTRIES.has(country)) {
    return json({ error: "Please fill in name, address, city and a valid country." }, 400)
  }

  const label = (body.label || "").trim().slice(0, 60) || null
  const phone = (body.phone || "").trim().slice(0, 40) || null
  const addressLine2 = (body.addressLine2 || "").trim().slice(0, 200) || null
  const region = (body.region || "").trim().slice(0, 120) || null
  const postalCode = (body.postalCode || "").trim().slice(0, 20) || null
  const now = new Date().toISOString()

  // Make sure a customers row exists for this email — a customer who has
  // only ever used the magic-link flow has no row at all until this moment.
  await env.ORDERS_DB.prepare(
    "INSERT INTO customers (email, created_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(email) DO NOTHING"
  ).bind(email, now, now).run()

  const existingCount = await env.ORDERS_DB.prepare("SELECT COUNT(*) AS n FROM customer_addresses WHERE customer_email = ?").bind(email).first<{ n: number }>()
  const makeDefault = body.isDefault === true || !existingCount || existingCount.n === 0

  let addressId = typeof body.id === "number" ? body.id : undefined
  if (addressId) {
    // Ownership check: only ever update a row that is both this id AND
    // belongs to the signed-in email — never trust the id alone.
    const owned = await env.ORDERS_DB.prepare("SELECT id FROM customer_addresses WHERE id = ? AND customer_email = ?").bind(addressId, email).first()
    if (!owned) return json({ error: "Address not found." }, 404)
    await env.ORDERS_DB.prepare(
      `UPDATE customer_addresses SET label=?, full_name=?, phone=?, address_line1=?, address_line2=?, city=?, region=?, postal_code=?, country=?, updated_at=? WHERE id = ? AND customer_email = ?`
    ).bind(label, fullName, phone, addressLine1, addressLine2, city, region, postalCode, country, now, addressId, email).run()
  } else {
    const inserted = await env.ORDERS_DB.prepare(
      `INSERT INTO customer_addresses (customer_email, label, full_name, phone, address_line1, address_line2, city, region, postal_code, country, is_default, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
    ).bind(email, label, fullName, phone, addressLine1, addressLine2, city, region, postalCode, country, now, now).run()
    addressId = Number(inserted.meta.last_row_id)
  }

  if (makeDefault && addressId) {
    await env.ORDERS_DB.prepare("UPDATE customer_addresses SET is_default = 0 WHERE customer_email = ?").bind(email).run()
    await env.ORDERS_DB.prepare("UPDATE customer_addresses SET is_default = 1 WHERE id = ? AND customer_email = ?").bind(addressId, email).run()

    // Best-effort: sync the new default to Stripe so checkout can prefill
    // it. Never blocks the address save itself if Stripe is unreachable or
    // misconfigured — the address book is still useful on its own.
    if (env.STRIPE_SECRET_KEY) {
      try {
        await syncStripeCustomer(env, email, { fullName, phone, addressLine1, addressLine2, city, region, postalCode, country })
      } catch (err) {
        console.error("Stripe customer sync failed:", err instanceof Error ? err.message : err)
      }
    }
  }

  const rows = await env.ORDERS_DB.prepare(
    `SELECT id, label, full_name, phone, address_line1, address_line2, city, region, postal_code, country, is_default
     FROM customer_addresses WHERE customer_email = ? ORDER BY is_default DESC, id DESC`
  ).bind(email).all()

  return json({ ok: true, addresses: (rows.results || []).map(toClientAddress) })
}

export const onRequestDelete: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return json({ error: "Server not configured." }, 500)
  const email = await getCustomerSession(request, env.ORDERS_KV)
  if (!email) return json({ error: "Please sign in." }, 401)

  const id = Number(new URL(request.url).searchParams.get("id"))
  if (!id) return json({ error: "Missing address id." }, 400)

  await env.ORDERS_DB.prepare("DELETE FROM customer_addresses WHERE id = ? AND customer_email = ?").bind(id, email).run()

  const rows = await env.ORDERS_DB.prepare(
    `SELECT id, label, full_name, phone, address_line1, address_line2, city, region, postal_code, country, is_default
     FROM customer_addresses WHERE customer_email = ? ORDER BY is_default DESC, id DESC`
  ).bind(email).all()

  return json({ ok: true, addresses: (rows.results || []).map(toClientAddress) })
}

async function syncStripeCustomer(
  env: Env,
  email: string,
  addr: { fullName: string; phone: string | null; addressLine1: string; addressLine2: string | null; city: string; region: string | null; postalCode: string | null; country: string }
): Promise<void> {
  const stripeSecretKey = (env.STRIPE_SECRET_KEY || "").trim()
  const headers = { Authorization: `Bearer ${stripeSecretKey}`, "Content-Type": "application/x-www-form-urlencoded" }

  const row = await env.ORDERS_DB!.prepare("SELECT stripe_customer_id FROM customers WHERE email = ?").bind(email).first<{ stripe_customer_id: string | null }>()

  const params = new URLSearchParams()
  params.set("email", email)
  params.set("name", addr.fullName)
  if (addr.phone) params.set("phone", addr.phone)
  params.set("shipping[name]", addr.fullName)
  if (addr.phone) params.set("shipping[phone]", addr.phone)
  params.set("shipping[address][line1]", addr.addressLine1)
  if (addr.addressLine2) params.set("shipping[address][line2]", addr.addressLine2)
  params.set("shipping[address][city]", addr.city)
  if (addr.region) params.set("shipping[address][state]", addr.region)
  if (addr.postalCode) params.set("shipping[address][postal_code]", addr.postalCode)
  params.set("shipping[address][country]", addr.country)
  params.set("address[line1]", addr.addressLine1)
  if (addr.addressLine2) params.set("address[line2]", addr.addressLine2)
  params.set("address[city]", addr.city)
  if (addr.region) params.set("address[state]", addr.region)
  if (addr.postalCode) params.set("address[postal_code]", addr.postalCode)
  params.set("address[country]", addr.country)

  let customerId = row?.stripe_customer_id || undefined
  let res: Response
  if (customerId) {
    res = await fetch(`https://api.stripe.com/v1/customers/${customerId}`, { method: "POST", headers, body: params.toString() })
    if (!res.ok) customerId = undefined // fall through to create if the stored id is stale/invalid
  }
  if (!customerId) {
    res = await fetch("https://api.stripe.com/v1/customers", { method: "POST", headers, body: params.toString() })
    const created: any = await res.json()
    if (!res.ok || !created?.id) throw new Error(created?.error?.message || "Stripe customer create failed")
    customerId = created.id
    const now = new Date().toISOString()
    await env.ORDERS_DB!.prepare("UPDATE customers SET stripe_customer_id = ?, updated_at = ? WHERE email = ?").bind(customerId, now, email).run()
  }
}

function toClientAddress(row: Record<string, unknown>) {
  return {
    id: row.id,
    label: row.label,
    fullName: row.full_name,
    phone: row.phone,
    addressLine1: row.address_line1,
    addressLine2: row.address_line2,
    city: row.city,
    region: row.region,
    postalCode: row.postal_code,
    country: row.country,
    isDefault: Boolean(row.is_default),
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } })
}
