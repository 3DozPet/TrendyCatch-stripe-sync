import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-abandoned-reminder-preview.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

let authorized=true;
const session={id:'cs_preview',customer_details:{email:'dana@example.com',name:'Dana'},currency:'aud',amount_total:3995,
  line_items:{data:[{quantity:1,description:'Glow serum',price:{product:{name:'Glow serum',images:['https://cdn.example.com/glow.jpg']}}}]}};
const fetchFullCheckoutSession=async(key,id)=>{ if(id!=='cs_preview') throw new Error('not found'); return session; };
const buildReminderEmailHtml=(s)=>`<p>preview for ${s.customer_details.email}</p>`;
const withContactEmailFallback=async(db,session)=>session; // already has an email in this test; nothing to fall back to

const {onRequestGet}=new Function(
  'hasValidSession','fetchFullCheckoutSession','buildReminderEmailHtml','withContactEmailFallback',
  code+'; return {onRequestGet}',
)(async()=>authorized, fetchFullCheckoutSession, buildReminderEmailHtml, withContactEmailFallback);

const env={ORDERS_KV:{},STRIPE_SECRET_KEY:'sk_1',STRIPE_SECRET_KEY_2:'sk_2'};
const req=(qs)=>new Request(`https://trendycatch.us/admin-abandoned-reminder-preview?${qs}`);

authorized=false;
assert.equal((await onRequestGet({request:req('id=cs_preview&account=account%201'),env})).status,401,'unauthorized should be rejected');
authorized=true;

const badId=await onRequestGet({request:req('id=bad!id&account=account%201'),env});
assert.equal(badId.status,400,'an invalid checkout id should be rejected');

const badAccount=await onRequestGet({request:req('id=cs_preview&account=account%203'),env});
assert.equal(badAccount.status,400,'an unknown account should be rejected');

const res=await onRequestGet({request:req('id=cs_preview&account=account%201'),env});
assert.equal(res.status,200);
const body=await res.json();
assert.equal(body.to,'dana@example.com');
assert.equal(body.subject,'Still in your cart at TrendyCatch');
assert.match(body.html,/preview for dana@example.com/);

console.log('Auth/validation checks and the rendered preview payload passed.');
