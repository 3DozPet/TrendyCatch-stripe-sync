import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-abandoned-checkout-detail.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));
let authorized=false;
const fullSession={
  id:'cs_abc123',created:1700000000,currency:'aud',amount_total:4990,
  customer_details:{name:'Alice Example',email:'alice@example.com',phone:'+61400000000',address:{line1:'1 Example St',city:'Sydney',state:'NSW',postal_code:'2000',country:'AU'}},
  shipping_details:{name:'Alice Example',address:{line1:'1 Example St',city:'Sydney',state:'NSW',postal_code:'2000',country:'AU'}},
  line_items:{data:[{quantity:2,description:'Gadget',price:{unit_amount:2495,product:{name:'Gadget',images:['https://example.com/g.png'],metadata:{product_id:'gadget-1'}}}}]},
};
// A second session with no customer_details at all (Stripe never captures
// it for an incomplete checkout) but WITH a row in abandoned_checkout_contacts
// -- proves the fallback actually reaches the reply.
const noDetailSession={
  id:'cs_nodetail',created:1700000100,currency:'usd',amount_total:1999,customer_details:null,
  line_items:{data:[]},
};
const fetchFullCheckoutSession=async(key,id)=>(id==='cs_nodetail'?noDetailSession:fullSession);
const withContactEmailFallback=async(db,session,id)=>{
  if (session.customer_details?.email || !db) return session;
  const row=await db.prepare('SELECT email FROM abandoned_checkout_contacts WHERE session_id = ?').bind(id).first();
  if (row?.email) session.customer_details={...(session.customer_details||{}),email:row.email};
  return session;
};
const kvStore={}; const kv={get:async(k)=>kvStore[k]||null,put:async(k,v)=>{kvStore[k]=v;}};
const db={prepare(){return {bind(id){return {first:async()=>(id==='cs_nodetail'?{email:'dana@example.com'}:null)};}};}};
const {onRequestGet}=new Function('hasValidSession','fetchFullCheckoutSession','withContactEmailFallback',code+'; return {onRequestGet}')(async()=>authorized, fetchFullCheckoutSession, withContactEmailFallback);
const env={ORDERS_KV:kv,ORDERS_DB:db,STRIPE_SECRET_KEY:'sk_test_1'};
const makeReq=(qs)=>new Request(`https://trendycatch.us/admin-abandoned-checkout-detail?${qs}`);

assert.equal((await onRequestGet({request:makeReq('id=cs_abc123&account=account%201'),env})).status,401);
authorized=true;
assert.equal((await onRequestGet({request:makeReq('id=cs_abc123&account=unknown'),env})).status,400);
assert.equal((await onRequestGet({request:makeReq('id=bad id!&account=account%201'),env})).status,400);

const res=await onRequestGet({request:makeReq('id=cs_abc123&account=account%201'),env});
assert.equal(res.status,200);
const body=await res.json();
assert.equal(body.customer.name,'Alice Example');
assert.equal(body.customer.phone,'+61400000000');
assert.equal(body.customer.address.country,'AU');
assert.equal(body.shipping.address.city,'Sydney');
assert.equal(body.items.length,1);
assert.equal(body.items[0].quantity,2);
assert.equal(body.items[0].productId,'gadget-1');
assert.equal(body.reminderSentAt,null);

const res2=await onRequestGet({request:makeReq('id=cs_nodetail&account=account%201'),env});
const body2=await res2.json();
assert.equal(body2.customer.email,'dana@example.com','Stripe had nothing, so the abandoned_checkout_contacts fallback email should show here too');

console.log('Auth/validation checks, address/line-item extraction, reminder-flag read, and the contact-email fallback passed.');
