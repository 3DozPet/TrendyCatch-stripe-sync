// Shared by admin-send-abandoned-reminder.ts (the "Send reminder" button, one
// click at a time) and cron-abandoned-reminders.ts (the automated sweep that
// emails every newly-abandoned, email-identified, not-yet-recovered checkout
// without anyone having to click anything). Both need the exact same email,
// so the building and sending of it lives here once.
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c])
}

// Shown in both abandoned-cart emails only when this specific checkout
// already has the $5 flash-clearance discount baked into its total (see
// create-checkout.ts's `metadata[flash_discount]` — only ever set when the
// coupon was actually created and attached at checkout time). Never invents
// a discount for a session that doesn't have one: the figure below always
// matches what's really already reflected in amount_total further down the
// email, so nothing here can overpromise. The discount, once attached to
// this Checkout Session, stays good for as long as the session itself
// does (Stripe's own ~24h expiry) — it isn't re-tied to the shopper's
// original 3-hour on-site window, so this is accurate for both the quick
// nudge (~1h in) and the final reminder (sent close to that 24h expiry).
function flashDiscountBannerHtml(session: any): string {
  if (session?.metadata?.flash_discount !== '1') return ''
  return `<div style="margin:0 0 18px;padding:10px 14px;border-radius:8px;background:#f1eaff;border:1px solid #d8c6ff;color:#4a2f8f;font-size:13.5px;font-weight:bold;">Your $5 off is already locked into the total below — it just hasn't been paid yet.</div>`
}

