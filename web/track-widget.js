/* Shared "shipment progress" visual used by the homepage tracker, the
 * standalone /apps/17TRACK page, and My Orders.
 *
 * It renders ONLY on top of /track-order's response. That endpoint already
 * strips everything except four destination-side milestones (Arrival,
 * AvailableForPickup, OutForDelivery, Delivered) before it ever reaches the
 * browser — so this file never sees, and cannot show, origin/warehouse or
 * overseas-leg checkpoint data. It does not invent any route, timestamp or
 * location: every dot and date drawn here comes straight from the real
 * 17TRACK milestone the customer's own parcel has actually reached.
 */
(function (global) {
  var STAGES = [
    { key: "Placed", label: "Order placed" },
    { key: "Shipped", label: "Shipped" },
    { key: "Arrival", label: "Received by courier" },
    { key: "OutForDelivery", label: "Out for delivery" },
    { key: "Delivered", label: "Delivered" },
  ];
  // AvailableForPickup reaches the same point in the journey as Arrival.
  var STAGE_ALIASES = { AvailableForPickup: "Arrival" };

  var CSS_INJECTED = false;
  function injectCss() {
    if (CSS_INJECTED) return;
    CSS_INJECTED = true;
    var style = document.createElement("style");
    style.textContent =
      ".tcw{font-family:inherit;max-width:560px}" +
      ".tcw-steps{display:flex;align-items:flex-start;margin:18px 0 6px}" +
      ".tcw-step{flex:1;text-align:center;position:relative}" +
      ".tcw-step:first-child{flex:0 0 auto;width:28px;text-align:left}" +
      ".tcw-step:last-child{flex:0 0 auto;width:28px;text-align:right}" +
      ".tcw-dot{width:16px;height:16px;border-radius:50%;background:#d8dde3;border:2px solid #d8dde3;margin:0 auto 8px;position:relative;z-index:2;transition:background .2s,border-color .2s}" +
      ".tcw-step:first-child .tcw-dot,.tcw-step:last-child .tcw-dot{margin:0}" +
      ".tcw-dot.tcw-done{background:#16a34a;border-color:#16a34a}" +
      ".tcw-dot.tcw-current{background:#fff;border-color:#16a34a;box-shadow:0 0 0 4px rgba(22,163,74,.18)}" +
      ".tcw-dot.tcw-current::after{content:'';position:absolute;inset:3px;border-radius:50%;background:#16a34a;animation:tcw-pulse 1.6s ease-in-out infinite}" +
      "@keyframes tcw-pulse{0%,100%{opacity:1}50%{opacity:.35}}" +
      ".tcw-line{position:absolute;top:5px;left:-50%;right:50%;height:6px;border-radius:3px;background:#d8dde3;z-index:1}" +
      ".tcw-step:first-child .tcw-line{display:none}" +
      ".tcw-line.tcw-done{background:#16a34a}" +
      ".tcw-label{font-size:11px;line-height:1.3;color:#6e6480;max-width:78px;margin:0 auto}" +
      ".tcw-step:first-child .tcw-label,.tcw-step:last-child .tcw-label{max-width:none}" +
      ".tcw-label.tcw-done{color:#16a34a}" +
      ".tcw-label.tcw-current{color:#16a34a;font-weight:700}" +
      ".tcw-note{font-size:13px;color:#2b2230;background:#f1eaff;border-radius:10px;padding:10px 12px;margin-top:14px}" +
      ".tcw-history{margin-top:14px;font-size:12.5px;color:#6e6480}" +
      ".tcw-history div{padding:3px 0;border-top:1px solid #e8e0f5}" +
      ".tcw-history div:first-child{border-top:0}" +
      ".tcw-error{font-size:13px;color:#a01b1b}" +
      "@media(max-width:420px){.tcw-label{font-size:10px}}";
    document.head.appendChild(style);
  }

  function stageIndex(key) {
    var k = STAGE_ALIASES[key] || key;
    for (var i = 0; i < STAGES.length; i++) if (STAGES[i].key === k) return i;
    return -1;
  }

  // result: the parsed JSON body from POST /track-order
  function render(container, result) {
    injectCss();
    container.innerHTML = "";
    if (!result || result.error) {
      var err = document.createElement("div");
      err.className = "tcw-error";
      err.textContent = (result && result.error) || "Tracking is temporarily unavailable. Please try again later.";
      container.appendChild(err);
      return;
    }

    var updates = Array.isArray(result.updates) ? result.updates : [];
    var reached = 1; // 0=Placed is always done; 1=Shipped is implicit as soon as a number is registered
    var latestTimes = {};
    updates.forEach(function (u) {
      var idx = stageIndex(u.stage);
      if (idx > reached) reached = idx;
      var key = STAGE_ALIASES[u.stage] || u.stage;
      if (!latestTimes[key] || Date.parse(u.time) > Date.parse(latestTimes[key])) latestTimes[key] = u.time;
    });

    var wrap = document.createElement("div");
    wrap.className = "tcw";

    var steps = document.createElement("div");
    steps.className = "tcw-steps";
    STAGES.forEach(function (stage, i) {
      var step = document.createElement("div");
      step.className = "tcw-step";

      var line = document.createElement("div");
      line.className = "tcw-line" + (i <= reached ? " tcw-done" : "");
      step.appendChild(line);

      var dot = document.createElement("div");
      dot.className = "tcw-dot" + (i < reached ? " tcw-done" : i === reached ? " tcw-current" : "");
      step.appendChild(dot);

      var label = document.createElement("div");
      label.className = "tcw-label" + (i < reached ? " tcw-done" : i === reached ? " tcw-current" : "");
      label.textContent = stage.label;
      step.appendChild(label);

      steps.appendChild(step);
    });
    wrap.appendChild(steps);

    var note = document.createElement("div");
    note.className = "tcw-note";
    note.textContent =
      reached === 1
        ? "Your order is on its way. We'll show more detail here as soon as it's with the local courier."
        : reached === STAGES.length - 1
          ? "Delivered — thanks for shopping with us!"
          : result.message || "Latest delivery update";
    wrap.appendChild(note);

    var dated = STAGES.filter(function (s) { return latestTimes[s.key]; });
    if (dated.length) {
      var history = document.createElement("div");
      history.className = "tcw-history";
      dated.forEach(function (s) {
        var row = document.createElement("div");
        row.textContent = s.label + " — " + new Date(latestTimes[s.key]).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
        history.appendChild(row);
      });
      wrap.appendChild(history);
    }

    container.appendChild(wrap);
  }

  async function fetchAndRender(container, number) {
    injectCss();
    container.innerHTML = '<div class="tcw-note">Checking tracking…</div>';
    try {
      var res = await fetch("/track-order", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ number: number }),
      });
      var data = await res.json();
      if (!res.ok) { render(container, { error: data.error }); return; }
      render(container, data);
    } catch (e) {
      render(container, { error: "Tracking is temporarily unavailable. Please try again later." });
    }
  }

  global.TCTrackWidget = { render: render, fetchAndRender: fetchAndRender };
})(window);
