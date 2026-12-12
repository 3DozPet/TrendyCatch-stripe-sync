// Shared order-email helper. Builds the same order-detail email (items,
// address, tracking when present) and sends it via Resend, whether triggered
// manually ("Send order confirmation" button, admin-send-confirmation.ts) or
// automatically (saving a tracking number/fulfilment status,
// admin-order-history.ts). Pulled out so both call sites stay in sync instead
// of drifting into two slightly-different email templates.

export interface OrderEmailEnv {
  ORDERS_DB?: D1Database
  RESEND_API_KEY?: string
}

export type OrderEmailKind = 'confirmation' | 'shipped' | 'refunded' | 'delivered'

export interface OrderEmailResult {
  ok: boolean
  skipped?: boolean
  error?: string
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c])
}

// TC-000001-style reference for customer-facing text (subject + body),
// matching what the admin dashboard shows — never the raw Stripe checkout
// session ID, which looks like line noise to a customer and isn't anything
// they can do anything with anyway.
function orderDisplayId(order: Record<string, unknown>): string {
  const n = Number(order.order_number)
  return Number.isFinite(n) && n > 0 ? 'TC-' + String(n).padStart(6, '0') : String(order.id)
}

// Country key products.json prices are keyed by, per order currency.
const CURRENCY_TO_COUNTRY: Record<string, string> = { AUD: 'AU', CAD: 'CA', NZD: 'NZ', USD: 'US', EUR: 'EU' }

interface CrossSellProduct {
  id: string
  title: string
  images?: string[]
  prices?: Record<string, number>
}

// "You might also like" block for the shipped-notice email: 3 random
// products (excluding anything already in this order), each with a real
// photo, its price in the order's own currency, and a "Shop now" link to
// the product page. Best-effort — if products.json can't be fetched this
// just returns '' and the email goes out without the block.
async function buildCrossSellHtml(order: Record<string, unknown>, excludeIds: Set<string>): Promise<string> {
  let products: CrossSellProduct[]
  try {
    const res = await fetch('https://trendycatch.us/products.json')
    if (!res.ok) return ''
    const data = await res.json()
    products = Array.isArray(data) ? data : []
  } catch {
    return ''
  }
  const pool = products.filter((p) => p && p.id && p.title && p.images?.[0] && p.prices && !excludeIds.has(p.id))
  if (!pool.length) return ''
  const picks: CrossSellProduct[] = []
  const used = new Set<string>()
  while (picks.length < 3 && picks.length < pool.length) {
    const p = pool[Math.floor(Math.random() * pool.length)]
    if (used.has(p.id)) continue
    used.add(p.id); picks.push(p)
  }
  const country = CURRENCY_TO_COUNTRY[String(order.currency || 'AUD').toUpperCase()] || 'AU'
  const rows = picks.map((p) => {
    const price = typeof p.prices![country] === 'number' ? p.prices![country] : p.prices!.AU
    const priceLabel = typeof price === 'number' ? `${country} $${price.toFixed(2)}` : ''
    const link = `https://trendycatch.us/product.html?id=${encodeURIComponent(p.id)}`
    return `<tr>
      <td style="padding:10px 0;border-top:1px solid #eee;" width="76">
        <a href="${link}"><img src="${escapeHtml(p.images![0])}" width="72" height="72" alt="${escapeHtml(p.title)}" style="display:block;border-radius:8px;object-fit:cover;width:72px;height:72px;"></a>
      </td>
      <td style="padding:10px 0 10px 12px;border-top:1px solid #eee;vertical-align:middle;">
        <div style="font-size:14px;color:#222;line-height:1.3;">${escapeHtml(p.title)}</div>
        ${priceLabel ? `<div style="font-size:13px;color:#666;margin:2px 0 6px;">${escapeHtml(priceLabel)}</div>` : ''}
        <a href="${link}" style="display:inline-block;font-size:13px;font-weight:bold;color:#fff;background:#5a3ec8;padding:6px 14px;border-radius:6px;text-decoration:none;">Shop now &rarr;</a>
      </td>
    </tr>`
  }).join('')
  return `<div style="margin-top:28px;">
    <p style="font-weight:bold;margin-bottom:4px;">While you wait, you might also like:</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows}</table>
  </div>`
}

