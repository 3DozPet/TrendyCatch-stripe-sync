import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-send-followup.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));
let authorized=false;
const orders={
  delivered_order:{delivered_at:'2026-12-01T00:00:00.000Z'},
  not_delivered_order:{delivered_at:null},
};
const db={prepare(sql){return {bind(...args){return {first:async()=>orders[args[0]] !== undefined ? orders[args[0]] : null}}}}};
const emailCalls=[];
const sendOrderEmail=async(env,orderId,kind)=>{emailCalls.push({orderId,kind}); return {ok:true}};
const {onRequestPost}=new Function('hasValidSession','sendOrderEmail',code+'; return {onRequestPost}')(async()=>authorized, sendOrderEmail);
const env={ORDERS_KV:{},ORDERS_DB:db};
const url='https://trendycatch.us/admin-send-followup';
const req=(body,headers)=>new Request(url,{method:'POST',headers:{Origin:'https://trendycatch.us','Content-Type':'application/json',...headers},body:JSON.stringify(body)});

assert.equal((await onRequestPost({request:req({id:'delivered_order'}),env})).status,401);
authorized=true;
assert.equal((await onRequestPost({request:req({id:'delivered_order'},{Origin:'https://other.example'}),env})).status,403);
assert.equal((await onRequestPost({request:req({id:'not-valid id!'}),env})).status,400);
assert.equal((await onRequestPost({request:req({id:'missing_order'}),env})).status,404);
assert.equal((await onRequestPost({request:req({id:'not_delivered_order'}),env})).status,409);
assert.equal(emailCalls.length,0);

const res=await onRequestPost({request:req({id:'delivered_order'}),env});
assert.equal(res.status,200);
const body=await res.json();
assert.equal(body.ok,true);
assert.equal(emailCalls.length,1);
assert.deepEqual(emailCalls[0],{orderId:'delivered_order',kind:'delivered'});

console.log('Auth, origin, validation, not-found, not-yet-delivered, and the manual send itself all passed.');
