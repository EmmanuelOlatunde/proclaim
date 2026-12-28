/* ============================================================
   Proclaim — Subtitle Mode overlay renderer
   ------------------------------------------------------------
   Displays the plain caption text the server sends over
   /ws/subtitle/<ROOM>/ on a transparent page. It never fetches
   content or cameras, never runs timers to advance anything, and
   reconnects on its own after a network drop or server restart.

   Pagination happens here, after the bundled fonts load, because
   only the browser knows how wide the actual glyphs are at the
   selected font/size/width. The page count is reported back to
   the server, which owns the current caption page and the
   Next/Prev stepping rules.
   ============================================================ */
(function () {
  "use strict";

  var ROOM_CODE = window.ROOM_CODE;

  var FONTS = {
    default: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    sans: '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    serif: 'Georgia, Cambria, "Times New Roman", serif',
    "noto-sans": '"Noto Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    "noto-serif": '"Noto Serif", Georgia, Cambria, "Times New Roman", serif',
    montserrat: '"Montserrat", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    merriweather: '"Merriweather", Georgia, "Times New Roman", serif'
  };

  var DEFAULT_SETTINGS = {
    font: "noto-sans",
    size: 64,
    align: "center",
    vAlign: "bottom",
    widthPct: 90,
    marginX: 60,
    marginBottom: 60,
    maxLines: 2,
    textColor: "#ffffff",
    outline: { enabled: true, color: "#000000", width: 3 },
    shadow: { enabled: true },
    showReference: true,
    showTitle: true,
    background: { mode: "box", color: "#000000", opacity: 0.65 },
    animation: { type: "fade", speedMs: 300 }
  };

  var stage = document.getElementById("stage");
  var wrap = document.getElementById("wrap");
  var box = document.getElementById("box");
  var metaEl = document.getElementById("meta");
  var textEl = document.getElementById("text");
  var probe = document.getElementById("probe");

  var ws = null;
  var reconnectDelay = 500;
  var reconnectTimer = null;
  var connected = false;

  var settings = clone(DEFAULT_SETTINGS);
  var view = null;             // latest server subtitleView
  var pages = [""];            // locally paginated caption pages
  var activeToken = null;      // token currently displayed (null while hidden)
  var serverPage = 0;
  var layoutSeq = 0;
  var pagesToken = null;       // token `pages` was measured for, or null
  var exitTimer = null;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function normalize(raw) {
    var out = clone(DEFAULT_SETTINGS);
    if (!raw || typeof raw !== "object") return out;
    ["font", "align", "vAlign"].forEach(function (k) {
      if (typeof raw[k] === "string") out[k] = raw[k];
    });
    ["size", "widthPct", "marginX", "marginBottom", "maxLines"].forEach(function (k) {
      if (typeof raw[k] === "number" && isFinite(raw[k])) out[k] = raw[k];
    });
    if (typeof raw.textColor === "string") out.textColor = raw.textColor;
    ["showReference", "showTitle"].forEach(function (k) {
      if (typeof raw[k] === "boolean") out[k] = raw[k];
    });
    if (raw.outline && typeof raw.outline === "object") {
      if (typeof raw.outline.enabled === "boolean") out.outline.enabled = raw.outline.enabled;
      if (typeof raw.outline.color === "string") out.outline.color = raw.outline.color;
      if (typeof raw.outline.width === "number") out.outline.width = raw.outline.width;
    }
    if (raw.shadow && typeof raw.shadow === "object" &&
        typeof raw.shadow.enabled === "boolean") {
      out.shadow.enabled = raw.shadow.enabled;
    }
    if (raw.background && typeof raw.background === "object") {
      if (typeof raw.background.mode === "string") out.background.mode = raw.background.mode;
      if (typeof raw.background.color === "string") out.background.color = raw.background.color;
      if (typeof raw.background.opacity === "number") out.background.opacity = raw.background.opacity;
    }
    if (raw.animation && typeof raw.animation === "object") {
      if (typeof raw.animation.type === "string") out.animation.type = raw.animation.type;
      if (typeof raw.animation.speedMs === "number") out.animation.speedMs = raw.animation.speedMs;
    }
    return out;
  }

  function hexToRgba(hex, alpha) {
    var h = /^#[0-9a-f]{6}$/i.test(hex || "") ? hex : "#000000";
    var r = parseInt(h.slice(1, 3), 16);
    var g = parseInt(h.slice(3, 5), 16);
    var b = parseInt(h.slice(5, 7), 16);
    var a = Math.max(0, Math.min(1, alpha == null ? 1 : alpha));
    return "rgba(" + r + ", " + g + ", " + b + ", " + a + ")";
  }

  function scaleForViewport() {
    var w = window.innerWidth || 1920;
    var h = window.innerHeight || 1080;
    var s = Math.min(w / 1920, h / 1080);
    return s > 0 ? s : 1;
  }

  function textShadowFor(st, unitPx) {
    var parts = [];
    if (st.outline && st.outline.enabled && st.outline.width > 0) {
      var w = Math.max(0.5, st.outline.width * unitPx);
      var color = st.outline.color || "#000000";
      // An 8-direction ring reads as a clean outline without eating the
      // glyph fill the way a heavy -webkit-text-stroke does.
      for (var i = 0; i < 8; i++) {
        var a = (Math.PI * 2 * i) / 8;
        var dx = (Math.cos(a) * w).toFixed(2);
        var dy = (Math.sin(a) * w).toFixed(2);
        parts.push(dx + "px " + dy + "px 0 " + color);
      }
    }
    if (st.shadow && st.shadow.enabled) {
      parts.push("0 " + (4 * unitPx).toFixed(2) + "px " + (12 * unitPx).toFixed(2) +
        "px rgba(0, 0, 0, 0.75)");
    }
    return parts.length ? parts.join(", ") : "none";
  }

  function applySettings() {
    var root = document.documentElement;
    var scale = scaleForViewport();
    var unit = scale + "px";
    var st = settings;

    root.style.setProperty("--s-unit", unit);
    root.style.setProperty("--s-font", FONTS[st.font] || FONTS.default);
    root.style.setProperty("--s-size", (st.size * scale) + "px");
    root.style.setProperty("--s-align", st.align);
    root.style.setProperty("--s-margin-bottom", (st.marginBottom * scale) + "px");
    root.style.setProperty("--s-color", st.textColor);
    root.style.setProperty("--s-bg",
      (st.background.mode === "none") ? "transparent" :
        hexToRgba(st.background.color, st.background.opacity));
    root.style.setProperty("--s-speed", Math.round(st.animation.speedMs) + "ms");
    root.style.setProperty("--s-text-shadow", textShadowFor(st, scale));

    stage.setAttribute("data-valign", st.vAlign);
    stage.setAttribute("data-anim", st.animation.type);
    stage.setAttribute("data-bg", st.background.mode);

    // Width (percent of viewport) capped so the side margins are always kept.
    var vw = window.innerWidth || 1920;
    var maxW = Math.max(0, vw - 2 * st.marginX * scale);
    var wantW = vw * (st.widthPct / 100);
    wrap.style.width = Math.round(Math.min(wantW, maxW)) + "px";
  }

  function fontsReady() {
    if (!document.fonts) return Promise.resolve();
    var fam = FONTS[settings.font] || FONTS.default;
    var m = fam.match(/"([^"]+)"/);
    var px = Math.round(settings.size * scaleForViewport());
    // Pass the actual caption text so every unicode-range subset it needs
    // (Yoruba under-dots live in latin-ext/vietnamese) is loaded before we
    // measure glyph widths.
    var sample = (view && view.text) || "Aa";
    var loads = [];
    if (m && typeof document.fonts.load === "function") {
      // Text is 700 weight; load both weights so the fallback face never
      // gets measured by mistake.
      loads.push(document.fonts.load('700 ' + Math.max(1, px) + 'px "' + m[1] + '"', sample));
      loads.push(document.fonts.load('400 ' + Math.max(1, px) + 'px "' + m[1] + '"', sample));
    }
    return Promise.all(loads.map(function (p) {
      return Promise.resolve(p).catch(function () {});
    })).then(function () {
      return document.fonts.ready ? document.fonts.ready.catch(function () {}) : null;
    });
  }

  function availableTextWidth() {
    var wrapStyle = window.getComputedStyle(wrap);
    var wrapW = wrap.clientWidth;
    var boxStyle = window.getComputedStyle(box);
    var padL = parseFloat(boxStyle.paddingLeft) || 0;
    var padR = parseFloat(boxStyle.paddingRight) || 0;
    // clientWidth excludes borders; wrap has none.
    var w = wrapW - padL - padR;
    if (!(w > 20)) w = (parseFloat(wrapStyle.width) || 100) - padL - padR;
    return Math.max(20, w);
  }

  function paginateNow() {
    var text = (view && view.text) || "";
    var avail = availableTextWidth();
    var fitsLine = function (line) {
      probe.textContent = line;
      return probe.getBoundingClientRect().width <= avail + 0.5;
    };
    pages = window.SubtitlePaginate.paginate(text, {
      maxLines: settings.maxLines,
      fitsLine: fitsLine
    });
    if (!pages.length) pages = [""];
    pagesToken = (view && view.token) || null;
    return pages.length;
  }

  function reportPages() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!view || !view.token) return;
    ws.send(JSON.stringify({
      type: "subtitle_pages",
      token: view.token,
      count: pages.length
    }));
  }

  function isViewVisible() {
    return !!(view && view.visible && typeof view.text === "string" &&
      view.text.trim().length > 0);
  }

  function updateMeta() {
    var text = "";
    if (view && isViewVisible()) {
      var meta = view.meta || {};
      if (view.source === "scripture" && settings.showReference) {
        text = meta.reference || "";
      } else if (view.source === "song" && settings.showTitle) {
        text = meta.title || "";
      }
    }
    if (text) {
      metaEl.textContent = text;
      metaEl.hidden = false;
    } else {
      metaEl.textContent = "";
      metaEl.hidden = true;
    }
  }

  function pageIndex() {
    var n = Math.max(1, pages.length);
    var p = Math.max(0, Math.min(serverPage, n - 1));
    return p;
  }

  function enterCaption() {
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    // Commit the hidden pose without a transition, then re-enable the
    // transition and switch to the visible pose. The forced reflow is what
    // makes the entrance animate, and unlike requestAnimationFrame it still
    // runs in a throttled/background browser source.
    box.classList.add("s-no-anim");
    box.classList.remove("is-visible");
    void box.offsetWidth;
    box.classList.remove("s-no-anim");
    box.classList.add("is-visible");
  }

  function exitCaption() {
    activeToken = null;
    box.classList.remove("is-visible");
    if (exitTimer) clearTimeout(exitTimer);
    var ms = settings.animation.type === "none" ? 0 : settings.animation.speedMs;
    exitTimer = window.setTimeout(function () {
      exitTimer = null;
      // Keep the last text in the DOM (invisible) so a reconnect or Show
      // does not flash an empty box before the next frame paints.
    }, ms + 30);
  }

  function drawCurrent(opts) {
    opts = opts || {};
    if (!isViewVisible()) {
      exitCaption();
      return;
    }
    updateMeta();
    var token = view.token || null;
    var tokenChanged = token !== activeToken;
    var wasVisible = box.classList.contains("is-visible");

    textEl.textContent = pages[pageIndex()] || "";

    if (tokenChanged || !wasVisible) {
      activeToken = token;
      if (opts.noEntrance && isViewVisible()) {
        if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
        box.classList.add("is-visible");
      } else {
        enterCaption();
      }
    } else {
      // Same caption, different page or a live style change: update in place,
      // never replay the entrance animation.
      if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
      box.classList.add("is-visible");
    }
  }

  function relayoutAndDraw(opts) {
    opts = opts || {};
    var seq = ++layoutSeq;
    fontsReady().then(function () {
      if (seq !== layoutSeq) return;
      paginateNow();
      drawCurrent(opts);
      reportPages();
    });
  }

  function applyStyleMessage(msg) {
    settings = normalize(msg.subtitle);
    applySettings();
    var layoutChanged = !!msg.layoutChanged;
    if (typeof msg.page === "number") serverPage = msg.page;
    if (layoutChanged) {
      // Re-paginate against the new geometry; no entrance replay.
      relayoutAndDraw({ noEntrance: true });
    } else {
      updateMeta();
      // Non-layout settings (colour, background, shadow, alignment...) are
      // pure CSS; keep the visible caption untouched.
      if (!isViewVisible()) {
        exitCaption();
      } else {
        textEl.textContent = pages[pageIndex()] || "";
        if (!box.classList.contains("is-visible")) box.classList.add("is-visible");
      }
    }
  }

  function connect() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var url = proto + "//" + location.host + "/ws/subtitle/" + encodeURIComponent(ROOM_CODE) + "/";
    try {
      ws = new WebSocket(url);
    } catch (e) {
      scheduleReconnect();
      return;
    }

    ws.onopen = function () {
      connected = true;
      reconnectDelay = 500;
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }

      if (msg.type === "state") {
        var st = msg.state || {};
        settings = normalize(st.subtitle);
        applySettings();
        view = st.subtitleView || null;
        serverPage = view && typeof view.page === "number" ? view.page : 0;
        // A fresh snapshot (initial load or reconnect) should draw without
        // waiting for another message.
        if (isViewVisible()) {
          relayoutAndDraw();
        } else {
          // Hidden/blank snapshot: still measure so pages are ready if the
          // same slide is shown again (Show/unblank) without a token change.
          relayoutAndDraw({ noEntrance: true });
        }
      } else if (msg.type === "subtitle_view") {
        var next = msg.view || null;
        var prevToken = view && view.token;
        var nextToken = next && next.token;
        view = next;
        serverPage = next && typeof next.page === "number" ? next.page : 0;
        if (isViewVisible()) {
          if (!prevToken || nextToken !== prevToken || pagesToken !== nextToken) {
            // New slide/verse (or never measured while hidden): paginate
            // fresh and animate in.
            relayoutAndDraw();
          } else {
            // Same text: page changed or visibility returned after blank/hide.
            drawCurrent();
          }
        } else {
          exitCaption();
        }
      } else if (msg.type === "subtitle_page") {
        if (typeof msg.page === "number") serverPage = msg.page;
        if (view && isViewVisible()) {
          drawCurrent();
        }
      } else if (msg.type === "subtitle_style_change") {
        applyStyleMessage(msg);
      } else if (msg.type === "subtitle_hidden") {
        if (msg.hidden) {
          if (view) view.visible = false;
          exitCaption();
        }
      }
    };

    ws.onclose = function () {
      connected = false;
      ws = null;
      scheduleReconnect();
    };

    ws.onerror = function () {
      if (ws) {
        try { ws.close(); } catch (e) {}
      }
    };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    var delay = reconnectDelay;
    reconnectDelay = Math.min(5000, Math.round(reconnectDelay * 1.6));
    reconnectTimer = window.setTimeout(function () {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  var resizeTimer = null;
  window.addEventListener("resize", function () {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () {
      resizeTimer = null;
      applySettings();
      if (isViewVisible()) {
        relayoutAndDraw({ noEntrance: true });
      }
    }, 120);
  });

  // Expose a small read-only-ish debug hook for verification tooling; it
  // does not change runtime behaviour.
  window.__subtitleOverlay = {
    get pages() { return pages.slice(); },
    get settings() { return clone(settings); },
    get view() { return view ? clone(view) : null; },
    get connected() { return connected; },
    get activeToken() { return activeToken; }
  };

  applySettings();
  connect();
})();
