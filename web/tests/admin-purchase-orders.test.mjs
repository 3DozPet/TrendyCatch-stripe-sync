import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-purchase-orders.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

let authorized=false;
let pos=[]; // purchase orders

function makeDb(){
  return {
    prepare(sql){
      const bound=(...args)=>({
        async first(){
          if (sql.includes('FROM purchase_orders WHERE id = ?')) return pos.find(p=>p.id===args[0]) || null;
          return null;
        },
        async all(){
          if (sql.includes('FROM purchase_orders ORDER BY created_at')) return {results: pos.slice().sort((a,b)=>b.created_at.localeCompare(a.created_at))};
          return {results:[]};
        },
        async run(){
          if (sql.startsWith('INSERT INTO purchase_orders')) {
            const [id,supplier,product_id,product_title,quantity,unit_cost_cents,currency,note,created_at,updated_at]=args;
            pos.push({id,supplier,product_id,product_title,quantity,unit_cost_cents,currency,status:'pending',note,created_at,updated_at,received_at:null});
          } else if (sql.startsWith('UPDATE purchase_orders SET')) {
            // last two params before WHERE are not fixed in count; last arg is id
            const id=args[args.length-1];
            const row=pos.find(p=>p.id===id);
            if (row) {
              // sets are: updated_at always first, then optional status+received_at, then optional note
              let i=0;
              row.updated_at=args[i++];
              if (sql.includes('status = ?')) { row.status=args[i++]; row.received_at=args[i++]; }
              if (sql.includes('note = ?')) { row.note=args[i++]; }
            }
          } else if (sql.startsWith('DELETE FROM purchase_orders WHERE id = ?')) {
            pos=pos.filter(p=>p.id!==args[0]);
          }
          return {success:true};
        },
      });
      return {...bound(), bind:(...args)=>bound(...args)};
    },
  };
}

const {onRequestGet,onRequestPost,onRequestPatch,onRequestDelete}=new Function('hasValidSession',code+'; return {onRequestGet,onRequestPost,onRequestPatch,onRequestDelete}')(async()=>authorized);
const db=makeDb();
const baseUrl='https://trendycatch.us/admin-purchase-orders';

assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}})).status,401);
authorized=true;
assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{}}})).status,503);

let poId;
// Create
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({supplier:'EPROLO',productTitle:'Cat Tree 140cm',quantity:20,unitCost:15.5})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const body=await res.json();
  poId=body.id;
  assert.ok(poId);
}

// Rejects bad quantity
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({supplier:'EPROLO',productTitle:'X',quantity:0})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,400);
}

// List
{
  const res=await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.purchaseOrders.length,1);
  assert.equal(body.purchaseOrders[0].status,'pending');
}

// Mark received
{
  const req=new Request(baseUrl,{method:'PATCH',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:poId,status:'received'})});
  const res=await onRequestPatch({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const row=pos.find(p=>p.id===poId);
  assert.equal(row.status,'received');
  assert.ok(row.received_at);
}

// Delete
{
  const req=new Request(baseUrl+'?id='+poId,{method:'DELETE',headers:{Origin:'https://trendycatch.us'}});
  const res=await onRequestDelete({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  assert.equal(pos.length,0);
}

console.log('Auth checks, create/validate/list/receive/delete purchase order flows passed.');
