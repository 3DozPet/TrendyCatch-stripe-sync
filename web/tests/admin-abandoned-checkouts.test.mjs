import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-abandoned-checkouts.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));
let authorized=false;
const baseCreated=1700000000;
const sessions=[
  {id:'cs_1',created:baseCreated,customer_details:{email:'a@example.com',name:'Alice',address:{country:'AU'}},currency:'aud',amount_total:2495},
  {id:'cs_2',created:baseCreated+3600,customer_details:{email:'b@example.com',name:'Bob',address:{country:'US'}},currency:'usd',amount_total:4995},
  // Left before entering an email at all (e.g. closed the tab on the very
  // first screen) — still shown, just with no name/email/country to go on.
  {id:'cs_3',created:baseCreated+7200,customer_details:null,currency:'usd',amount_total:1999},
];
const listAbandonedCheckoutSessions=async()=>({sessions,truncated:false});
const db={prepare(sql){return {bind(...args){return {all:async()=>({results:[{customer_email:'a@example.com',created_at:new Date((baseCreated+7200)*1000).toISOString()}]})}}}}};
const {onRequestGet}=new Function('hasValidSession','listAbandonedCheckoutSessions',code+'; return {onRequestGet}')(async()=>authorized, listAbandonedCheckoutSessions);
const env={ORDERS_KV:{},ORDERS_DB:db,STRIPE_SECRET_KEY:'sk_test_1'};
const url='https://trendycatch.us/admin-abandoned-checkouts';

assert.equal((await onRequestGet({request:new Request(url),env})).status,401);
authorized=true;
assert.equal((await onRequestGet({request:new Request(url),env:{ORDERS_KV:{}}})).status,503);

const res=await onRequestGet({request:new Request(url),env});
assert.equal(res.status,200);
const body=await res.json();
assert.equal(body.checkouts.length,3,'every expired session is shown, including ones with no customer_details at all');
const unidentified=body.checkouts.find(c=>c.id==='cs_3');
assert.equal(unidentified.email,null);
assert.equal(unidentified.name,null);
const alice=body.checkouts.find(c=>c.email==='a@example.com');
const bob=body.checkouts.find(c=>c.email==='b@example.com');
assert.equal(alice.recovered,true,'Alice placed a paid order after her abandoned checkout, so she should show as recovered');
assert.equal(bob.recovered,false,'Bob has no matching paid order, so he should show as not recovered');
assert.equal(alice.country,'AU');
assert.equal(alice.currency,'AUD');

console.log('Auth check, missing-Stripe-config check, recovery matching, and no-customer-detail sessions still showing passed.');
