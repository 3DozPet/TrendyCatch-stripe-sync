import {stripTypeScriptTypes} from 'node:module'; import {readFileSync} from 'node:fs'; import assert from 'node:assert/strict';
const code=stripTypeScriptTypes(readFileSync('functions/admin-collections.ts','utf8').replace(/^import .*$/gm,'').replaceAll('export const ','const '));

let authorized=false;
let collections=[]; // {id,title,description,created_at,updated_at}
let collectionProducts=[]; // {collection_id,product_id,position}

function makeDb(){
  return {
    prepare(sql){
      const bound=(...args)=>({
        async first(){
          if (sql.includes('FROM collections WHERE id = ?')) {
            return collections.find(c=>c.id===args[0]) || null;
          }
          return null;
        },
        async all(){
          if (sql.includes('FROM collection_products WHERE collection_id = ? ORDER BY position')) {
            return {results: collectionProducts.filter(cp=>cp.collection_id===args[0]).sort((a,b)=>a.position-b.position)};
          }
          if (sql.includes('FROM collections c ORDER BY c.title')) {
            return {results: collections.slice().sort((a,b)=>a.title.localeCompare(b.title)).map(c=>({
              ...c,
              product_count: collectionProducts.filter(cp=>cp.collection_id===c.id).length,
            }))};
          }
          return {results:[]};
        },
        async run(){
          if (sql.startsWith('INSERT INTO collections')) {
            const [id,title,description,created_at,updated_at]=args;
            collections.push({id,title,description,created_at,updated_at});
          } else if (sql.startsWith('UPDATE collections SET title')) {
            const [title,description,updated_at,id]=args;
            const row=collections.find(c=>c.id===id);
            if (row){row.title=title;row.description=description;row.updated_at=updated_at;}
          } else if (sql.startsWith('DELETE FROM collection_products WHERE collection_id = ?')) {
            collectionProducts=collectionProducts.filter(cp=>cp.collection_id!==args[0]);
          } else if (sql.startsWith('INSERT INTO collection_products')) {
            const [collection_id,product_id,position]=args;
            collectionProducts.push({collection_id,product_id,position});
          } else if (sql.startsWith('DELETE FROM collections WHERE id = ?')) {
            collections=collections.filter(c=>c.id!==args[0]);
            collectionProducts=collectionProducts.filter(cp=>cp.collection_id!==args[0]);
          }
          return {success:true};
        },
      });
      return {...bound(), bind:(...args)=>bound(...args)};
    },
  };
}

const {onRequestGet,onRequestPost,onRequestDelete}=new Function('hasValidSession',code+'; return {onRequestGet,onRequestPost,onRequestDelete}')(async()=>authorized);
let db=makeDb();

const baseUrl='https://trendycatch.us/admin-collections';

// 401
assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}})).status,401);
authorized=true;

// 503
assert.equal((await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{}}})).status,503);

// Create a collection
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({title:'Dog Toys',description:'Fun stuff for dogs',productIds:['p1','p2','p3']})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  const body=await res.json();
  assert.equal(body.id,'dog-toys');
  assert.equal(collectionProducts.length,3);
}

// List shows product_count
{
  const res=await onRequestGet({request:new Request(baseUrl),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.equal(body.collections.length,1);
  assert.equal(body.collections[0].product_count,3);
}

// Get single with ordered productIds
{
  const res=await onRequestGet({request:new Request(baseUrl+'?id=dog-toys'),env:{ORDERS_KV:{},ORDERS_DB:db}});
  const body=await res.json();
  assert.deepEqual(body.productIds,['p1','p2','p3']);
}

// Update replaces products
{
  const req=new Request(baseUrl,{method:'POST',headers:{Origin:'https://trendycatch.us'},body:JSON.stringify({id:'dog-toys',title:'Dog Toys',productIds:['p9']})});
  const res=await onRequestPost({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  assert.equal(collectionProducts.length,1);
  assert.equal(collectionProducts[0].product_id,'p9');
}

// Delete
{
  const req=new Request(baseUrl+'?id=dog-toys',{method:'DELETE',headers:{Origin:'https://trendycatch.us'}});
  const res=await onRequestDelete({request:req,env:{ORDERS_KV:{},ORDERS_DB:db}});
  assert.equal(res.status,200);
  assert.equal(collections.length,0);
  assert.equal(collectionProducts.length,0);
}

console.log('Auth checks, create/list/get/update/delete collection flows passed.');
