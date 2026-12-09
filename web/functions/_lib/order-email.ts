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

export type OrderEmailKind = 'confirmation' | 'shipped'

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

function buildEmailHtml(order: Record<string, unknown>, items: Array<Record<string, unknown>>, kind: OrderEmailKind): string {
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
    : `Thanks for your order${order.customer_name ? ', ' + escapeHtml(String(order.customer_name)) : ''}!`

  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#222;">
    <h2 style="margin-bottom:4px;">${heading}</h2>
    <p style="color:#666;margin-top:0;">Order ${escapeHtml(orderDisplayId(order))}${order.created_at ? ' · ' + escapeHtml(String(order.created_at)) : ''}</p>
    <ul style="padding-left:18px;">${itemRows}</ul>
    <p><strong>Total: ${currency} ${total}</strong></p>
    ${addressHtml ? `<p><strong>Shipping to:</strong><br>${addressHtml}</p>` : ''}
    ${trackingHtml}
    <p style="margin-top:20px;"><a href="https://trendycatch.us/my-orders.html" style="color:#5a3ec8;font-weight:bold;text-decoration:none;">View all my orders &rarr;</a></p>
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

  const itemsResult = await env.ORDERS_DB.prepare('SELECT title, variant, quantity, unit_amount_minor FROM order_items WHERE order_id = ? ORDER BY id').bind(orderId).all()
  const items = (itemsResult.results || []) as Array<Record<string, unknown>>

  const html = buildEmailHtml(order as Record<string, unknown>, items, kind)
  const displayId = orderDisplayId(order as Record<string, unknown>)
  const subject = kind === 'shipped'
    ? `Your TrendyCatch order ${displayId} has shipped`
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
    .bind(orderId, kind === 'shipped' ? 'shipping_email_sent' : 'confirmation_email_sent', now, JSON.stringify({ to: customerEmail, subject, html }))
    .run()

  return { ok: true }
}