export function buildReminderEmailHtml(session: any): string {
  const name = session.customer_details?.name || ''
  const items = Array.isArray(session.line_items?.data) ? session.line_items.data : []
  const currency = String(session.currency || '').toUpperCase()

  const itemRows = items.map((item: any) => {
    const product = typeof item.price?.product === 'object' ? item.price.product : null
    const title = product?.name || item.description || 'Item'
    const imageUrl = Array.isArray(product?.images) && typeof product.images[0] === 'string' ? product.images[0] : null
    const productId = product?.metadata?.product_id || session.metadata?.product_id || null
    const link = productId ? `https://trendycatch.us/product.html?id=${encodeURIComponent(productId)}` : 'https://trendycatch.us/'
    return `<tr>
      ${imageUrl ? `<td style="padding:10px 0;border-top:1px solid #eee;" width="76"><a href="${link}"><img src="${escapeHtml(imageUrl)}" width="72" height="72" alt="${escapeHtml(title)}" style="display:block;border-radius:8px;object-fit:cover;width:72px;height:72px;"></a></td>` : ''}
      <td style="padding:10px 0 10px 12px;border-top:1px solid #eee;vertical-align:middle;">
        <div style="font-size:14px;color:#222;line-height:1.3;">${item.quantity ?? 1} × ${escapeHtml(title)}</div>
        <a href="${link}" style="display:inline-block;margin-top:6px;font-size:13px;font-weight:bold;color:#fff;background:#5a3ec8;padding:6px 14px;border-radius:6px;text-decoration:none;">Finish checking out &rarr;</a>
      </td>
    </tr>`
  }).join('')

  const amount = Number(session.amount_total ?? 0) / 100
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px 20px;color:#222;">
    <h2 style="margin:0 0 6px;">Still thinking it over${name ? ', ' + escapeHtml(name.split(' ')[0]) : ''}?</h2>
    <p style="margin:0 0 18px;color:#555;">You left this in your cart at TrendyCatch. It's still here whenever you're ready.</p>
    ${flashDiscountBannerHtml(session)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${itemRows}</table>
    <p style="margin:20px 0 0;color:#555;">Total: ${currency} ${amount.toFixed(2)}</p>
    <p style="margin:24px 0 0;font-size:12.5px;color:#999;">If you've already sorted this out elsewhere, no need to do anything — just ignore this email.</p>
  </div>`
}

// Stripe never populates customer_details for a Checkout Session that never
// completed (confirmed by hand against production: null on every real
// abandoned session, list endpoint or single-session fetch alike) -- so
// every place that needs an email for an abandoned session (the detail
// view, the manual reminder button, its preview, and the automated sweep)
// falls back to whatever create-checkout.ts recorded up front in
// abandoned_checkout_contacts, from a signed-in customer's own session or
// the storefront's "keep my cart" prompt. See migrations/0016. Mutates and
// returns the same session object so callers can keep using
// session.customer_details?.email as before.
export async function withContactEmailFallback(db: D1Database | undefined, session: any, id: string): Promise<any> {
  if (session.customer_details?.email || !db) return session
  try {
    const row = await db.prepare('SELECT email FROM abandoned_checkout_contacts WHERE session_id = ?').bind(id).first<{ email: string | null }>()
    if (row?.email) session.customer_details = { ...(session.customer_details || {}), email: row.email }
  } catch (error) {
    console.error('Contact-email lookup failed:', error instanceof Error ? error.message : error)
  }
  return session
}

// Sends the reminder for one already-fetched full session (with line_items
// expanded) and, on success, records the KV "already sent" marker. Throws on
// failure rather than returning a Response, so callers decide how to report
// it (a single JSON error for the manual button, one line in a batch summary
// for the automated sweep).
export async function sendAbandonedReminderEmail(
  env: { ORDERS_KV: KVNamespace; RESEND_API_KEY?: string },
  session: any,
  id: string,
): Promise<{ sentAt: string }> {
  const email = session.customer_details?.email
  if (!email) throw new Error('This checkout has no email on file to send to.')
  if (!env.RESEND_API_KEY) {
    throw new Error("Email sending isn't set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this.")
  }

  const html = buildReminderEmailHtml(session)
  const resendResponse = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'TrendyCatch <support@trendycatch.us>', to: [email], subject: 'Still in your cart at TrendyCatch', html }),
  })
  if (!resendResponse.ok) {
    throw new Error(`Resend error ${resendResponse.status}: ${await resendResponse.text()}`)
  }

  const sentAt = new Date().toISOString()
  await env.ORDERS_KV.put(`abandoned_reminder:${id}`, sentAt)
  return { sentAt }
}

// The first-touch email: sent by cron-abandoned-reminders-step1.ts about an
// hour after a cart's abandoned, well before Stripe's own ~24h session
// expiry (which is what the final reminder above waits for). Deliberately a
// lighter touch than the final one -- a quick "hey, you still have this"
// rather than anything urgent, since the checkout session is often still
// technically open/valid at this point and the shopper may just be mid-
// browse elsewhere. Same item rows/link-back as the final email; only the
// header copy and subject differ.
export function buildQuickNudgeEmailHtml(session: any): string {
  const name = session.customer_details?.name || ''
  const items = Array.isArray(session.line_items?.data) ? session.line_items.data : []
  const currency = String(session.currency || '').toUpperCase()

  const itemRows = items.map((item: any) => {
    const product = typeof item.price?.product === 'object' ? item.price.product : null
    const title = product?.name || item.description || 'Item'
    const imageUrl = Array.isArray(product?.images) && typeof product.images[0] === 'string' ? product.images[0] : null
    const productId = product?.metadata?.product_id || session.metadata?.product_id || null
    const link = productId ? `https://trendycatch.us/product.html?id=${encodeURIComponent(productId)}` : 'https://trendycatch.us/'
    return `<tr>
      ${imageUrl ? `<td style="padding:10px 0;border-top:1px solid #eee;" width="76"><a href="${link}"><img src="${escapeHtml(imageUrl)}" width="72" height="72" alt="${escapeHtml(title)}" style="display:block;border-radius:8px;object-fit:cover;width:72px;height:72px;"></a></td>` : ''}
      <td style="padding:10px 0 10px 12px;border-top:1px solid #eee;vertical-align:middle;">
        <div style="font-size:14px;color:#222;line-height:1.3;">${item.quantity ?? 1} × ${escapeHtml(title)}</div>
        <a href="${link}" style="display:inline-block;margin-top:6px;font-size:13px;font-weight:bold;color:#fff;background:#5a3ec8;padding:6px 14px;border-radius:6px;text-decoration:none;">Finish checking out &rarr;</a>
      </td>
    </tr>`
  }).join('')

  const amount = Number(session.amount_total ?? 0) / 100
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px 20px;color:#222;">
    <h2 style="margin:0 0 6px;">You left something behind${name ? ', ' + escapeHtml(name.split(' ')[0]) : ''}</h2>
    <p style="margin:0 0 18px;color:#555;">Your cart's saved and waiting at TrendyCatch, whenever you're ready to grab it.</p>
    ${flashDiscountBannerHtml(session)}
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${itemRows}</table>
    <p style="margin:20px 0 0;color:#555;">Total: ${currency} ${amount.toFixed(2)}</p>
    <p style="margin:24px 0 0;font-size:12.5px;color:#999;">Already sorted elsewhere? No need to do anything — just ignore this email.</p>
  </div>`
}

// Mirrors sendAbandonedReminderEmail above but for the quick-nudge email,
// with its own KV "already sent" marker (abandoned_reminder_step1:<id>) so
// the two steps never collide: a session can get both the quick nudge AND
// the later final reminder, one each, tracked independently.
export async function sendQuickNudgeEmail(
  env: { ORDERS_KV: KVNamespace; RESEND_API_KEY?: string },
  session: any,
  id: string,
): Promise<{ sentAt: string }> {
  const email = session.customer_details?.email
  if (!email) throw new Error('This checkout has no email on file to send to.')
  if (!env.RESEND_API_KEY) {
    throw new Error("Email sending isn't set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this.")
  }

  const html = buildQuickNudgeEmailHtml(session)
  const resendResponse = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'TrendyCatch <support@trendycatch.us>', to: [email], subject: 'Still in your cart at TrendyCatch', html }),
  })
  if (!resendResponse.ok) {
    throw new Error(`Resend error ${resendResponse.status}: ${await resendResponse.text()}`)
  }

  const sentAt = new Date().toISOString()
  await env.ORDERS_KV.put(`abandoned_reminder_step1:${id}`, sentAt)
  return { sentAt }
}
