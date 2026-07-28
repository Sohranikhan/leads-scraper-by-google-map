/* =============================================================================
 * Places Scraper Pro - content-script.js
 *
 * Scrapes Google Maps search-result listings from the left-hand results panel.
 *
 * IMPORTANT: Google Maps' DOM structure is obfuscated and changes frequently.
 * The selectors below prefer aria-label, role attributes, and structural
 * patterns over brittle class names, but they WILL need periodic maintenance
 * when Google updates its UI. If extraction stops working, update the
 * selector helpers in the SELECTORS section and the parse* functions.
 * ========================================================================== */

(() => {
  "use strict";

  // ---------------------------------------------------------------------------
  // Config
  // ---------------------------------------------------------------------------
  const SCROLL_WAIT_MS = 650;      // wait between scroll increments
  const STALL_TIMEOUT_MS = 2500;   // no new results for this long => done
  const MAX_SCROLL_LOOP = 2000;    // hard safety cap on scroll iterations

  // ---------------------------------------------------------------------------
  // Messaging helpers
  // ---------------------------------------------------------------------------
  function sendToBackground(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            // Swallow "receiver missing" errors when the SW is asleep.
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: true });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  function status(msg) {
    sendToBackground({ type: "PROGRESS", message: msg });
  }

  // ---------------------------------------------------------------------------
  // Selector helpers
  // ---------------------------------------------------------------------------
  // The results panel is the scrollable feed on the left. Google uses a
  // `role="feed"` container for the list of results.
  function getResultsFeed() {
    // Primary: the element with role="feed" that contains the listings.
    const feeds = document.querySelectorAll('div[role="feed"]');
    for (const f of feeds) {
      if (f.querySelector('a[href*="/maps/place/"]')) return f;
    }
    // Fallback: the scrollable sidebar container.
    const sidebar = document.querySelector('div[role="feed"], div[jsaction*="pane"]');
    if (sidebar) return sidebar;
    // Last resort: largest scrollable div on the left side.
    const candidates = Array.from(document.querySelectorAll('div')).filter((d) => {
      const st = getComputedStyle(d);
      return (st.overflowY === "auto" || st.overflowY === "scroll") && d.scrollHeight > d.clientHeight;
    });
    candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
    return candidates[0] || null;
  }

  // Each listing is an <a> with href containing /maps/place/ OR a div[role="article"].
  function getListings() {
    const feed = getResultsFeed();
    if (!feed) return [];
    // Anchor-based: each result links to a place.
    const anchors = Array.from(feed.querySelectorAll('a[href*="/maps/place/"]'));
    // De-duplicate anchors by their href.
    const seen = new Set();
    const listings = [];
    for (const a of anchors) {
      const href = a.href;
      if (seen.has(href)) continue;
      seen.add(href);
      // The enclosing "card" is the nearest ancestor with role="article" or
      // a div that contains the title + rating + address together.
      const card = a.closest('[role="article"]') || a.closest('div[class]') || a;
      listings.push({ anchor: a, card });
    }
    return listings;
  }

  // ---------------------------------------------------------------------------
  // Parsing helpers
  // ---------------------------------------------------------------------------
  function cleanText(s) {
    if (!s) return "";
    return s.replace(/\s+/g, " ").trim();
  }

  function parseLatLngFromUrl(url) {
    if (!url) return { lat: "", lng: "" };
    // Google Maps place URLs often contain !3d<lat>!4d<lng> or ?q=<lat>,<lng>
    const d3 = url.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (d3) return { lat: d3[1], lng: d3[2] };
    const q = url.match(/[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (q) return { lat: q[1], lng: q[2] };
    const center = url.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    if (center) return { lat: center[1], lng: center[2] };
    return { lat: "", lng: "" };
  }

  function extractPlaceId(url) {
    if (!url) return "";
    const m = url.match(/0x[0-9a-fA-F]+:0x[0-9a-fA-F]+/) ||
             url.match(/ChIJ[A-Za-z0-9_-]+/) ||
             url.match(/place_id=([A-Za-z0-9_-]+)/);
    return m ? (m[1] || m[0]) : url;
  }

  // Extract a field from a card by looking for known aria-labels / structural cues.
  function findField(card, patterns) {
    for (const sel of patterns) {
      const el = card.querySelector(sel);
      if (el && cleanText(el.textContent)) return cleanText(el.textContent);
    }
    return "";
  }

  function parseListing(anchor, card) {
    const mapsUrl = anchor.href;
    const { lat, lng } = parseLatLngFromUrl(mapsUrl);
    const placeId = extractPlaceId(mapsUrl);

    // --- Business name ---
    // The anchor text is usually the business name. Fallback to role="heading".
    let businessName = cleanText(anchor.textContent);
    if (!businessName) {
      const h = card.querySelector('[role="heading"], h2, h3');
      businessName = h ? cleanText(h.textContent) : "";
    }

    // --- Category ---
    // Often appears right after the rating, in a span with aria-label like "· Restaurant".
    let category = "";
    const catEl = card.querySelector('span[jsaction*="category"], button[jsaction*="category"]');
    if (catEl) {
      category = cleanText(catEl.textContent);
    } else {
      // Fallback: look for a span that contains "·" separator near the rating.
      const spans = Array.from(card.querySelectorAll("span"));
      for (const s of spans) {
        const t = cleanText(s.textContent);
        if (t.startsWith("·") || t.startsWith("•")) {
          category = t.replace(/^[·•]\s*/, "");
          break;
        }
      }
    }

    // --- Rating & review count ---
    // Rating is usually in a span with role="img" and aria-label like "4.5 stars".
    let rating = "";
    let reviewCount = "";
    const ratingEl = card.querySelector('span[role="img"][aria-label*="star"], span[aria-label*="star"]');
    if (ratingEl) {
      const al = ratingEl.getAttribute("aria-label") || "";
      const m = al.match(/(\d+(?:\.\d+)?)\s*star/i);
      if (m) rating = m[1];
    }
    if (!rating) {
      const numEl = card.querySelector('span[role="img"]');
      if (numEl) {
        const m = cleanText(numEl.textContent).match(/(\d+(?:\.\d+)?)/);
        if (m) rating = m[1];
      }
    }
    // Review count: a number near the rating, often in a span following the stars.
    const reviewEl = card.querySelector('span[aria-label*="review"], span[jsaction*="review"]');
    if (reviewEl) {
      const m = cleanText(reviewEl.textContent).match(/(\d[\d,]*)/);
      if (m) reviewCount = m[1].replace(/,/g, "");
    }
    if (!reviewCount) {
      // Fallback: find a standalone number near the rating span.
      const spans = Array.from(card.querySelectorAll("span"));
      for (const s of spans) {
        const t = cleanText(s.textContent);
        if (/^\(\d[\d,]*\)$/.test(t) || /^\d[\d,]*\s*review/i.test(t)) {
          const m = t.match(/(\d[\d,]*)/);
          if (m) { reviewCount = m[1].replace(/,/g, ""); break; }
        }
      }
    }

    // --- Address, phone, hours ---
    // These appear in a group of spans/divs below the rating. Google often
    // labels them with aria-label or data-tooltip. We gather candidate text
    // blocks and classify them.
    const textBlocks = [];
    const blockEls = card.querySelectorAll("span, div");
    for (const el of blockEls) {
      // Only consider leaf-ish elements (no child elements with the same text).
      if (el.children.length === 0) {
        const t = cleanText(el.textContent);
        if (t && t.length > 1 && !textBlocks.includes(t)) textBlocks.push(t);
      }
    }

    let address = "";
    let phone = "";
    let hours = "";
    let website = "";

    // Website link
    const webLink = card.querySelector('a[href^="http"]:not([href*="google.com/maps"])');
    if (webLink) website = webLink.href;

    // Classify text blocks
    for (const t of textBlocks) {
      if (!phone && /(?:\+?\d[\d\s().-]{7,}\d)/.test(t) && /\d{3}/.test(t)) {
        phone = t;
        continue;
      }
      if (!hours && /(open|closed|opens|closes|am|pm)/i.test(t) && /\d/.test(t)) {
        hours = t;
        continue;
      }
      if (!address && /\d+\s+[A-Za-z]/.test(t) && /(street|st|avenue|ave|road|rd|blvd|drive|dr|lane|ln|way|court|ct|highway|hwy|suite|ste|unit|#)/i.test(t)) {
        address = t;
        continue;
      }
      // Plus code looks like "XXXXXX+XX"
      if (!address && /^[A-Z0-9]{4}\+[A-Z0-9]{2,}/.test(t)) {
        address = t;
        continue;
      }
    }

    // Fallback for address: the last long text block that isn't category/rating.
    if (!address) {
      for (const t of textBlocks) {
        if (t !== businessName && t !== category && t !== rating &&
            t !== reviewCount && t !== phone && t !== hours &&
            t.length > 8 && /[A-Za-z]/.test(t) && /\d/.test(t)) {
          address = t;
          break;
        }
      }
    }

    // Phone fallback via aria-label
    if (!phone) {
      const phoneEl = card.querySelector('[data-item-id^="phone"], [aria-label*="Phone"]');
      if (phoneEl) phone = cleanText(phoneEl.getAttribute("aria-label") || phoneEl.textContent);
    }

    // Hours fallback via aria-label
    if (!hours) {
      const hoursEl = card.querySelector('[aria-label*="Hours"], [data-item-id^="oh"]');
      if (hoursEl) hours = cleanText(hoursEl.getAttribute("aria-label") || hoursEl.textContent);
    }

    return {
      business_name: businessName,
      category,
      rating,
      review_count: reviewCount,
      address,
      phone,
      website,
      maps_url: mapsUrl,
      place_id: placeId,
      latitude: lat,
      longitude: lng,
      hours
    };
  }

  // ---------------------------------------------------------------------------
  // Scrape current page
  // ---------------------------------------------------------------------------
  function scrapeCurrentPage() {
    const listings = getListings();
    const records = [];
    const seen = new Set();
    for (const { anchor, card } of listings) {
      const rec = parseListing(anchor, card);
      if (!rec.business_name && !rec.maps_url) continue;
      if (seen.has(rec.place_id)) continue;
      seen.add(rec.place_id);
      records.push(rec);
    }
    return records;
  }

  // ---------------------------------------------------------------------------
  // Auto-scroll ("All pages" mode)
  // ---------------------------------------------------------------------------
  async function scrapeAllPages(maxResults) {
    const feed = getResultsFeed();
    if (!feed) {
      status("Could not find the results panel to scroll.");
      return [];
    }

    const collected = new Map(); // place_id -> record
    let lastCount = 0;
    let stableIterations = 0;
    let loop = 0;

    function harvest() {
      const listings = getListings();
      let newThisPass = 0;
      for (const { anchor, card } of listings) {
        const rec = parseListing(anchor, card);
        if (!rec.business_name && !rec.maps_url) continue;
        if (collected.has(rec.place_id)) continue;
        collected.set(rec.place_id, rec);
        newThisPass++;
      }
      return newThisPass;
    }

    function scrollToNext() {
      feed.scrollTo({ top: feed.scrollHeight, behavior: "smooth" });
      // Also try scrolling any inner scrollable container.
      const inner = feed.querySelector('div[style*="overflow"]') || feed;
      inner.scrollTop = inner.scrollHeight;
    }

    status(`Starting scroll scrape (cap: ${maxResults || "none"})…`);

    while (loop < MAX_SCROLL_LOOP) {
      loop++;
      const added = harvest();
      const total = collected.size;

      if (total >= (maxResults || Infinity)) {
        status(`Reached cap of ${maxResults}. Stopping.`);
        break;
      }

      if (added > 0) {
        stableIterations = 0;
        status(`Scraped ${total} listings…`);
      } else {
        stableIterations++;
      }

      if (stableIterations >= 4) {
        // No new results for ~4 iterations => exhausted.
        status(`No new results after scrolling. Done with ${total} listings.`);
        break;
      }

      scrollToNext();
      await new Promise((r) => setTimeout(r, SCROLL_WAIT_MS));

      // Detect stall via scrollHeight stability.
      if (feed.scrollHeight === lastCount) {
        stableIterations++;
      } else {
        stableIterations = 0;
        lastCount = feed.scrollHeight;
      }
    }

    return Array.from(collected.values());
  }

  // ---------------------------------------------------------------------------
  // Message router
  // ---------------------------------------------------------------------------
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === "PING") {
      sendResponse({ ok: true, url: location.href });
      return;
    }

    if (message.type === "SCRAPE") {
      (async () => {
        const scope = message.scope || "current";
        const maxResults = message.maxResults || 0;
        try {
          status("Scraping current listings…");
          let records;
          if (scope === "all") {
            records = await scrapeAllPages(maxResults);
          } else {
            records = scrapeCurrentPage();
          }
          await sendToBackground({ type: "RECORDS", records });
          status(`Done. Scraped ${records.length} listings.`);
        } catch (e) {
          status(`Error: ${String(e)}`);
        }
      })();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "STOP") {
      // Best-effort: we can't truly interrupt the async loop, but setting a
      // flag would require shared state. For now, acknowledge.
      sendResponse({ ok: true });
      return;
    }
  });

  // Signal that the content script is alive.
  sendToBackground({ type: "CONTENT_READY", url: location.href });
})();
