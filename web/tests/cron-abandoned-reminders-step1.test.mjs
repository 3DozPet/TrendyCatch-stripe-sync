import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/cron-abandoned-reminders-step1.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

const baseCreated=1700000000;
// account 1: Alice (still open, no nudge sent yet, not recovered) -> should be sent.
// account 1: Dan (already nudged) -> skipped.
// account 1: no contact-email row at all -> skipped.
// account 2: Carol (already placed a paid order since) -> skipped as recovered.
const sessionsByKey = {
  sk_1: [
    {id:'cs_alice',created:baseCreated,currency:'aud',amount_total:2995,customer_details:null},
    {id:'cs_dan',created:baseCreated+10,currency:'aud',amount_total:1995,customer_details:null},
    {id:'cs_noemail',created:baseCreated+20,currency:'aud',amount_total:999,customer_details:null},
  ],
  sk_2: [
    {id:'cs_carol',created:baseCreated+30,currency:'usd',amount_total:4995,customer_details:null},
  ],
};
const contactEmails = { cs_alice:'alice@example.com', cs_dan:'dan@example.com', cs_carol:'carol@example.com' };
const listOpenAbandonedCandidates=async(key)=>({sessions:sessionsByKey[key]||[],truncated:false});
const fetchFullCheckoutSession=async(key,id)=>{
  for (const list of Object.values(sessionsByKey)) { const s=list.find(x=>x.id===id); if (s) return {...s, line_items:{data:[]}}; }
  throw new Error('not found');
};
const withContactEmailFallback=async(db,session,id)=>{
  if (session.customer_details?.email || !contactEmails[id]) return session;
  return {...session, customer_details:{...(session.customer_details||{}), email:contactEmails[id]}};
};

// Dan already got the quick nudge on an earlier run -- a leftover
// abandoned_reminder:<id> (the FINAL email's marker) must NOT be enough to
// skip him here; the two steps track separate KV keys.
const kvStore={ 'abandoned_reminder_step1:cs_dan': '2026-01-01T00:00:00.000Z', 'abandoned_reminder:cs_alice': '2025-12-01T00:00:00.000Z' };
const kv={get:async(k)=>kvStore[k]||null, put:async(k,v)=>{kvStore[k]=v;}};

const sentEmails=[];
const sendQuickNudgeEmail=async(env,session,id)=>{
  sentEmails.push(id);
  const sentAt=new Date().toISOString();
  await env.ORDERS_KV.put(`abandoned_reminder_step1:${id}`, sentAt);
  return {sentAt};
};

const paidOrders=[{customer_email:'carol@example.com',created_at:new Date((baseCreated+30+2*24*3600)*1000).toISOString()}];
const dbMock={prepare(sql){return {bind(...args){return {async all(){
  if (sql.includes('FROM abandoned_checkout_contacts')) {
    const ids = args;
    return {results: ids.filter((id) => contactEmails[id]).map((id) => ({ session_id: id, email: contactEmails[id] }))};
  }
  if (sql.includes("FROM orders WHERE payment_status = 'paid' AND customer_email = ?")) {
    return {results: paidOrders.filter(o=>o.customer_email===args[0])};
  }
  return {results:[]};
}, async first(){ return null; }}}}}};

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
  'listOpenAbandonedCandidates','fetchFullCheckoutSession','sendQuickNudgeEmail','withContactEmailFallback','contactEmailsFor','alreadyRecovered',
  code+'; return {onRequestPost}',
)(listOpenAbandonedCandidates, fetchFullCheckoutSession, sendQuickNudgeEmail, withContactEmailFallback, contactEmailsFor, alreadyRecovered);

const env={ORDERS_KV:kv,ORDERS_DB:dbMock,STRIPE_SECRET_KEY:'sk_1',STRIPE_SECRET_KEY_2:'sk_2',RESEND_API_KEY:'re_test',TRENDLER_AUTOMATION_KEY:'secret-key'};
const url='https://trendycatch.us/cron-abandoned-reminders-step1';
const req=(headers)=>new Request(url,{method:'POST',headers:{...headers}});

assert.equal((await onRequestPost({request:req({}),env})).status,401,'no Authorization header should be rejected');
assert.equal((await onRequestPost({request:req({Authorization:'Bearer wrong'}),env})).status,401,'wrong key should be rejected');

const res=await onRequestPost({request:req({Authorization:'Bearer secret-key'}),env});
assert.equal(res.status,200);
const body=await res.json();
assert.deepEqual(sentEmails,['cs_alice'],'only the one new, email-identified, not-yet-nudged, not-yet-recovered open session should get the quick nudge');
assert.equal(body.sent,1);
assert.equal(body.skipped.alreadySent,1,'Dan already got the step-1 nudge');
assert.equal(body.skipped.noEmail,1,'the no-email session has nothing to send to');
assert.equal(body.skipped.recovered,1,'Carol already placed a paid order since');
assert.ok(kvStore['abandoned_reminder_step1:cs_alice'], 'the step-1 KV marker should be recorded so a second run skips Alice too');

console.log('Step-1 auth check and the auto-send / already-nudged / no-email / recovered skip logic all passed.');
