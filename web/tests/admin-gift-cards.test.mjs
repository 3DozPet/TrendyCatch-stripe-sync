import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-gift-cards.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

let authorized=false;
let cards=[]; // gift cards
let redemptions=[];

function makeDb(){
  return {
    prepare(sql){
      const bound=(...args)=>({
        async first(){
          if (sql.includes('FROM gift_cards WHERE code = ?')) return cards.find(c=>c.code===args[0]) || null;
          if (sql.startsWith('SELECT * FROM gift_cards WHERE id = ?')) return cards.find(c=>c.id===args[0]) || null;
          return null;
        },
        async all(){
          if (sql.includes('FROM gift_cards ORDER BY created_at')) return {results: cards.slice().sort((a,b)=>b.created_at.localeCompare(a.created_at))};
          return {results:[]};
        },
        async run(){
          if (sql.startsWith('INSERT INTO gift_cards')) {
            const [id,code,initial_balance_cents,balance_cents,currency,recipient_name,recipient_email,note,created_at,updated_at]=args;
            cards.push({id,code,initial_balance_cents,balance_cents,currency,recipient_name,recipient_email,note,status:'active',created_at,updated_at});
          } else if (sql.startsWith("UPDATE gift_cards SET status = 'void'")) {
            const [updated_at,id]=args;
            const row=cards.find(c=>c.id===id);
            if (row){row.status='void';row.updated_at=updated_at;}
          } else if (sql.startsWith('UPDATE gift_cards SET balance_cents')) {
            const [balance_cents,status,updated_at,id]=args;
            const row=cards.find(c=>c.id===id);
            if (row){row.balance_cents=balance_cents;row.status=status;row.updated_at=updated_at;}
          } else if (sql.startsWith('INSERT INTO gift_card_redemptions')) {
            const [id,gift_card_id,order_reference,amount_cents,created_at]=args;
            redemptions.push({id,gift_card_id,order_reference,amount_cents,created_at});
          }
          return {success:true};
        },
      });
      return {...bound(), bind:(...args)=>bound(...args)};
    },
  };
}

let fetchCalls=[];
globalThis.fetch=async(url,opts)=>{
  fetchCalls.push({url:String(url),opts});
  if (String(url)==='https://api.resend.com/emails') return new Response(JSON.stringify({id:'em_1'}),{status:200});
  throw new Error('unexpected fetch '+url);
};

const {onRequestGet,onRequestPost,onRequestPatch}=new Function('hasValidSession',code+'; return {onRequestGet,onRequestPost,onRequestPatch}')(async()=>authorized);
const db=makeDb();
const baseUrl='https://trendycatch.us/admin-gift-cards';

assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}})).status,401);
authorized=true;
assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{}}})).status,503);

let cardId;
// Create without email (no RESEND_API_KEY) still succeeds
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({amount:50,recipientEmail:'friend@example.com',recipientName:'Sam',sendEmail:true})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const body=await res.json();
  cardId=body.id;
  assert.equal(body.balanceCents,5000);
  assert.match(body.code,/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal(body.email.sent,false);
  assert.ok(body.email.error.includes('RESEND_API_KEY'));
  assert.equal(fetchCalls.length,0);
}

// Create with RESEND_API_KEY actually sends
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({amount:25,recipientEmail:'b@example.com',sendEmail:true})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db,RESEND_API_KEY:'re_test'}});
  const body=await res.json();
  assert.equal(body.email.sent,true);
  assert.equal(fetchCalls.length,1);
  assert.equal(fetchCalls[0].url,'https://api.resend.com/emails');
  const sentBody=JSON.parse(fetchCalls[0].opts.body);
  assert.deepEqual(sentBody.to,['b@example.com']);
  assert.ok(sentBody.html.includes(body.code));
}

// List
{
  const res=await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.giftCards.length,2);
}

// Redeem partial
{
  const req=new Request(baseUrl,{method:'PATCH',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:cardId,action:'redeem',amount:20,orderReference:'ord_1'})});
  const res=await onRequestPatch({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.balanceCents,3000);
  assert.equal(body.status,'active');
  assert.equal(redemptions.length,1);
}

// Redeeming more than the balance fails
{
  const req=new Request(baseUrl,{method:'PATCH',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:cardId,action:'redeem',amount:999})});
  const res=await onRequestPatch({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,400);
}

// Redeem to zero marks it redeemed
{
  const req=new Request(baseUrl,{method:'PATCH',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:cardId,action:'redeem',amount:30})});
  const res=await onRequestPatch({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.balanceCents,0);
  assert.equal(body.status,'redeemed');
}

// Voiding another card
{
  const otherId=cards[1].id;
  const req=new Request(baseUrl,{method:'PATCH',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:otherId,action:'void'})});
  const res=await onRequestPatch({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  assert.equal(cards.find(c=>c.id===otherId).status,'void');
}

console.log('Auth checks, create+email, list, redeem (partial/over/full) and void flows passed.');
