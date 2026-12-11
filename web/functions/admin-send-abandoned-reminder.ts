// POST /admin-send-abandoned-reminder  { id, account }
//
// The "Send reminder" button on an abandoned checkout's detail view —
// TrendyCatch's stand-in for Shopify's "Recover abandoned checkout"
// automation, since there's no Shopify Flow here to run it automatically.
// Re-fetches the session fresh (never trusts a client-supplied item list)
// and emails the customer what they left in their cart, from
// support@trendycatch.us via Resend. Records a timestamp in ORDERS_KV
// purely so the dashboard can show "Reminder sent" — sending again is still
// allowed, same as Shopify lets you resend.
import { hasValidSession } from './_lib/auth'
import { fetchFullCheckoutSession } from './_lib/stripe-orders'

interface Env {
  ORDERS_KV?: KVNamespace
  STRIPE_SECRET_KEY?: string
  STRIPE_SECRET_KEY_2?: string
  RESEND_API_KEY?: string
}

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c])
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV) return reply({ error: 'Session storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }
  const id = typeof input.id === 'string' ? input.id : ''
  const account = typeof input.account === 'string' ? input.account : ''
  if (!/^[a-zA-Z0-9_]{1,200}$/.test(id)) return reply({ error: 'Invalid checkout id' }, 400)

  const keysByAccount: Record<string, string | undefined> = { 'account 1': env.STRIPE_SECRET_KEY, 'account 2': env.STRIPE_SECRET_KEY_2 }
  const key = keysByAccount[account]
  if (!key) return reply({ error: 'Unknown Stripe account for this checkout' }, 400)

  let session: any
  try {
    session = await fetchFullCheckoutSession(key, id)
  } catch (error) {
    return reply({ error: (error as Error).message || 'Could not reach Stripe' }, 502)
  }

  const email = session.customer_details?.email
  if (!email) return reply({ error: 'This checkout has no email on file to send to.' }, 400)
  if (!env.RESEND_API_KEY) {
    return reply({ error: "Email sending isn't set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this." }, 503)
  }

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
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;padding:24px 20px;color:#222;">
    <h2 style="margin:0 0 6px;">Still thinking it over${name ? ', ' + escapeHtml(name.split(' ')[0]) : ''}?</h2>
    <p style="margin:0 0 18px;color:#555;">You left this in your cart at TrendyCatch. It's still here whenever you're ready.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${itemRows}</table>
    <p style="margin:20px 0 0;color:#555;">Total: ${currency} ${amount.toFixed(2)}</p>
    <p style="margin:24px 0 0;font-size:12.5px;color:#999;">If you've already sorted this out elsewhere, no need to do anything — just ignore this email.</p>
  </div>`

  const resendResponse = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'TrendyCatch <support@trendycatch.us>', to: [email], subject: 'Still in your cart at TrendyCatch', html }),
  })
  if (!resendResponse.ok) {
    return reply({ error: `Resend error ${resendResponse.status}: ${await resendResponse.text()}` }, 502)
  }

  const sentAt = new Date().toISOString()
  await env.ORDERS_KV.put(`abandoned_reminder:${id}`, sentAt)

  return reply({ ok: true, sentAt })
}