async function buildEmailHtml(order: Record<string, unknown>, items: Array<Record<string, unknown>>, kind: OrderEmailKind): Promise<string> {
  const currency = String(order.currency || 'USD').toUpperCase()
  const total = (Number(order.total_minor || 0) / 100).toFixed(2)
  const itemRows = items.length
    ? items.map((i) => `<li>${escapeHtml(String(i.quantity ?? 1))} × ${escapeHtml(String(i.title || 'Item'))}${i.variant ? ' — ' + escapeHtml(String(i.variant)) : ''}</li>`).join('')
    : '<li>Order details unavailable</li>'

  let addressHtml = ''
  try {
    if (order.shipping_address_json) {
      const a = JSON.parse(String(order.shipping_address_json))
      const lines = [order.shipping_name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(', '), a.country].filter(Boolean)
      addressHtml = lines.map((l) => escapeHtml(String(l))).join('<br>')
    }
  } catch {
    // Malformed/legacy address JSON — leave the address block out rather than fail the send.
  }

  // No carrier name and no link to 17TRACK's own site or the carrier's
  // tracking page: either of those shows the full checkpoint history, which
  // for a dropshipped order includes the overseas origin leg — exactly what
  // this email must not expose to the customer. The link below instead goes
  // to our own /apps/17TRACK page, which only ever renders the stripped
  // destination-side milestones (see track-order.js) and never the origin.
  let trackingHtml = ''
  if (order.fulfillment_status === 'fulfilled' && order.tracking_number) {
    const trackLink = `https://trendycatch.us/apps/17TRACK/?number=${encodeURIComponent(String(order.tracking_number))}`
    trackingHtml = `<p>Tracking number: <strong>${escapeHtml(String(order.tracking_number))}</strong><br><a href="${trackLink}" style="color:#5a3ec8;font-weight:bold;">Track your order &rarr;</a></p>`
  }

  const heading = kind === 'shipped'
    ? `Your order${order.customer_name ? ', ' + escapeHtml(String(order.customer_name)) : ''} is on its way!`
    : kind === 'refunded'
    ? `Your refund is on its way${order.customer_name ? ', ' + escapeHtml(String(order.customer_name)) : ''}`
    : kind === 'delivered'
    ? `How's everything${order.customer_name ? ', ' + escapeHtml(String(order.customer_name)) : ''}?`
    : `Thanks for your order${order.customer_name ? ', ' + escapeHtml(String(order.customer_name)) : ''}!`

  // A short, no-pressure check-in once the order should have arrived — not
  // a review-site link (the store doesn't have one wired up), just an easy
  // way for the customer to flag a problem before it becomes a chargeback,
  // and a prompt to reply directly if something's wrong.
  const deliveredFollowUpHtml = kind === 'delivered'
    ? `<p>Your order ${escapeHtml(orderDisplayId(order))} should have arrived by now. We'd love to hear how it's going — if anything's missing, damaged, or not quite right, just reply to this email and we'll sort it out.</p>`
    : ''

  // Cross-sell on the shipped email and the post-delivery follow-up, not
  // the order confirmation — a customer who's just paid doesn't need
  // upsell copy in the same breath as their receipt, but one whose order
  // is already on its way, or who's had it a few days, is in a good spot
  // to be shown something else.
  let crossSellHtml = ''
  if (kind === 'shipped' || kind === 'delivered') {
    const excludeIds = new Set(items.map((i) => String(i.product_id || '')).filter(Boolean))
    crossSellHtml = await buildCrossSellHtml(order, excludeIds)
  }

  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#222;">
    <h2 style="margin-bottom:4px;">${heading}</h2>
    <p style="color:#666;margin-top:0;">Order ${escapeHtml(orderDisplayId(order))}${order.created_at ? ' · ' + escapeHtml(String(order.created_at)) : ''}</p>
    ${deliveredFollowUpHtml}
    <ul style="padding-left:18px;">${itemRows}</ul>
    <p><strong>Total: ${currency} ${total}</strong></p>
    ${addressHtml ? `<p><strong>Shipping to:</strong><br>${addressHtml}</p>` : ''}
    ${trackingHtml}
    <p style="margin-top:20px;"><a href="https://trendycatch.us/my-orders.html" style="color:#5a3ec8;font-weight:bold;text-decoration:none;">View all my orders &rarr;</a></p>
    ${crossSellHtml}
    <p style="color:#666;font-size:13px;margin-top:24px;">Questions about your order? Just reply to this email — we're at support@trendycatch.us.</p>
  </div>`
}

// Fetches the order + items from D1, builds the email, sends it via Resend,
// and records an order_events row. Never throws — every failure mode (no
// Resend key, no customer email on file, Resend rejecting the request)
// comes back as { ok: false, error }, so callers that trigger this
// automatically (e.g. saving a tracking number) can treat it as best-effort
// and still report success on the underlying save.
export async function sendOrderEmail(env: OrderEmailEnv, orderId: string, kind: OrderEmailKind): Promise<OrderEmailResult> {
  if (!env.ORDERS_DB) return { ok: false, skipped: true, error: 'Order storage is not configured' }
  if (!env.RESEND_API_KEY) {
    return { ok: false, skipped: true, error: 'Email sending isn\'t set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this.' }
  }

  const order = await env.ORDERS_DB
    .prepare(
      `WITH numbered AS (SELECT id, ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS order_number FROM orders)
       SELECT o.id, o.created_at, o.customer_name, o.customer_email, o.shipping_name, o.shipping_address_json, o.currency, o.total_minor, o.fulfillment_status, o.tracking_number, o.tracking_carrier, o.tracking_url, n.order_number
       FROM orders o LEFT JOIN numbered n ON n.id = o.id WHERE o.id = ?`
    )
    .bind(orderId)
    .first()
  if (!order) return { ok: false, error: 'Order not found' }
  const customerEmail = order.customer_email
  if (!customerEmail || typeof customerEmail !== 'string') return { ok: false, skipped: true, error: 'This order has no customer email on file' }

  const itemsResult = await env.ORDERS_DB.prepare('SELECT product_id, title, variant, quantity, unit_amount_minor FROM order_items WHERE order_id = ? ORDER BY id').bind(orderId).all()
  const items = (itemsResult.results || []) as Array<Record<string, unknown>>

  const html = await buildEmailHtml(order as Record<string, unknown>, items, kind)
  const displayId = orderDisplayId(order as Record<string, unknown>)
  const subject = kind === 'shipped'
    ? `Your TrendyCatch order ${displayId} has shipped`
    : kind === 'refunded'
    ? `Your TrendyCatch order ${displayId} has been refunded`
    : kind === 'delivered'
    ? `How's your TrendyCatch order ${displayId} going?`
    : `Your TrendyCatch order ${displayId} confirmation`

  let resendResponse: Response
  try {
    resendResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'TrendyCatch <support@trendycatch.us>', to: [customerEmail], subject, html }),
    })
  } catch {
    return { ok: false, error: 'Could not reach the email provider. Try again shortly.' }
  }
  if (!resendResponse.ok) {
    const detail = await resendResponse.text().catch(() => '')
    return { ok: false, error: `Email provider declined to send (status ${resendResponse.status}): ${detail.slice(0, 300)}` }
  }

  // Store the subject + rendered html alongside the log entry (not just who
  // it went to) so the admin dashboard's Sent Emails panel can show exactly
  // what the customer received, not just that something was sent.
  const now = new Date().toISOString()
  await env.ORDERS_DB
    .prepare('INSERT INTO order_events (order_id, event_type, created_at, detail_json) VALUES (?, ?, ?, ?)')
    .bind(orderId, kind === 'shipped' ? 'shipping_email_sent' : kind === 'refunded' ? 'refund_email_sent' : kind === 'delivered' ? 'delivery_followup_sent' : 'confirmation_email_sent', now, JSON.stringify({ to: customerEmail, subject, html }))
    .run()

  return { ok: true }
}
