// Analytics for /blog/ pages. The blog had no tracking at all, so organic
// visits to posts were invisible to GA4, the Meta/TikTok pixels and the
// admin dashboard. This mirrors what index.html/product.html already do:
// pixel IDs come from /config, and nothing fires if an ID is missing.
(function () {
  // First-touch traffic source, same logic and sessionStorage key as
  // index.html / product.html, so a visitor who lands on a blog post from
  // Google and then buys is attributed to organic_search instead of
  // "referral" (trendycatch.us) on their order.
  function detectSource() {
    var stored = sessionStorage.getItem("tc_source");
    if (stored) return stored;
    var params = new URLSearchParams(location.search);
    var source = null;
    var utm = (params.get("utm_source") || "").toLowerCase();
    if (utm) {
      if (utm.indexOf("facebook") > -1 || utm.indexOf("fb") > -1) source = "facebook";
      else if (utm.indexOf("instagram") > -1 || utm.indexOf("ig") > -1) source = "instagram";
      else if (utm.indexOf("tiktok") > -1) source = "tiktok";
      else if (utm.indexOf("youtube") > -1) source = "youtube";
      else if (utm.indexOf("google") > -1) source = "google";
      else if (utm.indexOf("pinterest") > -1) source = "pinterest";
      else source = utm;
    }
    if (!source) {
      if (params.has("fbclid")) source = "facebook";
      else if (params.has("ttclid")) source = "tiktok";
      else if (params.has("gclid") || params.has("gad_source") || params.has("gbraid") || params.has("wbraid")) source = "google";
      else if (params.has("msclkid")) source = "bing";
      else if (params.has("epik")) source = "pinterest";
    }
    if (!source && document.referrer) {
      try {
        var h = new URL(document.referrer).hostname.replace(/^www\./, "");
        if (h === location.hostname.replace(/^www\./, "")) source = null;
        else if (h.indexOf("facebook.com") > -1) source = "facebook";
        else if (h.indexOf("instagram.com") > -1) source = "instagram";
        else if (h.indexOf("tiktok.com") > -1) source = "tiktok";
        else if (h.indexOf("youtube.com") > -1) source = "youtube";
        else if (h.indexOf("google.") > -1) source = "organic_search";
        else if (h.indexOf("bing.com") > -1 || h.indexOf("duckduckgo.com") > -1 || h.indexOf("yahoo.") > -1) source = "organic_search";
        else if (h.indexOf("pinterest.") > -1) source = "pinterest";
        else source = "referral";
      } catch (e) {}
    }
    source = source || "direct";
    try { sessionStorage.setItem("tc_source", source); } catch (e) {}
    return source;
  }
  try { detectSource(); } catch (e) {}

  // Cloudflare Pages serves posts without ".html" (/blog/some-post), so match
  // both forms; /blog/ and /blog/index(.html) are the listing page.
  var lastSeg = location.pathname.replace(/\/+$/, "").split("/").pop().replace(/\.html$/, "");
  var isPost = /^\/blog\/[^/]+$/.test(location.pathname.replace(/\/+$/, "")) && lastSeg !== "index";
  var postSlug = isPost ? lastSeg : "blog-index";
  var category = (document.querySelector(".eyebrow") || {}).textContent || "";

  fetch("/config").then(function (r) { return r.json(); }).then(function (config) {
    if (config.metaPixelId) {
      !function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?
      n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;
      n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;
      t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,
      document,'script','https://connect.facebook.net/en_US/fbevents.js');
      // Same persistent anonymous external_id as index.html/product.html,
      // handed to fbq('init') as advanced-matching data (Meta hashes it
      // client-side) — without it, blog PageViews were part of why Events
      // Manager's match-quality panel flagged PageView site-wide.
      var tcExternalId;
      try { tcExternalId = localStorage.getItem("tc_external_id"); } catch (e) {}
      if (!tcExternalId) {
        try {
          tcExternalId = crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2);
          localStorage.setItem("tc_external_id", tcExternalId);
        } catch (e) {}
      }
      // Same stored welcome-code email as index.html/product.html, if the
      // visitor has already given it there.
      var tcSubscribedEmail;
      try { tcSubscribedEmail = localStorage.getItem("tc_subscribed_email"); } catch (e) {}
      var tcAdvancedMatching = {};
      if (tcExternalId) tcAdvancedMatching.external_id = tcExternalId;
      if (tcSubscribedEmail) tcAdvancedMatching.em = tcSubscribedEmail;
      fbq("init", config.metaPixelId, tcAdvancedMatching);
      fbq("track", "PageView");
    }
    if (config.tiktokPixelCode) {
      !function (w, d, t) {
        w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(var e=ttq._i[t]||[],n=0;n<e.length;n++)ttq.setAndDefer(e,e[n]);return e},ttq.load=function(e,n){var r="https://analytics.tiktok.com/i18n/pixel/events.js",o=n&&n.partner;ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=r,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};var a=document.createElement("script");a.type="text/javascript",a.async=!0,a.src=r+"?sdkid="+e+"&lib="+t;var s=document.getElementsByTagName("script")[0];s.parentNode.insertBefore(a,s)};
        ttq.load(config.tiktokPixelCode, { autoConfig: false });
        ttq.page();
      }(window, document, "ttq");
    }
    if (config.ga4MeasurementId) {
      var s = document.createElement("script");
      s.async = true;
      s.src = "https://www.googletagmanager.com/gtag/js?id=" + config.ga4MeasurementId;
      document.head.appendChild(s);
      window.dataLayer = window.dataLayer || [];
      window.gtag = function () { window.dataLayer.push(arguments); };
      gtag("js", new Date());
      // content_group lets GA4 report all blog traffic together
      // (Reports > Engagement > Pages and screens > Content group).
      gtag("config", config.ga4MeasurementId, { content_group: "Blog", blog_category: category.trim() });
      if (config.googleAdsConversionId) gtag("config", config.googleAdsConversionId);
    }
  }).catch(function () {});

  // Which posts send people to products: one GA4 event per product-link click.
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[href*='product.html?id='], a[href*='#productGrid']");
    if (!a || !window.gtag) return;
    var m = a.getAttribute("href").match(/id=([\w-]+)/);
    gtag("event", "blog_product_click", {
      blog_post: postSlug,
      product_id: m ? m[1] : "shop_all",
      link_text: (a.textContent || "").trim().slice(0, 100),
    });
  });

  // Reading depth: fires once when a reader gets 75% down a post.
  if (isPost) {
    var sent = false;
    window.addEventListener("scroll", function () {
      if (sent || !window.gtag) return;
      var h = document.documentElement;
      if ((h.scrollTop + window.innerHeight) / h.scrollHeight >= 0.75) {
        sent = true;
        gtag("event", "blog_read_75", { blog_post: postSlug });
      }
    }, { passive: true });
  }

  // Same live-visitor heartbeat as the shop pages, so blog readers show on the
  // admin dashboard's live view and in the product_view_events history.
  try {
    var vid = sessionStorage.getItem("tc_visitor_id");
    if (!vid) {
      vid = crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random();
      sessionStorage.setItem("tc_visitor_id", vid);
    }
    var ping = function () {
      fetch("/visitor-ping", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ visitorId: vid, page: location.pathname }), keepalive: true,
      }).catch(function () {});
    };
    ping();
    setInterval(ping, 20000);
  } catch (e) {}
})();
