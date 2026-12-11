// Products -> Gift cards, replicating Shopify's own Gift cards page.
//
// Unlike Purchase orders/Transfers, gift cards are a real feature 3Doz.pet
// could use -- it's just never been set up there either (empty "Start
// selling gift cards" state). Scope here is deliberately admin-issued
// balances, not full storefront self-checkout redemption (that would mean
// changing the live Stripe Checkout flow itself, a separate, bigger piece
// of work): an admin creates a gift card for a dollar amount, optionally
// emails the code straight to a recipient (reusing the same Resend setup
// as the abandoned-checkout reminder email), and can later record a
// redemption against an order when a customer wants to use it — exactly
// the kind of thing support would do today by hand with a manual discount,
// just tracked properly instead.
//
// GET: list every gift card.
// POST: create a gift card (and optionally email it).
// PATCH: redeem an amount against it, or void it.

import { hasValidSession } from './_lib/auth'

interface Env { ORDERS_KV?: KVNamespace; ORDERS_DB?: D1Database; RESEND_API_KEY?: string }

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })

function clean(v: unknown, max: number): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : ''
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function generateCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // no 0/O/1/I
  let code = ''
  for (let i = 0; i < 12; i++) {
    if (i > 0 && i % 4 === 0) code += '-'
    code += chars[Math.floor(Math.random() * chars.length)]
  }
  return code
}

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase() }).format(cents / 100)
}

export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)

  const cards = await env.ORDERS_DB.prepare(
    `SELECT id, code, initial_balance_cents, balance_cents, currency, recipient_name, recipient_email,
            note, status, created_at, updated_at
     FROM gift_cards ORDER BY created_at DESC`
  ).all()
  return reply({ giftCards: cards.results || [] })
}

export const onRequestPost: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const amount = Number(input.amount)
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) return reply({ error: 'Amount must be between 0 and 100,000' }, 400)
  const currency = clean(input.currency, 10).toLowerCase() || 'usd'
  const recipientName = clean(input.recipientName, 150)
  const recipientEmail = clean(input.recipientEmail, 200)
  const note = clean(input.note, 500)
  const sendEmail = !!input.sendEmail && !!recipientEmail

  if (recipientEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
    return reply({ error: 'Recipient email looks invalid' }, 400)
  }

  const balanceCents = Math.round(amount * 100)
  const id = `gc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  let code = generateCode()
  // Vanishingly unlikely to collide, but guard it anyway.
  for (let i = 0; i < 5; i++) {
    const clash = await env.ORDERS_DB.prepare('SELECT id FROM gift_cards WHERE code = ?').bind(code).first()
    if (!clash) break
    code = generateCode()
  }
  const now = new Date().toISOString()

  await env.ORDERS_DB.prepare(
    `INSERT INTO gift_cards
       (id, code, initial_balance_cents, balance_cents, currency, recipient_name, recipient_email, note, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
  ).bind(id, code, balanceCents, balanceCents, currency, recipientName || null, recipientEmail || null, note || null, now, now).run()

  let emailResult: { sent: boolean; error?: string } = { sent: false }
  if (sendEmail) {
    if (!env.RESEND_API_KEY) {
      emailResult = { sent: false, error: "Email sending isn't set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this." }
    } else {
      const amountLabel = money(balanceCents, currency)
      const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;background:#f6f6f8;padding:24px;">
        <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center;">
          <h1 style="margin:0 0 8px;font-size:22px;color:#111;">You've got a TrendyCatch gift card!</h1>
          ${recipientName ? `<p style="color:#444;">Hi ${escapeHtml(recipientName)},</p>` : ''}
          <p style="color:#444;">Someone sent you a gift card worth <strong>${amountLabel}</strong> to spend at TrendyCatch.</p>
          <div style="background:#f3f1ff;border-radius:10px;padding:18px;margin:20px 0;">
            <div style="font-size:12px;color:#777;text-transform:uppercase;letter-spacing:1px;">Gift card code</div>
            <div style="font-size:24px;font-weight:bold;letter-spacing:2px;color:#5a3ec8;margin-top:6px;">${escapeHtml(code)}</div>
          </div>
          <a href="https://trendycatch.us/" style="display:inline-block;background:#5a3ec8;color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:bold;">Shop now &rarr;</a>
          <p style="color:#999;font-size:12px;margin-top:24px;">Mention this code to support@trendycatch.us when you check out and we'll apply it to your order.</p>
        </div>
      </body></html>`

      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            from: 'TrendyCatch <support@trendycatch.us>',
            to: [recipientEmail],
            subject: `You've got a ${amountLabel} TrendyCatch gift card`,
            html,
          }),
        })
        emailResult = res.ok ? { sent: true } : { sent: false, error: `Resend returned ${res.status}` }
      } catch (e: any) {
        emailResult = { sent: false, error: e?.message || 'Could not reach Resend' }
      }
    }
  }

  return reply({ ok: true, id, code, balanceCents, email: emailResult })
}

export const onRequestPatch: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.ORDERS_KV || !env.ORDERS_DB) return reply({ error: 'Storage is not configured' }, 503)
  if (!(await hasValidSession(request, env.ORDERS_KV))) return reply({ error: 'Unauthorized' }, 401)
  const origin = request.headers.get('Origin')
  if (!origin || origin !== new URL(request.url).origin) return reply({ error: 'Invalid request origin' }, 403)

  let input: any
  try { input = await request.json() } catch { return reply({ error: 'Invalid request' }, 400) }

  const id = clean(input.id, 100)
  if (!id) return reply({ error: 'Missing id' }, 400)
  const card = await env.ORDERS_DB.prepare('SELECT * FROM gift_cards WHERE id = ?').bind(id).first() as any
  if (!card) return reply({ error: 'Gift card not found' }, 404)

  const now = new Date().toISOString()

  if (input.action === 'void') {
    await env.ORDERS_DB.prepare("UPDATE gift_cards SET status = 'void', updated_at = ? WHERE id = ?").bind(now, id).run()
    return reply({ ok: true })
  }

  if (input.action === 'redeem') {
    if (card.status !== 'active') return reply({ error: `Gift card is ${card.status}, not active` }, 400)
    const amount = Number(input.amount)
    if (!Number.isFinite(amount) || amount <= 0) return reply({ error: 'Redemption amount must be greater than 0' }, 400)
    const amountCents = Math.round(amount * 100)
    if (amountCents > card.balance_cents) return reply({ error: `Only ${money(card.balance_cents, card.currency)} left on this card` }, 400)

    const newBalance = card.balance_cents - amountCents
    const newStatus = newBalance === 0 ? 'redeemed' : 'active'
    await env.ORDERS_DB.prepare('UPDATE gift_cards SET balance_cents = ?, status = ?, updated_at = ? WHERE id = ?')
      .bind(newBalance, newStatus, now, id).run()

    const redemptionId = `gcr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    await env.ORDERS_DB.prepare(
      'INSERT INTO gift_card_redemptions (id, gift_card_id, order_reference, amount_cents, created_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(redemptionId, id, clean(input.orderReference, 200) || null, amountCents, now).run()

    return reply({ ok: true, balanceCents: newBalance, status: newStatus })
  }

  return reply({ error: 'Unknown action' }, 400)
}
