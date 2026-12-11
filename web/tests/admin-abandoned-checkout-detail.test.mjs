import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-abandoned-checkout-detail.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));
let authorized=false;
const fullSession={
  id:'cs_abc123',created:1700000000,currency:'aud',amount_total:4990,
  customer_details:{name:'Alice Example',email:'alice@example.com',phone:'+61400000000',address:{line1:'1 Example St',city:'Sydney',state:'NSW',postal_code:'2000',country:'AU'}},
  shipping_details:{name:'Alice Example',address:{line1:'1 Example St',city:'Sydney',state:'NSW',postal_code:'2000',country:'AU'}},
  line_items:{data:[{quantity:2,description:'Gadget',price:{unit_amount:2495,product:{name:'Gadget',images:['https://example.com/g.png'],metadata:{product_id:'gadget-1'}}}}]},
};
const fetchFullCheckoutSession=async()=>fullSession;
const kvStore={}; const kv={get:async(k)=>kvStore[k]||null,put:async(k,v)=>{kvStore[k]=v;}};
const {onRequestGet}=new Function('hasValidSession','fetchFullCheckoutSession',code+'; return {onRequestGet}')(async()=>authorized, fetchFullCheckoutSession);
const env={ORDERS_KV:kv,STRIPE_SECRET_KEY:'sk_test_1'};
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

console.log('Auth/validation checks, address/line-item extraction, and reminder-flag read passed.');
