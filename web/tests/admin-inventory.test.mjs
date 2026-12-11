import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-inventory.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

let authorized=false;
let overrides=[]; // {product_id,quantity,updated_at}

function makeDb(){
  return {
    prepare(sql){
      const bound=(...args)=>({
        async first(){ return null; },
        async all(){
          if (sql.includes('FROM inventory_overrides')) return {results: overrides.slice()};
          return {results:[]};
        },
        async run(){
          if (sql.startsWith('DELETE FROM inventory_overrides')) {
            overrides=overrides.filter(o=>o.product_id!==args[0]);
          } else if (sql.startsWith('INSERT INTO inventory_overrides')) {
            const [product_id,quantity,updated_at]=args;
            const existing=overrides.find(o=>o.product_id===product_id);
            if (existing) { existing.quantity=quantity; existing.updated_at=updated_at; }
            else overrides.push({product_id,quantity,updated_at});
          }
          return {success:true};
        },
      });
      return {...bound(), bind:(...args)=>bound(...args)};
    },
  };
}

const fakeProducts=[{id:'p1',title:'Cat Tree',images:['https://x/img.jpg']},{id:'p2',title:'Dog Bed'}];
globalThis.fetch=async(url)=>{
  if (String(url).endsWith('/products.json')) return new Response(JSON.stringify(fakeProducts),{status:200});
  throw new Error('unexpected fetch '+url);
};

const {onRequestGet,onRequestPost}=new Function('hasValidSession',code+'; return {onRequestGet,onRequestPost}')(async()=>authorized);
const db=makeDb();
const baseUrl='https://trendycatch.us/admin-inventory';

assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}})).status,401);
authorized=true;
assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{}}})).status,503);

// Default quantity when no override exists
{
  const res=await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.items.length,2);
  assert.equal(body.defaultQuantity,50);
  assert.equal(body.items[0].quantity,50);
  assert.equal(body.items[0].isOverride,false);
}

// Set an override
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({productId:'p1',quantity:12})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.quantity,12);
  assert.equal(body.isOverride,true);
}

// Reflected in the list
{
  const res=await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  const p1=body.items.find(i=>i.productId==='p1');
  assert.equal(p1.quantity,12);
  assert.equal(p1.isOverride,true);
}

// Clearing an override goes back to the default
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({productId:'p1',quantity:null})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.quantity,50);
  assert.equal(body.isOverride,false);
}

// Rejects a bad quantity
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({productId:'p1',quantity:-5})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,400);
}

console.log('Auth checks, default quantity, override set/clear, and validation passed.');
