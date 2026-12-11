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
const {onRequestPost}=new Function('hasValidSession','fetchFullCheckoutSession',code+'; return {onRequestPost}')(async()=>authorized, fetchFullCheckoutSession);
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
