// Returns safe delivery milestones for a tracking number. If 17TRACK doesn't
// recognise the number yet, or can't resolve it on its own because it's a
// smaller/regional carrier auto-detect can't place, lookupTrack17WithFallbacks
// retries with every known carrier code (see _lib/track17.ts) before giving
// up, and registerTrack17NumberWithFallbacks does the same for registration.
// Between the two, this covers both the "never registered" bug and the
// "registered but carrier-ambiguous so lookups still come back empty" one.
//
// Event parsing: confirmed directly against 17TRACK's live API on 2026-12-12
// (via a one-off debug endpoint, since no test fixture was available) that
// the real per-stage event history lives at
// track_info.tracking.providers[].events[], each with a `stage` field
// (Delivered, OutForDelivery, Arrival, AvailableForPickup, ...) -- NOT at
// track_info.time_metrics.milestone[].key_stage, which this file used to
// read and which doesn't exist in the actual response at all. That's why
// every order, not just carrier-ambiguous ones, was showing "not available
// yet" here even when 17TRACK's own dashboard had it marked Delivered.
import { registerTrack17NumberWithFallbacks, lookupTrack17WithFallbacks } from "./_lib/track17";

export async function onRequestPost({ request, env, waitUntil }) {
  const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
  if(!env.TRACK17_API_KEY) return json({error:"Tracking is temporarily unavailable. Please contact us for help."},503);
  if(Number(request.headers.get("content-length")||0)>1024) return json({error:"Invalid request."},400);
  let input; try { input=await request.json(); } catch { return json({error:"Please enter a tracking number."},400); }
  const n=typeof input.number==="string"?input.number.trim():"";
  if(!/^[a-zA-Z0-9-]{5,100}$/.test(n)) return json({error:"Please check your tracking number and try again."},400);
  const register=()=>{ if(typeof waitUntil==="function") waitUntil(registerTrack17NumberWithFallbacks(env,n)); else return registerTrack17NumberWithFallbacks(env,n); };
  const settingUpMessage={message:"We've just started live tracking for this parcel with the courier. Check back in a few hours for updates.",updates:[]};
  try {
    const found=await lookupTrack17WithFallbacks(env,[n]);
    const shipment=found.get(n.toUpperCase());
    if(!shipment){
      // Not (yet) registered with 17TRACK, or registered but still
      // unresolved under every carrier we know to try -- register it now
      // (also with fallbacks) so the courier data starts flowing in,
      // instead of leaving this parcel stuck showing "Shipped" forever.
      // 17TRACK still needs time to pull the first update from the
      // carrier, so this request itself can't return anything newer yet.
      await register();
      return json(settingUpMessage);
    }
    const labels={Arrival:"Received by courier",AvailableForPickup:"Available for pickup",OutForDelivery:"Out for delivery",Delivered:"Delivered"};
    const updates=[];
    const providers=shipment?.track_info?.tracking?.providers;
    if(Array.isArray(providers)){
      for(const p of providers){
        const events=p?.events;
        if(!Array.isArray(events)) continue;
        for(const e of events){
          if(!Object.hasOwn(labels,e?.stage)) continue;
          const time=e.time_utc||e.time_iso;
          if(typeof time!=="string" || !/^\d{4}-\d{2}-\d{2}T/.test(time) || Number.isNaN(Date.parse(time))) continue;
          if(!updates.some(x=>x.stage===e.stage)) updates.push({stage:e.stage,label:labels[e.stage],time:new Date(time).toISOString()});
        }
      }
    }
    updates.sort((a,b)=>Date.parse(b.time)-Date.parse(a.time));
    return json({message:updates.length?"Latest delivery updates":"Destination tracking updates are not available yet. Please check again later.",updates});
  } catch {
    // A network-level failure reaching 17TRACK at all. Still attempt
    // registration (best-effort, debounced) in case this parcel has never
    // been registered either -- but don't claim we just started tracking
    // it, since we can't even confirm 17TRACK received anything this time.
    await register();
    return json({error:"Tracking is temporarily unavailable. Please try again later."},503);
  }
}
