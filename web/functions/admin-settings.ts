// Admin dashboard — Settings panel. Modeled on Shopify's own Settings page
// (General / Notifications / Taxes / Apps / Policies), scoped down to what
// this store actually has a lever for: a few editable toggles and
// reference numbers stored in D1 (store_settings — same key/value pattern
// as trendler_settings), plus read-only status of what's already
// configured via environment variables or hardcoded elsewhere in the code
// (mailbox addresses, tracking pixels, connected services, policy pages).
// Nothing here can leak a secret: integration "status" is a boolean (env
// var present or not), never the value itself.
//
// GET  — everything the Settings panel shows, in one call.
// POST — update one editable setting at a time: { key, value }.

import { hasValidSession } from './_lib/auth'
import { logActivity } from './_lib/activity-log'

interface Env {
  ORDERS_KV?: KVNamespace
  ORDERS_DB?: D1Database
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
  RESEND_API_KEY?: string
  TRACK17_API_KEY?: string
  META_PIXEL_ID?: string
  TIKTOK_PIXEL_CODE?: string
  GA4_MEASUREMENT_ID?: string
  GOOGLE_ADS_CONVERSION_ID?: string
}

// key -> { default, label } for every editable setting this panel knows
// about. Keeping the whitelist here means admin-settings.ts is the one
// place that decides what's a valid setting key — POST rejects anything
// else, so this table can never be used to stash arbitrary data in D1.
const SETTINGS: Record<string, { default: string; kind: 'bool' | 'number' | 'text' }> = {
  abandoned_reminders_enabled: { default: 'true', kind: 'bool' },
  // Mirrors abandoned_reminders_enabled's pattern — see
  // cron-delivery-followup.ts, the only place that reads it.
  delivery_followup_enabled: { default: 'true', kind: 'bool' },
  tax_rate_au_percent: { default: '10', kind: 'number' },
  tax_rate_nz_percent: { default: '15', kind: 'number' },
  ad_spend_buffer_per_sale: { default: '10', kind: 'number' },
  // Mirrors Shopify's Settings > General > Order processing > "Automatically
  // archive the order" checkbox — see admin-order-history.ts, which is the
  // only place that reads it (right after marking an order fulfilled).
  order_auto_archive_enabled: { default: 'false', kind: 'bool' },
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const settings: Record<string, string> = {}
  for (const key of Object.keys(SETTINGS)) settings[key] = SETTINGS[key].default

  if (env.ORDERS_DB) {
    try {
      const { results } = await env.ORDERS_DB.prepare('SELECT key, value FROM store_settings').all()
      for (const row of (results || []) as any[]) {
        if (Object.prototype.hasOwnProperty.call(SETTINGS, row.key)) settings[row.key] = row.value
      }
    } catch {
      // store_settings may not exist yet on a fresh DB before migrations run — fall back to defaults
    }
  }

  return reply({
    settings,
    general: {
      // These three mailboxes are fixed in admin-inbox.ts / Resend, not
      // editable from here — shown so the panel reads like a complete
      // settings page, same as Shopify's "Store contact details" card.
      customerInboxAddress: 'support@trendycatch.us',
      adminInboxAddress: 'robbie@trendycatch.us',
      bundleOrdersAddress: 'orders@trendycatch.us',
      currencyNote: 'Price/currency shown to each visitor is set automatically by their country (geolocation), not a single store default.',
    },
    integrations: {
      stripeAccount1: Boolean(env.STRIPE_SECRET_KEY),
      stripeAccount2: Boolean(env.STRIPE_SECRET_KEY_2),
      resendEmail: Boolean(env.RESEND_API_KEY),
      track17: Boolean(env.TRACK17_API_KEY),
      metaPixel: Boolean(env.META_PIXEL_ID),
      tiktokPixel: Boolean(env.TIKTOK_PIXEL_CODE),
      ga4: Boolean(env.GA4_MEASUREMENT_ID),
      googleAdsConversion: Boolean(env.GOOGLE_ADS_CONVERSION_ID),
    },
    policies: [
      { label: 'Privacy policy', path: '/privacy-policy.html' },
      { label: 'Terms of service', path: '/terms-of-service.html' },
      { label: 'Refund policy', path: '/refund-policy.html' },
      { label: 'Shipping policy', path: '/shipping-policy.html' },
    ],
  })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Settings storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const key = String(input?.key || '')
  const def = SETTINGS[key]
  if (!def) return reply({ error: 'Unknown setting' }, 400)

  let value = String(input?.value ?? '')
  if (def.kind === 'bool') {
    if (value !== 'true' && value !== 'false') return reply({ error: 'Expected true or false' }, 400)
  } else if (def.kind === 'number') {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0 || n > 100) return reply({ error: 'Expected a number between 0 and 100' }, 400)
    value = String(n)
  }

  const now = new Date().toISOString()
  const previous = await env.ORDERS_DB.prepare('SELECT value FROM store_settings WHERE key = ?').bind(key).first().catch(() => null)
  const previousValue = previous ? String((previous as any).value) : def.default

  await env.ORDERS_DB.prepare(
    `INSERT INTO store_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, value, now).run()

  if (previousValue !== value) {
    await logActivity(env, 'robbie@trendycatch.us', 'setting_changed', `settings:${key}`, { from: previousValue, to: value })
  }

  return reply({ ok: true, key, value })
}
