import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-send-abandoned-reminder.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));
let authorized=false;
const fullSession={
  id:'cs_abc123',created:1700000000,currency:'aud',amount_total:4990,
  customer_details:{name:'Alice Example',email:'alice@example.com'},
  line_items:{data:[{quantity:1,description:'Gadget',price:{unit_amount:4990,product:{name:'Gadget',images:['https://example.com/g.png'],metadata:{product_id:'gadget-1'}}}}]},
};
const fetchFullCheckoutSession=async()=>fullSession;
let resendCall=null;
const realFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{ resendCall={url,body:JSON.parse(init.body)}; return new Response('{}',{status:200}); };
const kvStore={}; const kv={get:async(k)=>kvStore[k]||null,put:async(k,v)=>{kvStore[k]=v;}};
// Mirrors _lib/abandoned-reminder.ts's real behaviour closely enough for this
// endpoint's own tests (which only check that it's called and errors surface
// correctly) -- abandoned-reminder.test.mjs tests the real implementation.
const sendAbandonedReminderEmail=async(env,session,id)=>{
  const email=session.customer_details?.email;
  if (!email) throw new Error('This checkout has no email on file to send to.');
  if (!env.RESEND_API_KEY) throw new Error("Email sending isn't set up yet — add a RESEND_API_KEY secret in Cloudflare Pages and verify trendycatch.us with Resend to enable this.");
  const res=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({from:'TrendyCatch <support@trendycatch.us>',to:[email],subject:'Still in your cart at TrendyCatch',html:`Gadget ${session.amount_total}`})});
  if (!res.ok) throw new Error(`Resend error ${res.status}`);
  const sentAt=new Date().toISOString();
  await env.ORDERS_KV.put(`abandoned_reminder:${id}`, sentAt);
  return {sentAt};
};
const withContactEmailFallback=async(db,session)=>session; // already has an email in this test; nothing to fall back to
const {onRequestPost}=new Function('hasValidSession','fetchFullCheckoutSession','sendAbandonedReminderEmail','withContactEmailFallback',code+'; return {onRequestPost}')(async()=>authorized, fetchFullCheckoutSession, sendAbandonedReminderEmail, withContactEmailFallback);
const env={ORDERS_KV:kv,STRIPE_SECRET_KEY:'sk_test_1',RESEND_API_KEY:'re_test'};
const url='https://trendycatch.us/admin-send-abandoned-reminder';
const req=(body,headers)=>new Request(url,{method:'POST',headers:{Origin:'https://trendycatch.us','Content-Type':'application/json',...headers},body:JSON.stringify(body)});

assert.equal((await onRequestPost({request:req({id:'cs_abc123',account:'account 1'}),env})).status,401);
authorized=true;
assert.equal((await onRequestPost({request:req({id:'cs_abc123',account:'account 1'},{Origin:'https://other.example'}),env})).status,403);
assert.equal((await onRequestPost({request:req({id:'cs_abc123',account:'unknown'}),env})).status,400);
assert.equal((await onRequestPost({request:req({id:'cs_abc123',account:'account 1'}),env:{...env,RESEND_API_KEY:undefined}})).status,503);

const res=await onRequestPost({request:req({id:'cs_abc123',account:'account 1'}),env});
assert.equal(res.status,200);
const body=await res.json();
assert.equal(body.ok,true);
assert.ok(resendCall);
assert.equal(resendCall.url,'https://api.resend.com/emails');
assert.deepEqual(resendCall.body.to,['alice@example.com']);
assert.ok(resendCall.body.html.includes('Gadget'));
assert.equal(kvStore['abandoned_reminder:cs_abc123'], body.sentAt);

globalThis.fetch=realFetch;
console.log('Auth/origin/validation checks, Resend send payload, and reminder-sent KV record passed.');
