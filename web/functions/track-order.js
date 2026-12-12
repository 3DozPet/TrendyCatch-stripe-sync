// Returns safe delivery milestones for a tracking number. If 17TRACK doesn't
// recognise the number yet (it was saved on the order but never submitted to
// 17TRACK's own register endpoint), this registers it now -- see
// _lib/track17.ts for why that step was missing and what it fixes.
//
// Registration is attempted on every path that comes back without real
// milestones -- not just a clean "accepted: []" response, but also when
// 17TRACK's gettrackinfo call itself errors for this number (non-OK
// response, or a non-zero `code`). A number 17TRACK can't auto-detect a
// carrier for (an unusual format, or a small regional courier it only
// partly recognises) can error out at the lookup step rather than just
// returning empty, and that used to mean it silently never got registered
// at all -- registering is cheap and idempotent, so it's always the safe
// thing to try here.
import { registerTrack17NumberWithFallbacks } from "./_lib/track17";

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
    const response=await fetch("https://api.17track.net/track/v2.4/gettrackinfo",{method:"POST",headers:{"Content-Type":"application/json","17token":env.TRACK17_API_KEY},body:JSON.stringify([{number:n}])});
    if(!response.ok){ await register(); return json(settingUpMessage); }
    const data=await response.json();
    if(data.code!==0){ await register(); return json(settingUpMessage); }
    const shipments=Array.isArray(data.data?.accepted)?data.data.accepted:[];
    if(!shipments.length){
      // Not (yet) registered with 17TRACK -- register it now so the courier
      // data starts flowing in, instead of leaving this parcel stuck showing
      // "Shipped" forever. 17TRACK still needs time to pull the first
      // update from the carrier, so this request itself can't return
      // anything newer yet.
      await register();
      return json(settingUpMessage);
    }
    const labels={Arrival:"Received by courier",AvailableForPickup:"Available for pickup",OutForDelivery:"Out for delivery",Delivered:"Delivered"};
    const updates=[];
    for(const s of shipments){
      const milestones=s?.track_info?.time_metrics?.milestone;
      if(!Array.isArray(milestones)) continue;
      for(const m of milestones){
        if(!Object.hasOwn(labels,m?.key_stage)) continue;
        const time=m.time_utc||m.time_iso;
        if(typeof time!=="string" || !/^\d{4}-\d{2}-\d{2}T/.test(time) || Number.isNaN(Date.parse(time))) continue;
        if(!updates.some(x=>x.stage===m.key_stage)) updates.push({stage:m.key_stage,label:labels[m.key_stage],time:new Date(time).toISOString()});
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
