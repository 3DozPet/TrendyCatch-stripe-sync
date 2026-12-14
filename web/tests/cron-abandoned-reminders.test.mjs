import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/cron-abandoned-reminders.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

const baseCreated=1700000000;
// Stripe itself never has customer_details for any of these (confirmed
// against production -- it never captures it for an incomplete session),
// so every email here has to come from abandoned_checkout_contacts.
// account 1: Alice (no reminder sent yet, not recovered) -> should be sent.
// account 1: Bob (already reminded) -> skipped.
// account 1: no contact-email row at all -> skipped.
// account 2: Carol (already placed a paid order since) -> skipped as recovered.
const sessionsByKey = {
  sk_1: [
    {id:'cs_alice',created:baseCreated,currency:'aud',amount_total:2995,customer_details:null},
    {id:'cs_bob',created:baseCreated+10,currency:'aud',amount_total:1995,customer_details:null},
    {id:'cs_noemail',created:baseCreated+20,currency:'aud',amount_total:999,customer_details:null},
  ],
  sk_2: [
    {id:'cs_carol',created:baseCreated+30,currency:'usd',amount_total:4995,customer_details:null},
  ],
};
const contactEmails = { cs_alice:'alice@example.com', cs_bob:'bob@example.com', cs_carol:'carol@example.com' };
const listAbandonedCheckoutSessions=async(key)=>({sessions:sessionsByKey[key]||[],truncated:false});
const fetchFullCheckoutSession=async(key,id)=>{
  for (const list of Object.values(sessionsByKey)) { const s=list.find(x=>x.id===id); if (s) return {...s, line_items:{data:[]}}; }
  throw new Error('not found');
};
const withContactEmailFallback=async(db,session,id)=>{
  if (session.customer_details?.email || !contactEmails[id]) return session;
  return {...session, customer_details:{...(session.customer_details||{}), email:contactEmails[id]}};
};

const kvStore={ 'abandoned_reminder:cs_bob': '2026-01-01T00:00:00.000Z' };
const kv={get:async(k)=>kvStore[k]||null, put:async(k,v)=>{kvStore[k]=v;}};

const sentEmails=[];
const sendAbandonedReminderEmail=async(env,session,id)=>{
  sentEmails.push(id);
  const sentAt=new Date().toISOString();
  await env.ORDERS_KV.put(`abandoned_reminder:${id}`, sentAt);
  return {sentAt};
};

// Carol placed a paid order 2 days after her abandoned checkout -> recovered.
const paidOrders=[{customer_email:'carol@example.com',created_at:new Date((baseCreated+30+2*24*3600)*1000).toISOString()}];
const db={prepare(sql){return {bind(...args){return {async all(){
  if (sql.includes('FROM abandoned_checkout_contacts')) {
    const ids = args; // every bound param is a session id for this query
    return {results: ids.filter((id) => contactEmails[id]).map((id) => ({ session_id: id, email: contactEmails[id] }))};
  }
  if (sql.includes("FROM orders WHERE payment_status = 'paid' AND customer_email = ?")) {
    return {results: paidOrders.filter(o=>o.customer_email===args[0])};
  }
  return {results:[]};
}}}}}};

// Minimal stand-ins for abandoned-shared.ts's contactEmailsFor/alreadyRecovered,
// backed by the same `db` mock above (same behavior, no D1-chunking needed
// at this test's scale).
const contactEmailsFor=async(db,sessionIds)=>{
  const map=new Map();
  if (!sessionIds.length) return map;
  const rows=(await db.prepare('SELECT ... FROM abandoned_checkout_contacts WHERE session_id IN (?)').bind(...sessionIds).all()).results||[];
  for (const row of rows) map.set(row.session_id, row.email);
  return map;
};
const alreadyRecovered=async(db,email,createdMs)=>{
  const rows=(await db.prepare("SELECT created_at FROM orders WHERE payment_status = 'paid' AND customer_email = ?").bind(email).all()).results||[];
  const RECOVERY_WINDOW_MS=30*24*60*60*1000, RECOVERY_BACK_BUFFER_MS=60*60*1000;
  for (const r of rows) {
    const ts=new Date(r.created_at).getTime();
    if (Number.isFinite(ts) && ts>=createdMs-RECOVERY_BACK_BUFFER_MS && ts<=createdMs+RECOVERY_WINDOW_MS) return true;
  }
  return false;
};

const {onRequestPost}=new Function(
  'listAbandonedCheckoutSessions','fetchFullCheckoutSession','sendAbandonedReminderEmail','withContactEmailFallback','contactEmailsFor','alreadyRecovered',
  code+'; return {onRequestPost}',
)(listAbandonedCheckoutSessions, fetchFullCheckoutSession, sendAbandonedReminderEmail, withContactEmailFallback, contactEmailsFor, alreadyRecovered);

const env={ORDERS_KV:kv,ORDERS_DB:db,STRIPE_SECRET_KEY:'sk_1',STRIPE_SECRET_KEY_2:'sk_2',RESEND_API_KEY:'re_test',TRENDLER_AUTOMATION_KEY:'secret-key'};
const url='https://trendycatch.us/cron-abandoned-reminders';
const req=(headers)=>new Request(url,{method:'POST',headers:{...headers}});

assert.equal((await onRequestPost({request:req({}),env})).status,401,'no Authorization header should be rejected');
assert.equal((await onRequestPost({request:req({Authorization:'Bearer wrong'}),env})).status,401,'wrong key should be rejected');

const res=await onRequestPost({request:req({Authorization:'Bearer secret-key'}),env});
assert.equal(res.status,200);
const body=await res.json();
assert.deepEqual(sentEmails,['cs_alice'],'only the one new, email-identified, not-yet-recovered session should get an email');
assert.equal(body.sent,1);
assert.equal(body.skipped.alreadySent,1,'Bob was already reminded');
assert.equal(body.skipped.noEmail,1,'the no-email session has nothing to send to');
assert.equal(body.skipped.recovered,1,'Carol already placed a paid order since');
assert.equal(kvStore['abandoned_reminder:cs_alice'], body.sentIds && body.sentIds.length ? kvStore['abandoned_reminder:cs_alice'] : undefined);
assert.ok(kvStore['abandoned_reminder:cs_alice'], 'the KV marker should be recorded so a second run skips Alice too');

console.log('Auth check and the auto-send / already-sent / no-email / recovered skip logic all passed.');
