/* ============================================================
   Proclaim — Unified display renderer (/display/<ROOM>)
   ------------------------------------------------------------
   One WebSocket feed drives both layers:

   FULL      the original full-screen presentation (unchanged).
   CAPTIONS  a transparent lower-third for OBS/vMix. Proclaim never
             captures or plays video; the compositor supplies it.

   ?mode=full and ?mode=captions pin one browser to a layer and ignore
   the phone's Full/Captions switch. Without ?mode= the page follows
   the room's live mode, switching without reload and preserving the
   slide/caption position.

   Captions are paginated inside a fixed 1920x1080 reference stage in
   design pixels, then scaled to fit the viewport. Only the server-
   elected caption leader measures and reports page breaks; every
   other screen displays the server's authoritative pages. Layout
   changes keep the old pages visible until the new report arrives.
   ============================================================ */
(function () {
  "use strict";

  var ROOM_CODE = window.ROOM_CODE;
  var PIN = (window.DISPLAY_MODE_PIN || "").toLowerCase();
  if (PIN !== "full" && PIN !== "captions") PIN = "";
  var INITIAL_MODE = (window.DISPLAY_INITIAL_MODE || "").toLowerCase();
  if (INITIAL_MODE !== "full" && INITIAL_MODE !== "captions") INITIAL_MODE = "";

  // Stable per-tab client id so reconnect keeps the same leader identity.
  var clientId = (function () {
    try {
      var k = "proclaim.display.client." + ROOM_CODE;
      var v = sessionStorage.getItem(k);
      if (!v) {
        v = "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
        sessionStorage.setItem(k, v);
      }
      return v;
    } catch (e) {
      return "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  })();

  var ws = null;
  var state = null;              // full room state snapshot
  var pres = null;               // revisioned presentation snapshot
  var lastRevision = -1;
  var reconnectDelay = 500;
  var reconnectTimer = null;
  var connected = false;
  var countdownTimer = null;

  // Stale-build detection: the connect snapshot's "build" key vs. the stamp
  // this page was served with. On mismatch show a small corner hint ONLY —
  // the wall is never reloaded automatically, because a reload mid-service
  // would blank the projected image. The operator reloads at a safe moment.
  var MY_BUILD = (document.querySelector('meta[name="proclaim-build"]') || {}).content || "";

  function checkBuild(msg) {
    if (!msg.build || !MY_BUILD || msg.build === MY_BUILD) return;
    var hint = document.getElementById("updateHint");
    if (hint) hint.hidden = false;
  }

  var root = document.documentElement;
  var stage = document.getElementById("stage");
  var content = document.getElementById("content");

  // --- Captions DOM / state ---
  var captionStage = document.getElementById("captionStage");
  var captionWrap = document.getElementById("captionWrap");
  var captionBox = document.getElementById("captionBox");
  var captionMeta = document.getElementById("captionMeta");
  var captionText = document.getElementById("captionText");
  var probe = document.getElementById("subtitleProbe");
  var captionSettingsEls = { wrap: captionWrap, box: captionBox };

  var FONTS = {
    default: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    sans: '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    serif: 'Georgia, Cambria, "Times New Roman", serif',
    "noto-sans": '"Noto Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    "noto-serif": '"Noto Serif", Georgia, Cambria, "Times New Roman", serif',
    montserrat: '"Montserrat", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    merriweather: '"Merriweather", Georgia, "Times New Roman", serif'
  };
  var SIZE_SCALE = { sm: "0.82", md: "1", lg: "1.18" };
  var LINE_SCALE = { tight: "1.3", normal: "1.5", loose: "1.8" };

  var DEFAULT_CAPTION_SETTINGS = {
    font: "noto-sans",
    size: 64,
    bold: true,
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
  var captionSettings = clone(DEFAULT_CAPTION_SETTINGS);
  var activeToken = null;        // token currently drawn (null while hidden)
  var exitTimer = null;
  var lastMode = null;

  // Fixed reference stage dimensions: pagination math never sees the viewport.
  var REF_W = 1920;
  var REF_H = 1080;

  var measureSeq = 0;
  var measureKey = null;

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  function normalizeCaption(raw) {
    var out = clone(DEFAULT_CAPTION_SETTINGS);
    if (!raw || typeof raw !== "object") return out;
    ["font", "align", "vAlign"].forEach(function (k) {
      if (typeof raw[k] === "string") out[k] = raw[k];
    });
    ["size", "widthPct", "marginX", "marginBottom", "maxLines"].forEach(function (k) {
      if (typeof raw[k] === "number" && isFinite(raw[k])) out[k] = raw[k];
    });
    if (typeof raw.textColor === "string") out.textColor = raw.textColor;
    ["bold", "showReference", "showTitle"].forEach(function (k) {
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

  function captionShadow(st) {
    var parts = [];
    if (st.outline && st.outline.enabled && st.outline.width > 0) {
      var w = Math.max(0.5, st.outline.width);
      var color = st.outline.color || "#000000";
      for (var i = 0; i < 8; i++) {
        var a = (Math.PI * 2 * i) / 8;
        parts.push((Math.cos(a) * w).toFixed(2) + "px " +
          (Math.sin(a) * w).toFixed(2) + "px 0 " + color);
      }
    }
    if (st.shadow && st.shadow.enabled) {
      parts.push("0 4px 12px rgba(0, 0, 0, 0.75)");
    }
    return parts.length ? parts.join(", ") : "none";
  }

  function captionWrapWidth(st) {
    var maxW = Math.max(0, REF_W - 2 * st.marginX);
    var wantW = REF_W * (st.widthPct / 100);
    return Math.max(1, Math.min(wantW, maxW));
  }

  function applyCaptionScale() {
    var w = window.innerWidth || REF_W;
    var h = window.innerHeight || REF_H;
    var s = Math.min(w / REF_W, h / REF_H);
    if (!(s > 0)) s = 1;
    root.style.setProperty("--s-scale", String(s));
  }

  // Geometry is always in 1920x1080 design pixels; only --s-scale adapts to
  // the actual browser source. No viewport size leaks into layout/pagination.
  function applyCaptionSettings() {
    var st = captionSettings;
    root.style.setProperty("--s-font", FONTS[st.font] || FONTS.default);
    root.style.setProperty("--s-size", st.size + "px");
    root.style.setProperty("--s-weight", st.bold ? "700" : "400");
    root.style.setProperty("--s-align", st.align);
    root.style.setProperty("--s-margin-bottom", st.marginBottom + "px");
    root.style.setProperty("--s-color", st.textColor);
    root.style.setProperty("--s-bg",
      (st.background.mode === "none") ? "transparent" :
        hexToRgba(st.background.color, st.background.opacity));
    root.style.setProperty("--s-speed", Math.round(st.animation.speedMs) + "ms");
    root.style.setProperty("--s-text-shadow", captionShadow(st));
    applyCaptionScale();

    if (!captionStage) return;
    captionStage.setAttribute("data-valign", st.vAlign);
    captionStage.setAttribute("data-anim", st.animation.type);
    captionStage.setAttribute("data-bg", st.background.mode);
    if (captionWrap) captionWrap.style.width = Math.round(captionWrapWidth(st)) + "px";
  }

  // --- WebSocket ---
  function wsUrl() {
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var base = proto + "//" + location.host;
    if (window.DISPLAY_ALIAS) {
      return base + "/ws/subtitle/" + encodeURIComponent(ROOM_CODE) +
        "/?client=" + encodeURIComponent(clientId);
    }
    var url = base + "/ws/room/" + encodeURIComponent(ROOM_CODE) +
      "/?client=" + encodeURIComponent(clientId);
    if (PIN) url += "&mode=" + encodeURIComponent(PIN);
    return url;
  }

  function connect() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    try {
      ws = new WebSocket(wsUrl());
    } catch (e) {
      scheduleReconnect();
      return;
    }

    ws.onopen = function () {
      connected = true;
      reconnectDelay = 500;
      // request current state on (re)connect
      send({ type: "get_state" });
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      try {
        handleMessage(msg);
      } catch (e) {
        // ignore malformed payloads
      }
    };

    ws.onclose = function () {
      connected = false;
      ws = null;
      scheduleReconnect(); // auto-reconnect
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

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  // --- Revisioned presentation snapshot ---
  function applyPresentation(p) {
    if (!p || typeof p !== "object") return false;
    var rev = typeof p.revision === "number" ? p.revision : 0;
    if (rev < lastRevision) return false; // ignore older revisions
    lastRevision = rev;
    pres = p;
    if (state) {
      state.presentation = p;
      state.revision = rev;
      state.displayMode = p.mode;
      state.subtitleHidden = !!p.hidden;
      state.blank = !!p.blank;
      state.subtitlePages = p.pages || [];
      state.subtitlePagesToken = p.pagesToken || null;
      state.subtitlePage = p.page || 0;
      state.subtitlePageCount = p.pageCount || 1;
      state.subtitleConnected = !!p.captionsConnected;
      state.captionsOnScreen = !!p.captionsOnScreen;
      if (p.slide) {
        state.slideIndex = p.slide.slideIndex;
        state.slideCount = p.slide.slideCount;
      }
    }
    return true;
  }

  function effectiveMode() {
    if (PIN) return PIN;
    return (pres && pres.mode) || (state && state.displayMode) ||
      INITIAL_MODE || "full";
  }

  function applyMode(force) {
    var mode = effectiveMode();
    var cap = mode === "captions";
    var changed = mode !== lastMode;
    if (!changed && !force) return false;
    lastMode = mode;
    root.classList.toggle("captions-mode", cap);
    root.classList.toggle("full-mode", !cap);
    document.body.classList.toggle("captions-mode", cap);
    document.body.classList.toggle("full-mode", !cap);
    if (cap) {
      measureKey = null;
      applyCaptionSettings();
      renderCaptions();
      maybeMeasure(true);
    } else {
      measureSeq++;
      // Full DOM/style may have been rendered while hidden in captions mode;
      // re-apply background inline styles so the wall is opaque again.
      if (state) {
        applyStyles(state.styles);
        renderFull();
      }
    }
    return true;
  }

  function handleMessage(msg) {
    var gotPresentation = false;

    if (msg.type === "state") {
      var incoming = msg.presentation || (msg.state && msg.state.presentation);
      if (incoming && typeof incoming.revision === "number" &&
          incoming.revision < lastRevision) {
        return; // stale snapshot must never rewind screens
      }
      checkBuild(msg);
      state = msg.state || {};
      if (incoming) {
        applyPresentation(incoming);
        gotPresentation = true;
      }
      if (state.subtitle) captionSettings = normalizeCaption(state.subtitle);
      applyCaptionSettings();
      applyMode(true);
      renderCaptions();
      renderFull();
      maybeMeasure(true);
      return;
    }

    // All live updates carry the shared revisioned presentation snapshot.
    if (msg.presentation) {
      if (!applyPresentation(msg.presentation)) return;
      gotPresentation = true;
    }

    if (msg.type === "slide_change") {
      if (!state) { send({ type: "get_state" }); return; }
      if (state.contentType !== msg.contentType || state.itemId !== msg.itemId) {
        send({ type: "get_state" });
        return;
      }
      state.slideIndex = msg.slideIndex;
      state.slideCount = msg.slideCount;
      if (!gotPresentation) {
        state.subtitlePage = 0;
        state.subtitlePageCount = 1;
        state.subtitleHidden = false;
      }
      renderFull();
      renderCaptions();
      maybeMeasure(false);
    } else if (msg.type === "blank") {
      if (!state) return;
      state.blank = msg.blank;
      if (!gotPresentation) {
        state.blank = msg.blank;
      }
      renderFull();
      renderCaptions();
    } else if (msg.type === "style_change") {
      if (!state) return;
      state.styles = msg.styles;
      applyStyles(state.styles);
    } else if (msg.type === "subtitle_style_change") {
      if (!state) return;
      state.subtitle = msg.subtitle;
      captionSettings = normalizeCaption(msg.subtitle);
      applyCaptionSettings();
      renderCaptions();
      maybeMeasure(false);
    } else if (msg.type === "subtitle_page") {
      if (!state) return;
      if (!gotPresentation) {
        state.subtitlePage = msg.page || 0;
        state.subtitlePageCount = msg.pageCount || 1;
        state.subtitlePages = msg.pages || state.subtitlePages || [];
      }
      renderCaptions();
    } else if (msg.type === "subtitle_hidden") {
      if (!state) return;
      state.subtitleHidden = !!msg.hidden;
      renderCaptions();
    } else if (msg.type === "display_mode_change" || msg.type === "presentation") {
      if (!state) return;
      if (gotPresentation) {
        if (state.subtitle) captionSettings = normalizeCaption(state.subtitle);
        applyCaptionSettings();
        applyMode(false);
        renderCaptions();
        maybeMeasure(false);
      }
    } else if (msg.type === "error") {
      // Displays don't issue commands; ignore errors silently.
    }
  }

  // --- FULL renderer (original behaviour, preserved) ---
  function renderFull() {
    stopCountdown();

    if (!state) return;
    applyStyles(state.styles);

    if (state.blank) {
      stage.classList.add("blank");
      return;
    }
    stage.classList.remove("blank");

    var ct = state.contentType;
    var c = state.content || {};
    var idx = state.slideIndex || 0;

    content.classList.toggle("d-image-stage", ct === "image");

    if (!ct) {
      content.innerHTML = '<div class="d-slide__note">Awaiting presentation…</div>';
      return;
    }

    if (ct === "scripture") {
      renderScripture(c, idx);
    } else if (ct === "song") {
      renderSong(c, idx);
    } else if (ct === "announcement") {
      renderAnnouncement(c);
    } else if (ct === "image") {
      renderImage(c);
    } else if (ct === "countdown") {
      renderCountdown(state.countdown);
    }
    fitStage();
  }

  // Shrink scale (--d-fit) in steps so long scripture/song/announcement text
  // fits the stage, down to 60% of the operator's global --d-mult size.
  function fitStage() {
    root.style.setProperty("--d-fit", "1");
    if (!state || state.blank) return;
    var ct = state.contentType;
    if (ct !== "scripture" && ct !== "song" && ct !== "announcement") return;
    var el = document.getElementById("content");
    if (!el) return;
    var MIN = 0.6;
    var cur = 1;
    while (cur > MIN) {
      if (el.scrollHeight <= el.clientHeight + 2 && el.scrollWidth <= el.clientWidth + 2) break;
      cur = Math.max(MIN, cur - 0.05);
      root.style.setProperty("--d-fit", String(cur));
    }
  }

  function renderScripture(c, idx) {
    var slides = c.slides || [];
    var slide = slides[idx] || slides[0];
    if (!slide) { content.innerHTML = ""; return; }
    content.innerHTML =
      '<div class="d-slide d-slide--scripture">' +
        '<div class="d-slide__ref">' + esc(slide.reference) + "</div>" +
        '<div class="d-slide__verse">\u201C' + esc(slide.text) + "\u201D</div>" +
      "</div>";
  }

  function renderSong(c, idx) {
    var slides = c.slides || [];
    var slide = slides[idx] || slides[0];
    if (!slide) { content.innerHTML = ""; return; }
    var labelHtml = slide.label
      ? '<div class="d-slide__label">' + esc(slide.label) + "</div>"
      : "";
    content.innerHTML =
      '<div class="d-slide d-slide--song">' +
        labelHtml +
        '<div class="d-slide__lyric">' + esc(slide.text) + "</div>" +
      "</div>";
  }

  function renderAnnouncement(c) {
    var title = (c.title || "").trim();
    var body = c.body ? '<div class="d-slide__body">' + esc(c.body).replace(/\n/g, "<br>") + "</div>" : "";
    // Title and body are centred horizontally and vertically as one slide.
    content.innerHTML =
      '<div class="d-slide d-slide--announcement">' +
        (title ? '<div class="d-slide__title">' + esc(title) + "</div>" : "") +
        body +
      "</div>";
  }

  function renderImage(c) {
    var fit = c.fit || "blur";
    var url = c.url || "";
    var back = c.backdrop || "";
    var html = '<div class="d-image d-image--' + esc(fit) + '">';
    if (fit === "blur" && back) {
      html += '<div class="d-image__backdrop"><img src="' + esc(back) + '" alt=""></div>';
    }
    html += '<img class="d-image__front" src="' + esc(url) + '" alt=""></div>';
    content.innerHTML = html;
  }

  function renderCountdown(cd) {
    if (!cd || !cd.endTime) {
      content.innerHTML = '<div class="d-slide__note">Countdown</div>';
      return;
    }
    var title = cd.title || "";
    content.innerHTML =
      '<div class="d-slide d-slide--countdown">' +
        (title ? '<div class="d-slide__timer-label">' + esc(title) + "</div>" : "") +
        '<div class="d-slide__timer" id="cdTime">0:00</div>' +
      "</div>";
    startCountdown(cd.endTime);
  }

  function startCountdown(endTime) {
    var el = document.getElementById("cdTime");
    if (!el) return;

    function tick() {
      var remaining = Math.max(0, endTime - Date.now());
      var secs = Math.floor(remaining / 1000);
      var m = Math.floor(secs / 60);
      var s = secs % 60;
      el.textContent = m + ":" + (s < 10 ? "0" : "") + s;
      if (remaining <= 0) {
        el.classList.add("done");
        el.textContent = "0:00";
        stopCountdown();
        return;
      }
      countdownTimer = setTimeout(tick, 250);
    }
    tick();
  }

  function stopCountdown() {
    if (countdownTimer) {
      clearTimeout(countdownTimer);
      countdownTimer = null;
    }
  }

  // Resolves a room style size value (named preset or number) to a CSS factor.
  function sizeFactor(size) {
    if (typeof size === "number") return String(size);
    return SIZE_SCALE[size] || "1";
  }

  // Sets a CSS var, or removes it when empty so the stylesheet fallback applies.
  function setCssVar(target, name, value) {
    if (value === "" || value == null) target.style.removeProperty(name);
    else target.style.setProperty(name, value);
  }

  // Background kinds. "color" and "image" are the original two; "transparent"
  // and "chroma" are the compositing modes.
  var DEFAULT_BG_COLOR = "#05070A";
  var CHROMA_DEFAULT_COLOR = "#00FF00";

  // Chooses the text-shadow the operator asked for. Auto means: always on for
  // image backgrounds; on solid backgrounds only when it actually helps
  // (dark text gets a light shadow, light text a dark one). Transparent and
  // chroma backgrounds always get the dark shadow for light text, because
  // nothing about the frame behind the text is known — this is what keeps an
  // overlay readable over arbitrary video.
  function textShadowFor(styles, bgMode) {
    var mode = styles.shadow || "auto";
    if (mode === "off") return "none";
    var hex = /^#[0-9a-f]{6}$/.test(styles.textColor) ? styles.textColor : "#F5F7FA";
    var light = (parseInt(hex.slice(1, 3), 16) * 0.299 +
      parseInt(hex.slice(3, 5), 16) * 0.587 +
      parseInt(hex.slice(5, 7), 16) * 0.114) > 150;
    if (mode === "strong") {
      return light
        ? "0 2px 6px rgba(0,0,0,0.7), 0 6px 30px rgba(0,0,0,0.55)"
        : "0 2px 6px rgba(255,255,255,0.6), 0 6px 30px rgba(255,255,255,0.4)";
    }
    if (!light && bgMode === "color") return "0 1px 3px rgba(255,255,255,0.55), 0 0 18px rgba(255,255,255,0.25)";
    return "0 1px 4px rgba(0,0,0,0.65), 0 0 24px rgba(0,0,0,0.35)";
  }

  // Reads the background the display should paint, honouring a per-display
  // override (/display/ROOM?bg=transparent) so a dedicated vMix overlay browser
  // can be transparent without changing the room the congregation is watching.
  function effectiveBackground(styles) {
    var bg = (styles || {}).background || {};
    var override = (window.DISPLAY_BG || "").toLowerCase();
    if (override && override !== "room") {
      return override === "transparent"
        ? { type: "transparent" }
        : { type: "chroma", value: CHROMA_DEFAULT_COLOR };
    }
    return bg;
  }

  // Applies the background to every painted surface. Each of html, body, #display
  // , the blanked stage and an image's letterbox reads one of the three
  // --d-*-bg variables set here, so one branch covers the whole frame and
  // nothing opaque can survive.
  function applyBackground(bg) {
    var disp = document.getElementById("display");
    var type = bg && bg.type;

    root.classList.toggle("d-transparent", type === "transparent");

    if (type === "image" && bg.value) {
      var src = bg.value;
      if (bg.blur === "soft" || bg.blur === "strong") src = imageVariantUrl(src, bg.blur);
      disp.style.backgroundImage = "url('" + src + "')";
      disp.style.backgroundSize = "cover";
      disp.style.backgroundPosition = "center";
      stage.classList.add("has-bg");
      // The page background stays the near-black base colour: it is only ever seen
      // behind the cover-fitted image, and --d-page-bg must remain a *colour* (it
      // is used as `background:` on html and body, where a URL would be invalid).
      root.style.setProperty("--d-page-bg", "#05070A");
      root.style.setProperty("--d-blank-bg", "#000");
      root.style.setProperty("--d-figure-bg", "#000");
      // Clear any inline tint left by a previous colour/chroma mode.
      disp.style.backgroundColor = "";
      return;
    }

    disp.style.backgroundImage = "";
    stage.classList.remove("has-bg");

    if (type === "transparent") {
      // Genuine alpha: html, body and #display all resolve to transparent, and
      // the blanked stage and image letterbox follow so nothing flashes an
      // opaque rectangle over the program underneath.
      root.style.setProperty("--d-page-bg", "transparent");
      root.style.setProperty("--d-blank-bg", "transparent");
      root.style.setProperty("--d-figure-bg", "transparent");
      disp.style.backgroundColor = "";
      return;
    }

    var color;
    if (type === "chroma") {
      color = /^#[0-9a-f]{6}$/i.test(bg.value || "") ? bg.value : CHROMA_DEFAULT_COLOR;
      root.style.setProperty("--d-blank-bg", color);
      root.style.setProperty("--d-figure-bg", color);
    } else {
      color = (type === "color" && bg.value) ? bg.value : DEFAULT_BG_COLOR;
      root.style.setProperty("--d-blank-bg", "#000");
      root.style.setProperty("--d-figure-bg", "#000");
    }
    root.style.setProperty("--d-page-bg", color);
    disp.style.backgroundColor = color;
  }

  // Applies operator styles (font / text size / colour / weight / spacing /
  // alignment / shadow / background) from room state.
  function applyStyles(styles) {
    styles = styles || {};
    root.style.setProperty("--d-font", FONTS[styles.font] || FONTS.default);
    root.style.setProperty("--d-mult", sizeFactor(styles.size));
    setCssVar(root, "--d-color", styles.textColor);
    setCssVar(root, "--d-ref-color", styles.referenceColor);
    setCssVar(root, "--d-weight", styles.bold ? "700" : "");
    setCssVar(root, "--d-line", LINE_SCALE[styles.lineSpacing]);

    // Alignment is a design-system token now (--pres-text-align) rather than a
    // value pasted onto one container, so every slide type follows it.
    setCssVar(root, "--pres-text-align", styles.align === "left" ? "left" : "");

    var bg = effectiveBackground(styles);
    applyBackground(bg);
    root.style.setProperty("--d-shadow", textShadowFor(styles, bg && bg.type));
    warmFonts(styles.font);
  }

  // Preloads the face currently selected so text is rendered in it immediately
  // (and so the operator's preview updates without a flash of fallback text).
  function warmFonts(fontKey) {
    if (!document || !document.fonts || typeof document.fonts.load !== "function") return;
    var fam = FONTS[fontKey];
    if (!fam) return;
    var name = (fam.match(/^"([^"]+)"/) || [])[1];
    if (!name) return;
    try {
      document.fonts.load('400 20px "' + name + '"');
      document.fonts.load('700 20px "' + name + '"');
    } catch (e) {}
  }

  // Variant convention: /media/images/<uuid>.jpg -> /media/images/<uuid>.soft.jpg
  function imageVariantUrl(url, kind) {
    if (!url || !kind) return url || "";
    var i = url.lastIndexOf(".");
    if (i <= 0) return url;
    return url.slice(0, i) + "." + kind + url.slice(i);
  }

  function esc(s) {
    if (s == null) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- CAPTIONS renderer / pagination leader ---
  function captionsVisible() {
    if (!pres) return false;
    if (state && (state.blank || state.subtitleHidden)) return false;
    if (pres.hidden || pres.blank) return false;
    return !!(pres.slide && pres.slide.token &&
      typeof pres.text === "string" && pres.text.trim().length > 0);
  }

  function captionMetaText() {
    if (!captionsVisible()) return "";
    var meta = pres.meta || {};
    if (pres.slide.source === "scripture" && captionSettings.showReference) {
      return meta.reference || "";
    }
    if ((pres.slide.source === "song" || pres.slide.source === "announcement") &&
        captionSettings.showTitle) {
      return meta.title || "";
    }
    return "";
  }

  function updateCaptionMeta() {
    var text = captionMetaText();
    if (text) {
      captionMeta.textContent = text;
      captionMeta.hidden = false;
    } else {
      captionMeta.textContent = "";
      captionMeta.hidden = true;
    }
  }

  function shownPages() {
    if (!pres) return [];
    var token = (pres.slide && pres.slide.token) || null;
    var pages = pres.pages || [];
    if (!pages.length) return [];
    // On a layout change the server keeps the old pages (same token, old
    // layoutRev) until the leader reports the new ones, so they stay visible.
    if (pres.pagesToken && token && pres.pagesToken !== token) return [];
    return pages;
  }

  function captionPageIndex(pages) {
    var n = Math.max(1, pages.length);
    var p = Math.max(0, Math.min((pres && pres.page) || 0, n - 1));
    return p;
  }

  function enterCaption() {
    if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
    // Commit the hidden pose without a transition, then re-enable the
    // transition and switch to the visible pose. The forced reflow is what
    // makes the entrance animate, and unlike requestAnimationFrame it still
    // runs in a throttled/background browser source.
    captionBox.classList.add("s-no-anim");
    captionBox.classList.remove("is-visible");
    void captionBox.offsetWidth;
    captionBox.classList.remove("s-no-anim");
    captionBox.classList.add("is-visible");
  }

  function exitCaption() {
    activeToken = null;
    captionBox.classList.remove("is-visible");
    if (exitTimer) clearTimeout(exitTimer);
    var ms = captionSettings.animation.type === "none" ? 0 : captionSettings.animation.speedMs;
    exitTimer = window.setTimeout(function () {
      exitTimer = null;
      // Keep the last text in the DOM (invisible) so a reconnect or Show
      // does not flash an empty box before the next frame paints.
    }, ms + 30);
  }

  function renderCaptions(opts) {
    opts = opts || {};
    if (effectiveMode() !== "captions") return;
    if (!captionsVisible()) {
      exitCaption();
      return;
    }
    updateCaptionMeta();
    var pages = shownPages();
    var token = (pres.slide && pres.slide.token) || null;
    var tokenChanged = token !== activeToken;
    var wasVisible = captionBox.classList.contains("is-visible");

    if (pages.length) {
      captionText.textContent = pages[captionPageIndex(pages)] || "";
    } else if (tokenChanged) {
      // A brand-new slide/verse/announcement before the leader's first report:
      // never leave the previous slide's words on screen under the new meta.
      captionText.textContent = pres.text || "";
    } else if (!wasVisible) {
      captionText.textContent = "";
    }

    if (tokenChanged || !wasVisible) {
      activeToken = token;
      if (opts.noEntrance && wasVisible) {
        if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
        captionBox.classList.add("is-visible");
      } else {
        enterCaption();
      }
    } else {
      // Same caption, different page or a live style change: update in place,
      // never replay the entrance animation.
      if (exitTimer) { clearTimeout(exitTimer); exitTimer = null; }
      captionBox.classList.add("is-visible");
    }
  }

  function fontsReady(sample) {
    if (!document.fonts) return Promise.resolve();
    var fam = FONTS[captionSettings.font] || FONTS.default;
    var m = fam.match(/"([^"]+)"/);
    var px = Math.max(1, Math.round(captionSettings.size));
    var loads = [];
    if (m && typeof document.fonts.load === "function") {
      // Pass the actual caption text so every unicode-range subset it needs
      // (Yoruba under-dots live in latin-ext/vietnamese) is loaded before we
      // measure glyph widths.
      loads.push(document.fonts.load('700 ' + px + 'px "' + m[1] + '"', sample));
      loads.push(document.fonts.load('400 ' + px + 'px "' + m[1] + '"', sample));
    }
    return Promise.all(loads.map(function (p) {
      return Promise.resolve(p).catch(function () {});
    })).then(function () {
      return document.fonts.ready ? document.fonts.ready.catch(function () {}) : null;
    });
  }

  function computeCaptionPages(text) {
    var pager = window.SubtitlePaginate;
    if (!pager || !probe) return [text];
    var st = captionSettings;
    var wrapW = captionWrapWidth(st);
    var padH = (st.background.mode === "none") ? 0 : 24;
    var avail = Math.max(20, wrapW - 2 * padH);
    var fitsLine = function (line) {
      probe.textContent = line;
      return probe.getBoundingClientRect().width <= avail + 0.5;
    };
    var maxLines = typeof pager.fitMaxLines === "function"
      ? pager.fitMaxLines(st, !!captionMetaText(), REF_H)
      : st.maxLines;
    var pages = pager.paginate(text, {
      maxLines: maxLines,
      fitsLine: fitsLine
    });
    if (!pages.length) pages = [""];
    return pages;
  }

  function isCaptionLeader() {
    return !!(pres && pres.slide && pres.slide.token &&
      pres.captionLeaderId === clientId);
  }

  // Only the leader decides page breaks. The leader measures in the fixed
  // 1920x1080 reference geometry (fonts loaded first) and reports the actual
  // rendered lines; previews and other displays never send this report.
  function maybeMeasure(force) {
    if (effectiveMode() !== "captions") return;
    if (!pres || !pres.slide || !pres.slide.token) return;
    if (typeof pres.text !== "string" || !pres.text.trim()) return;
    if (!isCaptionLeader()) {
      measureKey = null;
      return;
    }
    var token = pres.slide.token;
    var layoutRev = typeof pres.layoutRev === "number" ? pres.layoutRev : 0;
    var key = token + "|" + layoutRev + "|" + pres.captionLeaderId;
    if (!force && key === measureKey) return;
    measureKey = key;

    var seq = ++measureSeq;
    var sample = pres.text;
    fontsReady(sample).then(function () {
      if (seq !== measureSeq) return;
      if (effectiveMode() !== "captions") return;
      if (!pres || !pres.slide || pres.slide.token !== token) return;
      if (pres.captionLeaderId !== clientId) return;
      if ((typeof pres.layoutRev === "number" ? pres.layoutRev : 0) !== layoutRev) return;
      var pages = computeCaptionPages(sample);
      send({
        type: "subtitle_pages",
        token: token,
        layoutRev: layoutRev,
        pages: pages,
        count: pages.length
      });
    });
  }

  // Resize only rescales the fixed 1920x1080 stage; page breaks never change.
  var resizeTimer = null;
  window.addEventListener("resize", function () {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(function () {
      resizeTimer = null;
      applyCaptionScale();
      if (!state) return;
      if (effectiveMode() === "captions") {
        renderCaptions();
      } else {
        renderFull();
      }
    }, 60);
  });

  // Expose a small debug/verification hook (read-only).
  window.__display = {
    get state() { return state ? clone(state) : null; },
    get presentation() { return pres ? clone(pres) : null; },
    get captionPages() { return pres && pres.pages ? pres.pages.slice() : []; },
    get captionSettings() { return clone(captionSettings); },
    get mode() { return effectiveMode(); },
    get connected() { return connected; },
    get clientId() { return clientId; },
    get leader() { return isCaptionLeader(); }
  };

  applyCaptionSettings();
  applyMode(true);
  connect();
})();
