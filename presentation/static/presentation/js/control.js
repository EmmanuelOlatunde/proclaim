/* ============================================================
   ChurchCast — Control interface
   Mobile-first broadcast controller. WebSocket commands.

   Network protocol (low bandwidth):
   - Full "state" messages only when the presented content changes
   - Minimal "slide_change" / "blank" messages for navigation
   - Content is cached locally; slides never refetch the library
   ============================================================ */
(function () {
  "use strict";

  var ROOM_CODE = window.ROOM_CODE;
  var ws = null;
  var state = null;
  var lastRevision = -1;
  var activeTab = "queue";
  var queue = [];
  var previewCountdownTimer = null;
  var scIndex = null;
  var scIndexTranslation = null;
  var sc = { mode: "instant", testament: "OT", book: null, chapter: null, verse: null, input: "" };
  // Scripture translations: [{id, full_name, license, book_count, verse_count}].
  var translations = [];
  var activeTranslation = "king_james_version";
  var TRANSLATION_KEY = "churchcast.scripture.translation";

  // --- DOM refs ---
  var el = function (id) { return document.getElementById(id); };
  var panel = el("panel");
  var statusDot = el("statusDot");
  var statusText = el("statusText");
  var liveTitle = el("liveTitle");
  var previewCanvas = el("previewCanvas");
  var previewLabel = el("previewLabel");
  var previewRef = el("previewRef");
  var previewTrans = el("previewTrans");
  var previewText = el("previewText");
  var previewImg = el("previewImg");
  var countdownLabel = el("countdownLabel");
  var countdownDisplay = el("countdownDisplay");
  var slideNum = el("slideNum");
  var sectionLabel = el("sectionLabel");
  var slideStrip = el("slideStrip");
  var prevBtn = el("prevBtn");
  var nextBtn = el("nextBtn");
  var blankBtn = el("blankBtn");
  var qPrevBtn = el("qPrev");
  var qNextBtn = el("qNext");
  var qPrevTitle = el("qPrevTitle");
  var qNextTitle = el("qNextTitle");
  var qPos = el("qPos");
  var cdBtn = el("cdBtn");

  // Replace the panel's content without yanking the operator's scroll
  // position. Live re-renders (queue edits, WS refreshes, search hits) land
  // exactly where the thumb left off; tab switches reset explicitly instead.
  function paintPanel(html) {
    var st = panel.scrollTop;
    panel.innerHTML = html;
    panel.scrollTop = st;
  }

  // --- Stale-build detection ---
  // The connect snapshot carries the server's build stamp (newest mtime of
  // the runtime JS/CSS). A mismatch means this tab is running last week's
  // code; prompt and let the operator pick the moment — never auto-reload:
  // a reload mid-service is worse than stale code.
  var MY_BUILD = (document.querySelector('meta[name="proclaim-build"]') || {}).content || "";
  var updatePrompted = false;

  function checkBuild(msg) {
    if (updatePrompted || !msg.build || !MY_BUILD || msg.build === MY_BUILD) return;
    updatePrompted = true;
    el("updateBanner").hidden = false;
  }

  // --- WebSocket ---
  // The controller uses the /ws/control/ route. It reaches the same room group
  // and speaks the identical protocol as the display; the only difference is
  // that the server records it as a controller, which is what lets the
  // laptop's Connect panel report "phone connected".
  function wsUrl() {
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    return proto + "//" + location.host + "/ws/control/" + ROOM_CODE + "/";
  }

  // --- Revisioned presentation snapshot ---
  // Every room broadcast carries the same server snapshot. Older revisions
  // are ignored so a slow message can never rewind the phone's position.
  function applyPresentation(p) {
    if (!state || !p || typeof p !== "object") return false;
    var rev = typeof p.revision === "number" ? p.revision : 0;
    if (rev < lastRevision) return false;
    lastRevision = rev;
    state.presentation = p;
    state.revision = rev;
    state.displayMode = p.mode || state.displayMode || "full";
    state.blank = !!p.blank;
    state.subtitleHidden = !!p.hidden;
    state.subtitleConnected = !!p.captionsConnected;
    state.captionsOnScreen = !!p.captionsOnScreen;
    state.subtitlePages = p.pages || [];
    state.subtitlePagesToken = p.pagesToken || null;
    state.subtitlePage = p.page || 0;
    state.subtitlePageCount = p.pageCount || 1;
    if (p.slide) {
      state.slideIndex = p.slide.slideIndex;
      state.slideCount = p.slide.slideCount;
    }
    return true;
  }

  function renderDisplayMode() {
    var mode = (state && state.displayMode) || "full";
    document.querySelectorAll("[data-display-mode]").forEach(function (b) {
      var on = b.getAttribute("data-display-mode") === mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  function connect() {
    ws = new WebSocket(wsUrl());
    ws.onopen = function () {
      setLive(true);
      send({ type: "get_state" });
    };
    ws.onmessage = function (ev) {
      try {
        var msg = JSON.parse(ev.data);
        if (msg.type === "state") {
          var incoming = msg.presentation ||
            (msg.state && msg.state.presentation) || null;
          if (incoming && typeof incoming.revision === "number" &&
              incoming.revision < lastRevision) {
            return; // never rewind to a stale snapshot
          }
          state = msg.state || {};
          if (incoming) applyPresentation(incoming);
          checkBuild(msg);
          renderAll();
          if (activeTab === "subtitles") {
            // Do not clobber an in-flight slider/colour edit (or cancel its
            // debounced send) when an unrelated snapshot arrives.
            if (subPending) onSubtitleStateChanged();
            else renderSubtitles();
          }
          return;
        }
        if (msg.type === "error") {
          showToast(msg.message || "Something went wrong.");
          return;
        }
        if (!state) { send({ type: "get_state" }); return; }
        if (msg.presentation && !applyPresentation(msg.presentation)) return;

        if (msg.type === "slide_change") {
          if (state.contentType !== msg.contentType || state.itemId !== msg.itemId) {
            send({ type: "get_state" });
            return;
          }
          if (!msg.presentation) {
            state.slideIndex = msg.slideIndex;
            state.slideCount = msg.slideCount;
            state.subtitlePage = 0;
            state.subtitlePageCount = 1;
            state.subtitleHidden = false;
          }
          renderAll();
          onSubtitleStateChanged();
        } else if (msg.type === "blank") {
          if (!msg.presentation) state.blank = msg.blank;
          renderAll();
          onSubtitleStateChanged();
        } else if (msg.type === "style_change") {
          state.styles = msg.styles;
          renderAll();
        } else if (msg.type === "subtitle_page") {
          if (!msg.presentation) {
            state.subtitlePage = msg.page || 0;
            state.subtitlePageCount = msg.pageCount || 1;
            state.subtitlePages = msg.pages || state.subtitlePages || [];
          }
          renderNavState();
          onSubtitleStateChanged();
        } else if (msg.type === "subtitle_hidden") {
          if (!msg.presentation) state.subtitleHidden = !!msg.hidden;
          renderNavState();
          onSubtitleStateChanged();
        } else if (msg.type === "subtitle_style_change") {
          state.subtitle = msg.subtitle;
          if (!msg.presentation) {
            if (typeof msg.page === "number") state.subtitlePage = msg.page;
            if (typeof msg.pageCount === "number") state.subtitlePageCount = msg.pageCount;
          }
          renderDisplayMode();
          if (activeTab === "subtitles") {
            if (!subPending) {
              subDraft = cloneSubtitle(stateSubtitle());
              paintSubtitleControls();
            }
            paintSubtitlePreview();
            paintSubtitleIndicator();
          }
          renderNavState();
        } else if (msg.type === "display_mode_change") {
          if (!msg.presentation) state.displayMode = msg.mode;
          renderDisplayMode();
          renderAll();
          onSubtitleStateChanged();
        } else if (msg.type === "presentation") {
          renderAll();
          onSubtitleStateChanged();
        }
      } catch (e) {}
    };
    ws.onclose = function () {
      setLive(false);
      setTimeout(connect, 1500);
    };
    ws.onerror = function () { ws.close(); };
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  function cmd(action, extra) {
    send({ type: "command", command: Object.assign({ action: action }, extra || {}) });
  }

  function setLive(live) {
    if (live) {
      statusDot.classList.add("live");
      statusText.textContent = "LIVE";
    } else {
      statusDot.classList.remove("live");
      statusText.textContent = "Reconnecting…";
    }
  }

  var toastTimer = null;
  function showToast(message) {
    var t = el("toast");
    t.textContent = message;
    t.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 3500);
  }

  // --- API helpers ---
  function api(path, method, body) {
    var opts = { method: method || "GET", headers: {} };
    if (body) {
      if (body instanceof FormData) {
        opts.body = body;
      } else {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
    }
    return fetch(path, opts).then(function (r) {
      return r.json().catch(function () {
        var e = new Error("HTTP " + r.status + " from " + path);
        e.status = r.status;
        throw e;
      });
    });
  }

  // --- Preview rendering ---
  function renderAll() {
    syncTranslationFromState();
    renderDisplayMode();
    renderPreview();
    renderPeek();
    renderSlideStrip();
    renderNavState();
    syncQueueUI();
  }

  // --- Style helpers (mirror display.js so previews match the display) ---
  var FONTS = {
    default: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    sans: '"Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
    serif: 'Georgia, Cambria, "Times New Roman", serif',
    "noto-sans": '"Noto Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    "noto-serif": '"Noto Serif", Georgia, Cambria, "Times New Roman", serif',
    montserrat: '"Montserrat", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    merriweather: '"Merriweather", Georgia, Cambria, "Times New Roman", serif'
  };
  var FONT_NAMES = {
    default: "System (default)",
    sans: "Sans",
    serif: "Serif",
    "noto-sans": "Noto Sans",
    "noto-serif": "Noto Serif",
    montserrat: "Montserrat",
    merriweather: "Merriweather"
  };
  var SIZE_SCALE = { sm: "0.82", md: "1", lg: "1.18" };
  var SIZE_SCALE_NUM = { sm: 0.82, md: 1, lg: 1.18 };
  var LINE_SCALE = { tight: "1.3", normal: "1.5", loose: "1.8" };
  var SIZE_LABELS = { sm: "Small", md: "Medium", lg: "Large" };
  var LINE_LABELS = { tight: "Tight", normal: "Normal", loose: "Loose" };
  var TEXT_COLORS = ["#FFFFFF", "#FFF7E6", "#FFE86A", "#A8D4FF", "#000000"];
  var SHADOW_LABELS = { auto: "Automatic", off: "Off", strong: "Strong" };

  function stateStyles() {
    return (state && state.styles) ||
      { font: "default", size: "md", background: { type: "color", value: "#05070A" } };
  }

  function sizeFactor(size) {
    if (typeof size === "number") return String(size);
    return SIZE_SCALE[size] || "1";
  }

  function setCssVar(root, name, value) {
    if (value === "" || value == null) root.style.removeProperty(name);
    else root.style.setProperty(name, value);
  }

  // Mirror of display.js textShadowFor: auto applies a dark shadow to light
  // text and a light shadow to dark text, and is always on for images and for
  // the compositing backgrounds, where nothing behind the text is known.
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

  // Font/size/colour are CSS vars on <html> so every preview inherits them.
  function applyStylesGlobally(styles) {
    styles = styles || {};
    var root = document.documentElement;
    root.style.setProperty("--d-font", FONTS[styles.font] || FONTS.default);
    root.style.setProperty("--d-mult", sizeFactor(styles.size));
    setCssVar(root, "--d-color", styles.textColor);
    setCssVar(root, "--d-ref-color", styles.referenceColor);
    setCssVar(root, "--d-weight", styles.bold ? "700" : "");
    setCssVar(root, "--d-line", LINE_SCALE[styles.lineSpacing]);
    // Alignment is a design-system token (--pres-text-align), shared with the
    // wall — the mirror of display.js.
    setCssVar(root, "--pres-text-align", styles.align === "left" ? "left" : "");
    var bgType = (styles.background || {}).type || "color";
    setCssVar(root, "--d-shadow", textShadowFor(styles, bgType));
    warmFonts(styles.font);
  }

  // Preloads the selected face so the preview paints it immediately.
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

  // The control page never goes see-through — it is a preview, not the wall —
  // but chroma mode is mirrored faithfully, because seeing the flat key colour
  // is what tells the operator what vMix will actually key out.
  function applyBgTo(el, styles) {
    var bg = (styles || {}).background || {};
    var type = bg.type;
    // Clear the checkerboard up front: every mode other than transparent must
    // not keep it, and doing it here means no branch can inherit a stale class.
    el.classList.remove("cc-transparent");
    if (type === "image" && bg.value) {
      var src = bg.value;
      if (bg.blur === "soft" || bg.blur === "strong") src = imageVariantUrl(src, bg.blur);
      el.style.backgroundImage = "url('" + src + "')";
      el.style.backgroundSize = "cover";
      el.style.backgroundPosition = "center";
      el.style.backgroundColor = "#05070A";
      el.classList.add("has-bg");
      return;
    }
    el.style.backgroundImage = "";
    el.classList.remove("has-bg");
    if (type === "chroma") {
      el.style.backgroundColor = /^#[0-9a-f]{6}$/i.test(bg.value || "") ? bg.value : "#00FF00";
    } else if (type === "transparent") {
      // Show the key-look: a checkerboard stands in for "nothing here".
      el.style.backgroundColor = "#05070A";
      el.classList.add("cc-transparent");
    } else {
      el.style.backgroundColor = (type === "color" && bg.value) ? bg.value : "#05070A";
    }
  }

  // Variant convention: /media/images/<uuid>.jpg -> /media/images/<uuid>.soft.jpg
  function imageVariantUrl(url, kind) {
    if (!url || !kind) return url || "";
    var i = url.lastIndexOf(".");
    if (i <= 0) return url;
    return url.slice(0, i) + "." + kind + url.slice(i);
  }

  var FIT_LABELS = {
    blur: "Fit with blurred sides",
    contain: "Fit whole image (black bars)",
    cover: "Fill screen (crops edges)"
  };
  var BLUR_LABELS = { off: "Off", soft: "Soft", strong: "Strong" };
  var FITS = ["blur", "contain", "cover"];
  var MAX_IMAGES = 20;
  var MAX_IMAGE_BYTES = 15 * 1024 * 1024;

  function fmtBytes(n) {
    if (!n) return "";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    return Math.max(1, Math.round(n / 1024)) + " KB";
  }

  // Builds inner HTML for the given content using the SAME semantic slide
  // classes as display.js (.d-slide and roles), so the phone preview is styled
  // by the shared design system in presentation.css rather than by a private
  // copy of it. The mini box only overrides --pres-em to a thumbnail size.
  function renderPreviewInto(container, ct, c, idx, styles) {
    applyStylesGlobally(styles);
    applyBgTo(container, styles);
    var slide = null;
    var html = "";
    if (ct === "song") {
      var sslides = c.slides || [];
      slide = sslides[idx] || sslides[0] || {};
      html = '<div class="d-slide d-slide--song">' +
        (slide.label ? '<div class="d-slide__label">' + esc(slide.label) + "</div>" : "") +
        '<div class="d-slide__lyric">' + esc(slide.text || "") + "</div></div>";
    } else if (ct === "scripture") {
      var s2 = c.slides || [];
      slide = s2[idx] || s2[0] || {};
      html = '<div class="d-slide d-slide--scripture">' +
        '<div class="d-slide__ref">' + esc(slide.reference || c.reference || "") + "</div>" +
        '<div class="d-slide__verse">\u201C' + esc(slide.text || "") + "\u201D</div></div>";
    } else if (ct === "announcement") {
      html = '<div class="d-slide d-slide--announcement">' +
        (c.title ? '<div class="d-slide__title">' + esc(c.title) + "</div>" : "") +
        (c.body ? '<div class="d-slide__body">' + esc(c.body).replace(/\n/g, "<br>") + "</div>" : "") +
        "</div>";
    } else if (ct === "image") {
      var fit = c.fit || "blur";
      var back = c.backdrop || imageVariantUrl(c.url || "", "strong");
      html = '<div class="d-image d-image--' + esc(fit) + '">';
      if (fit === "blur" && back) {
        html += '<div class="d-image__backdrop"><img src="' + esc(back) + '" alt=""></div>';
      }
      html += '<img class="d-image__front" src="' + esc(c.url || "") + '" alt=""></div>';
    } else if (ct === "countdown") {
      html = '<div class="d-slide d-slide--countdown">' +
        (c.title ? '<div class="d-slide__timer-label">' + esc(c.title) + "</div>" : "") +
        '<div class="d-slide__timer">0:00</div></div>';
    }
    if (!html) html = '<div class="d-slide__note">Nothing to preview.</div>';
    container.innerHTML = html;
  }

  // Sample content used by the Style editor so the look can be tuned live.
  function styleSample() {
    return {
      ct: (state && state.contentType) || "scripture",
      content: (state && state.content) || {
        reference: "John 3:16",
        slides: [{ reference: "John 3:16", text: "For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life." }]
      }
    };
  }

  function renderPreview() {
    if (!state) return;
    var styles = stateStyles();
    applyStylesGlobally(styles);
    applyBgTo(previewCanvas, styles);
    previewCanvas.classList.remove("blank");

    if (state.blank) {
      previewCanvas.classList.add("blank");
      previewLabel.textContent = "BLANKED";
      previewRef.textContent = "";
      previewText.textContent = "";
      previewImg.style.display = "none";
      countdownLabel.style.display = "none";
      countdownDisplay.style.display = "none";
      previewTrans.classList.remove("show");
      liveTitle.textContent = "Blanked";
      return;
    }

    var ct = state.contentType;
    var c = state.content || {};
    var idx = state.slideIndex || 0;

    previewImg.style.display = "none";
    countdownLabel.style.display = "none";
    countdownDisplay.style.display = "none";
    previewRef.textContent = "";
    previewText.textContent = "";
    previewTrans.classList.remove("show");

    if (!ct) {
      previewLabel.textContent = "No content";
      liveTitle.textContent = "—";
      return;
    }

    if (ct === "song") {
      var slides = c.slides || [];
      var slide = slides[idx] || slides[0] || {};
      previewLabel.textContent = (c.title || "Song") + (c.author ? " — " + c.author : "");
      previewRef.textContent = slide.label || "";
      previewText.textContent = slide.text || "";
      liveTitle.textContent = c.title || "Song";
    } else if (ct === "scripture") {
      var sslides = c.slides || [];
      var sslide = sslides[idx] || sslides[0] || {};
      previewLabel.textContent = "Scripture";
      previewRef.textContent = sslide.reference || c.reference || "";
      previewText.textContent = sslide.text || "";
      liveTitle.textContent = c.reference || "Scripture";
      var tName = translationName(activeTranslation);
      if (tName) {
        previewTrans.textContent = "· " + tName;
        previewTrans.classList.add("show");
      }
    } else if (ct === "announcement") {
      previewLabel.textContent = "Announcement";
      previewRef.textContent = c.title || "";
      previewText.textContent = (c.body || "").substring(0, 120);
      liveTitle.textContent = c.title || "Announcement";
    } else if (ct === "image") {
      previewLabel.textContent = c.title || "Image";
      previewText.textContent = "";
      previewImg.src = c.url || "";
      previewImg.style.display = "block";
      liveTitle.textContent = c.title || "Image";
    } else if (ct === "countdown") {
      previewLabel.textContent = "Countdown";
      previewText.textContent = "";
      var cd = state.countdown;
      if (cd) {
        countdownLabel.style.display = "block";
        countdownLabel.textContent = cd.title || "";
        countdownDisplay.style.display = "block";
        startPreviewCountdown(cd.endTime);
      }
      liveTitle.textContent = "Countdown";
    }

    var count = state.slideCount || 1;
    slideNum.textContent = (idx + 1) + " / " + count;
    if (ct === "song") {
      var sld = (c.slides || [])[idx];
      sectionLabel.textContent = sld ? sld.label : "";
    } else if (ct === "scripture") {
      var ssld = (c.slides || [])[idx];
      sectionLabel.textContent = ssld ? ssld.reference : "";
    } else {
      sectionLabel.textContent = "";
    }
  }

  function startPreviewCountdown(endTime) {
    if (previewCountdownTimer) clearTimeout(previewCountdownTimer);
    function tick() {
      var remaining = Math.max(0, endTime - Date.now());
      var secs = Math.floor(remaining / 1000);
      var m = Math.floor(secs / 60);
      var s = secs % 60;
      countdownDisplay.textContent = m + ":" + (s < 10 ? "0" : "") + s;
      cdBtn.textContent = "⏱ " + m + ":" + (s < 10 ? "0" : "") + s;
      if (remaining > 0) previewCountdownTimer = setTimeout(tick, 250);
    }
    tick();
  }

  // --- Slide strip ---
  function renderSlideStrip() {
    if (!state || !state.content) { slideStrip.innerHTML = ""; slideStrip.style.display = "none"; return; }
    var ct = state.contentType;
    var c = state.content;
    var slides = c.slides;
    var idx = state.slideIndex || 0;
    if (!slides || slides.length <= 1) { slideStrip.innerHTML = ""; slideStrip.style.display = "none"; return; }
    slideStrip.style.display = "";

    if (ct === "scripture") {
      // Dock scripture mode: verse position + Prev/Next + jump-to-Verses.
      var isFirst = idx === 0;
      var isLast = idx >= slides.length - 1;
      var refHtml = esc(c.reference || "Scripture");
      var transName = translationName(activeTranslation);
      var transHtml = transName
        ? '<span class="cc-vstrip__trans" data-vstrip-trans="1">\u00B7 ' + esc(transName) + "</span>"
        : "";
      var nextLabel = isLast ? "Next chapter" : "Next";
      var prevLabel = isFirst ? "Prev chapter" : "Prev";
      slideStrip.innerHTML =
        '<div class="cc-vstrip">' +
          '<button type="button" class="cc-vstrip__btn" id="vsPrev" aria-label="Previous verse">' +
            (isFirst ? "◀ " + prevLabel : "◀") + "</button>" +
          '<div class="cc-vstrip__mid">' +
            '<div class="cc-vstrip__ref">' + refHtml + transHtml + "</div>" +
            '<div class="cc-vstrip__pos">Verse <strong>' + (idx + 1) + '</strong> / ' + slides.length + "</div>" +
          "</div>" +
          '<button type="button" class="cc-vstrip__btn" id="vsNext" aria-label="Next verse">' +
            (isLast ? nextLabel + " ▶" : "▶") + "</button>" +
          '<button type="button" class="cc-vstrip__btn cc-vstrip__jump" id="vsJump" aria-label="Jump to verse">Verses</button>' +
        "</div>";
      el("vsPrev").onclick = function () { cmd(isFirst ? "prev_chapter" : "prev"); };
      el("vsNext").onclick = function () { cmd(isLast ? "next_chapter" : "next"); };
      el("vsJump").onclick = function () { openVersesJump(); };
      return;
    }

    var html = "";
    for (var i = 0; i < slides.length; i++) {
      var label = slides[i].label || slides[i].reference || ("Slide " + (i + 1));
      var active = i === idx ? " active" : "";
      html += '<button type="button" class="cc-slide-chip' + active + '" data-slide="' + i + '">' +
        '<span class="cc-slide-chip__num">' + (i + 1) + '</span>' +
        esc(label) +
      "</button>";
    }
    slideStrip.innerHTML = html;
  }

  function openVersesJump() {
    if (!state || state.contentType !== "scripture") return;
    var c = state.content || {};
    var slides = c.slides || [];
    var idx = state.slideIndex || 0;
    var body = '<div class="cc-field"><div class="cc-ref-result"><strong>' + esc(c.reference || "") + '</strong> — ' +
      slides.length + " verses</div></div>" +
      '<div class="cc-sc-grid cc-sc-grid--verses" id="vsGrid"></div>' +
      '<button class="cc-btn cc-btn--ghost cc-btn--block" id="vsClose">Close</button>';
    openModal("Jump to verse", body);
    var grid = el("vsGrid");
    var html = "";
    for (var v = 0; v < slides.length; v++) {
      var active = v === idx ? " active" : "";
      html += '<button class="cc-sc-cell cc-sc-cell--verse' + active + '" data-vs="' + v + '">' + (v + 1) + "</button>";
    }
    grid.innerHTML = html;
    grid.querySelectorAll("[data-vs]").forEach(function (b) {
      b.onclick = function () { cmd("goto_slide", { slideIndex: parseInt(b.dataset.vs) }); closeModal(); };
    });
    el("vsClose").onclick = closeModal;
  }

  function setDim(btn, off) {
    btn.disabled = off;
    btn.classList.toggle("is-off", off);
  }

  function renderNavState() {
    if (!state) return;
    if (state.blank) {
      blankBtn.classList.add("active");
      blankBtn.textContent = "BLANKED";
    } else {
      blankBtn.classList.remove("active");
      blankBtn.textContent = "BLANK";
    }
    // Slide controls are within-item only; items without slides (image,
    // announcement, countdown) get both sides disabled. When a subtitle
    // overlay is connected and showing captions, Prev/Next also walk the
    // caption pages inside the current slide first (the server owns the
    // stepping rules; this only reflects them).
    var hasSlides = !!(state.content && state.content.slides && state.content.slides.length);
    var idx = state.slideIndex || 0;
    var count = state.slideCount || (hasSlides ? state.content.slides.length : 0);
    var subActive = subtitleSteppingActive();
    var subPage = state.subtitlePage || 0;
    var subCount = Math.max(1, state.subtitlePageCount || 1);
    // Captions on screen: Prev on the first caption page goes to the LAST
    // page of the previous slide, and Next on the last page advances the
    // slide. Both directions stay enabled while that is possible.
    var subCanPrev = subActive && (subPage > 0 || idx > 0);
    var subCanNext = subActive &&
      (subPage < subCount - 1 || (count > 1 && idx < count - 1));
    setDim(prevBtn, !(subCanPrev || (hasSlides && idx > 0)));
    setDim(nextBtn, !(subCanNext || (hasSlides && count > 1 && idx < count - 1)));
    var hint = el("navHint");
    if (hint) hint.hidden = !(hasSlides && count > 1 && idx >= count - 1 && !subCanNext);
  }

  // --- Queue UI (highlight + dock position) ---
  function queueIndex() {
    return (state && typeof state.queueIndex === "number") ? state.queueIndex : -1;
  }

  function syncQueueUI() {
    var qidx = queueIndex();
    if (qidx < 0) {
      qPos.textContent = "Service —";
    } else {
      var label = queue[qidx] ? queueItemLabel(queue[qidx]) : "";
      qPos.textContent = (qidx + 1) + "/" + queue.length + (label ? " · " + label : "");
    }
    // Item nav sits on the queue pointer alone — never on ad-hoc content.
    var n = queue.length;
    var prevItem = (qidx > 0) ? queue[qidx - 1] : null;
    var nextItem = (qidx >= 0 && qidx < n - 1) ? queue[qidx + 1] : null;
    setDim(qPrevBtn, !prevItem);
    setDim(qNextBtn, !nextItem);
    var pt = prevItem ? queueItemLabel(prevItem) : "";
    var nt = nextItem ? queueItemLabel(nextItem) : "";
    if (qPrevTitle) qPrevTitle.textContent = pt;
    if (qNextTitle) qNextTitle.textContent = nt;
    qPrevBtn.title = pt ? "Previous item: " + pt : "Previous service item";
    qNextBtn.title = nt ? "Next item: " + nt : "Next service item";
    // Highlight active queue row without refetching
    panel.querySelectorAll("[data-queue-idx]").forEach(function (row) {
      var on = parseInt(row.dataset.queueIdx) === qidx;
      row.classList.toggle("active", on);
    });
  }

  // --- Scripture translations ---
  function translationName(id) {
    for (var i = 0; i < translations.length; i++) {
      if (translations[i].id === id) return translations[i].full_name;
    }
    return null;
  }

  // The room's translation is authoritative; the control's last-picked
  // choice (in localStorage) acts as the default until state arrives.
  function syncTranslationFromState() {
    if (!state || !state.translation) return;
    if (activeTranslation === state.translation) return;
    activeTranslation = state.translation;
    try { localStorage.setItem(TRANSLATION_KEY, activeTranslation); } catch (e) {}
    var sel = el("scTranslation");
    if (sel) sel.value = activeTranslation;
    reloadIndexIfStale();
  }

  // Reload the picker index when it was built for a different translation
  // than the one now active (server state may differ from localStorage).
  function reloadIndexIfStale() {
    if (scIndex === null || scIndexTranslation === activeTranslation) return;
    scIndex = null;
    scIndexTranslation = null;
    loadScriptureIndex();
  }

  function loadTranslations() {
    api("/api/scripture/translations").then(function (res) {
      translations = res.translations || [];
      var saved = null;
      try { saved = localStorage.getItem(TRANSLATION_KEY); } catch (e) {}
      if (saved && !(state && state.translation)) {
        for (var i = 0; i < translations.length; i++) {
          if (translations[i].id === saved) {
            activeTranslation = saved;
            scIndex = null;
            break;
          }
        }
      } else if (state && state.translation) {
        activeTranslation = state.translation;
      }
      paintTranslationSelector();
      paintVerseStripTranslation();
      reloadIndexIfStale();
      if (scIndex === null) loadScriptureIndex();
    });
  }

  function paintTranslationSelector() {
    var sel = el("scTranslation");
    if (!sel) return;
    sel.innerHTML = translations.map(function (t) {
      return '<option value="' + esc(t.id) + '">' + esc(t.full_name) + "</option>";
    }).join("");
    sel.value = activeTranslation;
    sel.onchange = function () { selectTranslation(sel.value); };
  }

  function selectTranslation(id) {
    if (!id || id === activeTranslation) return;
    activeTranslation = id;
    try { localStorage.setItem(TRANSLATION_KEY, activeTranslation); } catch (e) {}
    cmd("set_translation", { translation: activeTranslation });
    // Rebuild the picker index for this translation so chapter/verse grids
    // always match what will be presented. This is index data only — it is
    // not fetching or presenting any scripture passage.
    scIndex = null;
    var root = el("scRoot");
    if (root) root.innerHTML = '<div class="cc-empty">Loading Bible index…</div>';
    loadScriptureIndex();
  }

  // Re-label the dock callouts once translation names are known.
  function paintVerseStripTranslation() {
    var tEls = document.querySelectorAll("[data-vstrip-trans]");
    var name = translationName(activeTranslation);
    for (var i = 0; i < tEls.length; i++) {
      tEls[i].textContent = name ? ("\u00B7 " + name) : "";
    }
  }

  // --- Tab rendering ---
  function renderTab() {
    switch (activeTab) {
      case "queue": renderQueue(); break;
      case "library": renderLibrary(); break;
      case "songs": renderSongs(); break;
      case "scripture": renderScripture(); break;
      case "images": renderImages(); break;
      case "announcements": renderAnnouncements(); break;
      case "style": renderStyle(); break;
      case "subtitles": renderSubtitles(); break;
    }
  }

  function renderQueue() {
    api("/api/rooms/" + ROOM_CODE + "/queue").then(function (res) {
      queue = res.items || [];
      var html = '<div class="cc-panel__search"><button class="cc-btn cc-btn--block" id="addQueueItem">+ Add to Queue</button></div>';
      if (queue.length === 0) {
        html += '<div class="cc-empty">No items in the service queue yet.</div>';
      } else {
        html += '<div class="cc-panel__list">';
        var qidx = queueIndex();
        for (var i = 0; i < queue.length; i++) {
          var q = queue[i];
          var label = queueItemLabel(q);
          var active = (qidx === i) ? " active" : "";
          html += '<div class="cc-item cc-queue-item' + active + '" data-queue-idx="' + i + '">' +
            '<span class="cc-queue-item__num">' + (qidx === i ? "▶" : (i + 1)) + '</span>' +
            '<div class="cc-item__body"><div class="cc-item__title">' + esc(label) + '</div>' +
            '<div class="cc-item__sub">' + esc(q.item_type) + '</div></div>' +
            '<div class="cc-item__actions">' +
              '<button class="cc-item__btn" data-queue-up="' + q.id + '">▲</button>' +
              '<button class="cc-item__btn" data-queue-down="' + q.id + '">▼</button>' +
              '<button class="cc-item__btn" data-queue-preview="' + i + '">Prev</button>' +
              '<button class="cc-item__btn cc-item__btn--present" data-queue-go="' + i + '">Go</button>' +
              '<button class="cc-item__btn cc-item__btn--danger" data-queue-del="' + q.id + '">✕</button>' +
            '</div></div>';
        }
        html += '</div>';
        html += '<div style="margin-top:12px"><button class="cc-btn cc-btn--ghost" id="clearQueue">Clear Queue</button></div>';
      }
      // The fetch may have landed after a tab switch; never clobber another
      // tab's panel with queue rows.
      if (activeTab === "queue") {
        paintPanel(html);

        el("addQueueItem").onclick = openAddQueueModal;
        var clearQ = el("clearQueue");
        if (clearQ) clearQ.onclick = function () {
          api("/api/rooms/" + ROOM_CODE + "/queue", "POST", { action: "clear" }).then(renderQueue);
        };
        panel.querySelectorAll("[data-queue-go]").forEach(function (b) {
          b.onclick = function () { cmd("goto_queue", { index: parseInt(b.dataset.queueGo) }); };
        });
        panel.querySelectorAll("[data-queue-preview]").forEach(function (b) {
          b.onclick = function () { previewQueueItem(parseInt(b.dataset.queuePreview)); };
        });
        panel.querySelectorAll("[data-queue-del]").forEach(function (b) {
          b.onclick = function () {
            api("/api/rooms/" + ROOM_CODE + "/queue", "POST", { action: "remove", id: parseInt(b.dataset.queueDel) }).then(renderQueue);
          };
        });
        panel.querySelectorAll("[data-queue-up]").forEach(function (b) {
          b.onclick = function () { reorderQueue(parseInt(b.dataset.queueUp), -1); };
        });
        panel.querySelectorAll("[data-queue-down]").forEach(function (b) {
          b.onclick = function () { reorderQueue(parseInt(b.dataset.queueDown), 1); };
        });
      }
      syncQueueUI();
    });
  }

  function reorderQueue(itemId, dir) {
    var ids = queue.map(function (q) { return q.id; });
    var idx = ids.indexOf(itemId);
    if (idx < 0) return;
    var newIdx = idx + dir;
    if (newIdx < 0 || newIdx >= ids.length) return;
    ids.splice(idx, 1);
    ids.splice(newIdx, 0, itemId);
    api("/api/rooms/" + ROOM_CODE + "/queue", "POST", { action: "reorder", ids: ids }).then(renderQueue);
  }

  function queueItemLabel(q) {
    if (q.item_type === "song") return q.data.title || "Song #" + q.ref_id;
    if (q.item_type === "scripture") return q.data.reference || "Scripture";
    if (q.item_type === "announcement") return q.data.title || "Announcement";
    if (q.item_type === "image") return q.data.title || "Image";
    if (q.item_type === "countdown") return "Countdown: " + (q.data.title || q.data.seconds + "s");
    return q.item_type;
  }

  function renderLibrary() {
    var html = '<div class="cc-panel__search"><input class="cc-input" id="libSearch" placeholder="Search all content…"></div>';
    html += '<div class="cc-panel__list" id="libList"></div>';
    paintPanel(html);
    var search = el("libSearch");
    function doSearch() {
      var q = search.value;
      Promise.all([
        api("/api/songs?q=" + encodeURIComponent(q)),
        api("/api/announcements?q=" + encodeURIComponent(q)),
        api("/api/images?q=" + encodeURIComponent(q)),
      ]).then(function (results) {
        var songs = results[0].songs || [];
        var anns = results[1].announcements || [];
        var imgs = results[2].images || [];
        var html = "";
        songs.forEach(function (s) {
          html += itemCard("song", s.id, s.title, s.author || "Song", "♪", "present_song");
        });
        anns.forEach(function (a) {
          html += itemCard("announcement", a.id, a.title, "Announcement", "A", "present_announcement");
        });
        imgs.forEach(function (i) {
          html += '<div class="cc-item">' +
            '<img class="cc-item__thumb" src="' + i.url + '">' +
            '<div class="cc-item__body"><div class="cc-item__title">' + esc(i.title || "Image") + '</div></div>' +
            '<div class="cc-item__actions"><button class="cc-item__btn cc-item__btn--present" data-present-image="' + i.id + '">Present</button></div>' +
          '</div>';
        });
        if (!html) html = '<div class="cc-empty">No results.</div>';
        el("libList").innerHTML = html;
        bindPresentButtons();
      });
    }
    search.oninput = doSearch;
    doSearch();
  }

  function renderSongs() {
    var html = '<div class="cc-panel__search"><input class="cc-input" id="songSearch" placeholder="Try \'nnbh 8\', \'ybh 12\' or a title…"></div>';
    html += '<select class="cc-input" id="songLanguage" style="margin:0 0 10px;width:100%">' +
      '<option value="">All languages</option>' +
      '<option value="Yoruba">Yoruba</option>' +
      '<option value="English">English</option></select>';
    html += '<button class="cc-btn cc-btn--block" id="newSongBtn" style="margin-bottom:12px">+ New Song</button>';
    html += '<div class="cc-panel__list" id="songList"></div>';
    paintPanel(html);
    var search = el("songSearch");
    var lang = el("songLanguage");
    function doSearch() {
      api("/api/songs?q=" + encodeURIComponent(search.value) + "&language=" + encodeURIComponent(lang.value)).then(function (res) {
        var songs = res.songs || [];
        var html = "";
        songs.forEach(function (s) {
          html += '<div class="cc-item">' +
            '<div class="cc-item__icon">♪</div>' +
            '<div class="cc-item__body"><div class="cc-item__title">' + esc(s.title) + '</div>' +
            '<div class="cc-item__sub">' + esc(s.author || "") +
            (s.source ? ' · ' + esc(s.source) : '') +
            (s.language ? ' · ' + esc(s.language) : '') +
            '</div></div>' +
            '<div class="cc-item__actions">' +
              '<button class="cc-item__btn" data-edit-song="' + s.id + '">Edit</button>' +
              '<button class="cc-item__btn" data-preview-song="' + s.id + '">Prev</button>' +
              '<button class="cc-item__btn cc-item__btn--present" data-present-song="' + s.id + '">Present</button>' +
              '<button class="cc-item__btn cc-item__btn--danger" data-addq-song="' + s.id + '">+Q</button>' +
            '</div></div>';
        });
        if (!html) html = '<div class="cc-empty">No songs found.</div>';
        el("songList").innerHTML = html;
        bindPresentButtons();
        panel.querySelectorAll("[data-edit-song]").forEach(function (b) {
          b.onclick = function () { openSongEditor(parseInt(b.dataset.editSong)); };
        });
        panel.querySelectorAll("[data-preview-song]").forEach(function (b) {
          b.onclick = function () { previewSong(parseInt(b.dataset.previewSong)); };
        });
        panel.querySelectorAll("[data-addq-song]").forEach(function (b) {
          b.onclick = function () {
            var sid = parseInt(b.dataset.addqSong);
            api("/api/songs/" + sid).then(function (res) {
              var s = res.song;
              api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                action: "add", item_type: "song", ref_id: sid, data: { title: s.title }
              }).then(renderQueue);
            });
          };
        });
      });
    }
    search.oninput = doSearch;
    lang.onchange = doSearch;
    el("newSongBtn").onclick = function () { openSongEditor(null); };
    doSearch();
  }

  function renderScripture() {
    var html =
      '<div class="cc-sc-trans">' +
        '<label class="cc-sc-trans__label" for="scTranslation">Translation</label>' +
        '<select class="cc-input" id="scTranslation"></select>' +
      "</div>" +
      '<div class="cc-panel__search cc-ref-input"><input class="cc-input" id="scInput" placeholder="Search or type a reference…" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></div>' +
      '<div id="scChips"></div>' +
      '<div id="scRoot"><div class="cc-empty">Loading Bible index…</div></div>' +
      '<div class="cc-sc-footer" id="scFooter" style="display:none">' +
        '<div class="cc-sc-mode" id="scMode"></div>' +
        '<div class="cc-sc-sel" id="scSel"></div>' +
        '<div class="cc-sc-actions">' +
          '<button class="cc-btn" id="scPreview">Preview</button>' +
          '<button class="cc-btn" id="scQueue">+ Queue</button>' +
          '<button class="cc-btn cc-btn--accent" id="scPresent">Present</button>' +
        '</div>' +
      '</div>';
    paintPanel(html);
    paintTranslationSelector();

    var input = el("scInput");
    if (!scIndex) {
      loadScriptureIndex();
    } else {
      paintScripture();
    }
    input.oninput = function () {
      sc.input = input.value;
      if (!scIndex) return;
      var chips = el("scChips");
      var matches = BiblePicker.resolveInput(sc.input, scIndex);
      if (sc.input.trim() && matches.length) {
        chips.innerHTML = '<div class="cc-sc-chips">' + matches.map(function (b) {
          return '<button class="cc-sc-chip" data-sc-book="' + esc(b.name) + '">' + esc(b.name) + "</button>";
        }).join("") + "</div>";
        chips.querySelectorAll("[data-sc-book]").forEach(function (b) {
          b.onclick = function () {
            pickBook(b.dataset.scBook);
          };
        });
      } else {
        chips.innerHTML = "";
      }
      if (!sc.input.trim()) {
        chips.innerHTML = "";
        paintScripture();
      }
    };
    input.onkeydown = function (e) {
      if (e.key !== "Enter") return;
      var r = scIndex && BiblePicker.parse(sc.input, scIndex);
      if (!r || !r.chapter) return;
      sc.book = r.book; sc.chapter = r.chapter; sc.verse = r.verse || null;
      presentScriptureSelection();
    };
  }

  function loadScriptureIndex() {
    var reqTrans = activeTranslation;
    api("/api/scripture/index?translation=" + encodeURIComponent(reqTrans)).then(function (res) {
      scIndex = (res.books || []).map(function (b) {
        return { name: b.name, testament: b.testament, aliases: b.aliases, chapters: b.chapters };
      });
      scIndexTranslation = reqTrans;
      sc.testament = BiblePicker.getTestament("OT");
      sc.mode = BiblePicker.getMode("instant");
      paintScripture();
    }).catch(function () {
      el("scRoot").innerHTML = '<div class="cc-empty">Could not load the Bible.</div>';
    });
  }

  function pickBook(name) {
    sc.book = name; sc.chapter = null; sc.verse = null;
    var input = el("scInput");
    if (input) input.value = "";
    sc.input = "";
    paintScripture();
  }

  function pickChapter(n) {
    sc.chapter = n; sc.verse = null;
    paintScripture();
  }

  function pickVerse(n) {
    sc.verse = n;
    pushRecent();
    if (sc.mode === "instant") {
      presentScriptureSelection();
    } else {
      openScriptureVersePreview("instant_present");
    }
    paintScripture();
  }

  function currentRef() {
    if (!sc.book) return "";
    var ref = sc.book + (sc.chapter ? " " + sc.chapter : "");
    if (sc.chapter && sc.verse) ref += ":" + sc.verse;
    return ref;
  }

  function presentScriptureSelection() {
    if (!sc.book || !sc.chapter) return;
    var payload = { book: sc.book, chapter: sc.chapter };
    if (sc.verse) payload.verse = sc.verse;
    pushRecent();
    cmd("present_scripture", payload);
  }

  function pushRecent() {
    var ref = currentRef();
    if (ref) BiblePicker.pushRecent({ ref: ref, book: sc.book, chapter: sc.chapter, verse: sc.verse });
  }

  function openScriptureVersePreview(from) {
    var ref = currentRef();
    if (!sc.chapter) return;
    var url = "/api/scripture/chapter?book=" + encodeURIComponent(sc.book) + "&chapter=" + sc.chapter +
      (sc.verse ? "&verse=" + sc.verse : "");
    api(url).then(function (res) {
      if (res.error) return;
      var slides = res.slides || [];
      var label = sc.verse ? (res.reference + ":" + sc.verse) : res.reference;
      openModal("Preview", '<div class="cc-field"><div class="cc-mini-preview cc-mini-preview--lg"><div class="cc-mini-preview__inner" id="scPvInner"></div></div></div>' +
        '<button class="cc-btn cc-btn--accent cc-btn--block" id="scPvPresent">Present</button>' +
        '<button class="cc-btn cc-btn--ghost cc-btn--block" id="scPvClose" style="margin-top:8px">Close</button>');
      renderPreviewInto(el("scPvInner"), "scripture", { reference: res.reference, slides: slides }, 0, stateStyles());
      el("scPvPresent").onclick = function () { presentScriptureSelection(); closeModal(); };
      el("scPvClose").onclick = closeModal;
    });
  }

  function paintScripture() {
    if (!scIndex) return;
    var root = el("scRoot");
    if (!root) return;
    if (!sc.book) {
      renderScriptureHome(root);
      renderScriptureFooter();
      return;
    }
    var book = bookByName(sc.book);
    if (!book) { sc.book = null; renderScriptureHome(root); return; }
    var crumb = '<div class="cc-breadcrumb">' +
      '<button class="cc-breadcrumb__back" data-sc-crumb="home" title="Books">‹</button>' +
      '<button class="cc-breadcrumb__seg" data-sc-crumb="book">' + esc(book.name) + "</button>" +
      (sc.chapter ? '<button class="cc-breadcrumb__seg" data-sc-crumb="chapter">' + sc.chapter + "</button>" : "") +
      (sc.chapter && sc.verse ? '<button class="cc-breadcrumb__seg cc-breadcrumb__seg--cur" data-sc-crumb="verse">' + sc.verse + "</button>" : "") +
      "</div>";
    if (!sc.chapter) {
      var chapHtml = crumb + '<div class="cc-sc-grid cc-sc-grid--chapters"><div class="cc-grid-label">Chapter</div>';
      for (var c = 1; c <= book.chapters.length; c++) {
        chapHtml += '<button class="cc-sc-cell cc-sc-cell--chapter" data-sc-chapter="' + c + '">' + c + "</button>";
      }
      chapHtml += "</div>";
      root.innerHTML = chapHtml;
      bindGridCrumbs(root);
      root.querySelectorAll("[data-sc-chapter]").forEach(function (b) {
        b.onclick = function () { pickChapter(parseInt(b.dataset.scChapter)); };
      });
    } else {
      var vcount = book.chapters[sc.chapter - 1] || 0;
      var verseHtml = crumb + '<div class="cc-sc-grid cc-sc-grid--verses"><div class="cc-grid-label">Verse &middot; ' + book.name + " " + sc.chapter + "</div>";
      for (var v = 1; v <= vcount; v++) {
        var active = sc.verse === v ? " active" : "";
        verseHtml += '<button class="cc-sc-cell cc-sc-cell--verse' + active + '" data-sc-verse="' + v + '">' + v + "</button>";
      }
      verseHtml += "</div>";
      root.innerHTML = verseHtml;
      bindGridCrumbs(root);
      root.querySelectorAll("[data-sc-verse]").forEach(function (b) {
        b.onclick = function () { pickVerse(parseInt(b.dataset.scVerse)); };
      });
    }
    renderScriptureFooter();
  }

  function renderScriptureHome(root) {
    var testament = BiblePicker.getTestament("OT");
    var recent = BiblePicker.getRecent();
    var html = '<div class="cc-sc-togg">' +
      '<button class="cc-btn' + (testament === "OT" ? " active" : "") + '" data-sc-test="OT">Old Testament</button>' +
      '<button class="cc-btn' + (testament === "NT" ? " active" : "") + '" data-sc-test="NT">New Testament</button>' +
      "</div>";
    if (recent.length) {
      html += '<div class="cc-sc-recent">' + recent.map(function (r) {
        return '<button class="cc-sc-chip" data-sc-recent="' + r.ref + '" data-sc-rb="' + esc(r.book) + '" data-sc-rc="' + (r.chapter || "") + '" data-sc-rv="' + (r.verse || "") + '">' + esc(r.ref) + "</button>";
      }).join("") + "</div>";
    }
    var books = scIndex.filter(function (b) { return b.testament === testament; });
    html += '<div class="cc-sc-grid cc-sc-grid--books">' + books.map(function (b) {
      return '<button class="cc-sc-cell cc-sc-cell--book" data-sc-book="' + esc(b.name) + '">' + esc(b.name) + "</button>";
    }).join("") + "</div>";
    root.innerHTML = html;
    root.querySelectorAll("[data-sc-test]").forEach(function (b) {
      b.onclick = function () { BiblePicker.setTestament(b.dataset.scTest); renderScriptureHome(root); };
    });
    root.querySelectorAll("[data-sc-book]").forEach(function (b) {
      b.onclick = function () { pickBook(b.dataset.scBook); };
    });
    root.querySelectorAll("[data-sc-recent]").forEach(function (b) {
      b.onclick = function () {
        sc.book = b.dataset.scRb;
        sc.chapter = b.dataset.scRc ? parseInt(b.dataset.scRc) : null;
        sc.verse = b.dataset.scRv ? parseInt(b.dataset.scRv) : null;
        var input = el("scInput");
        if (input) input.value = "";
        sc.input = "";
        paintScripture();
      };
    });
  }

  function bindGridCrumbs(root) {
    root.querySelectorAll("[data-sc-crumb]").forEach(function (b) {
      b.onclick = function () {
        var crumb = b.dataset.scCrumb;
        if (crumb === "home") { sc.book = null; sc.chapter = null; sc.verse = null; }
        else if (crumb === "book") { sc.chapter = null; sc.verse = null; }
        else if (crumb === "chapter") { sc.verse = null; }
        paintScripture();
      };
    });
  }

  function bookByName(name) {
    for (var i = 0; i < scIndex.length; i++) {
      if (scIndex[i].name === name) return scIndex[i];
    }
    return null;
  }

  function renderScriptureFooter() {
    var footer = el("scFooter");
    if (!sc.book) {
      footer.style.display = "none";
      return;
    }
    footer.style.display = "";
    var mode = BiblePicker.getMode("instant");
    sc.mode = mode;
    var modeHtml = '<label>Tap-to-present</label><div class="cc-sc-mode__seg">' +
      '<button class="cc-btn' + (mode === "instant" ? " active" : "") + '" data-sc-mode="instant">Instant</button>' +
      '<button class="cc-btn' + (mode === "stage" ? " active" : "") + '" data-sc-mode="stage">Stage</button>' +
      "</div>";
    var modeEl = el("scMode");
    if (modeEl) {
      modeEl.innerHTML = modeHtml;
      modeEl.querySelectorAll("[data-sc-mode]").forEach(function (b) {
        b.onclick = function () {
          BiblePicker.setMode(b.dataset.scMode);
          renderScriptureFooter();
        };
      });
    }
    var sel = el("scSel");
    if (sel) sel.textContent = sc.chapter ? (currentRef() || "—") : sc.book + " — pick a chapter";
    var ready = !!sc.chapter;
    [el("scPreview"), el("scQueue"), el("scPresent")].forEach(function (b) {
      if (b) b.disabled = !ready;
    });
    if (el("scPreview")) el("scPreview").onclick = function () { if (ready) openScriptureVersePreview(); };
    if (el("scQueue")) el("scQueue").onclick = function () { if (ready) addScriptureSelectionToQueue(); };
    if (el("scPresent")) el("scPresent").onclick = function () { if (ready) presentScriptureSelection(); };
  }

  function addScriptureSelectionToQueue() {
    var ref = currentRef();
    if (!sc.chapter || !ref) return;
    api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
      action: "add", item_type: "scripture", data: { reference: ref }
    }).then(function () { showToast("Added " + ref + " to queue"); });
  }

  function renderImages() {
    var html = '<div class="cc-panel__search"><input class="cc-input" id="imgSearch" placeholder="Search images…"></div>';
    html += '<button class="cc-btn cc-btn--block" id="uploadBtn" style="margin-bottom:12px">+ Upload Images</button>';
    html += '<input type="file" id="imgFile" accept="image/*" multiple style="display:none">';
    html += '<div id="imgUploadList"></div>';
    html += '<div class="cc-panel__list" id="imgList"></div>';
    paintPanel(html);
    var search = el("imgSearch");
    function doSearch() {
      // The Images tab may have been replaced (tab switch) while an upload
      // was finishing; never touch a detached panel or its DOM.
      var s = el("imgSearch");
      if (!s || !panel.contains(s)) return;
      api("/api/images?q=" + encodeURIComponent(s.value)).then(function (res) {
        var list = el("imgList");
        if (!list || !panel.contains(list)) return;
        var imgs = res.images || [];
        var html = "";
        imgs.forEach(function (i) {
          var fits = FITS.map(function (f) {
            return '<option value="' + f + '"' + ((i.fit || "blur") === f ? " selected" : "") + ">" + FIT_LABELS[f] + "</option>";
          }).join("");
          html += '<div class="cc-item">' +
            '<img class="cc-item__thumb" src="' + esc(i.thumb || i.url) + '">' +
            '<div class="cc-item__body"><div class="cc-item__title">' + esc(i.title || "Image") + '</div>' +
            '<div class="cc-item__sub">' +
              '<select class="cc-fit-select" data-fit-image="' + i.id + '">' + fits + "</select>" +
            "</div></div>" +
            '<div class="cc-item__actions">' +
              '<button class="cc-item__btn" data-preview-image="' + i.id + '">Prev</button>' +
              '<button class="cc-item__btn cc-item__btn--present" data-present-image="' + i.id + '">Present</button>' +
              '<button class="cc-item__btn cc-item__btn--danger" data-addq-image="' + i.id + '">+Q</button>' +
              '<button class="cc-item__btn cc-item__btn--danger" data-del-image="' + i.id + '">Del</button>' +
            '</div></div>';
        });
        if (!html) html = '<div class="cc-empty">No images uploaded yet.</div>';
        list.innerHTML = html;
        bindPresentButtons();
        panel.querySelectorAll("[data-fit-image]").forEach(function (sel) {
          sel.onchange = function () {
            var imgId = parseInt(sel.dataset.fitImage);
            api("/api/images/" + imgId, "POST", { fit: sel.value }).then(function () {
              // If this image is live on the wall, re-present so the new
              // fit reaches the display immediately (full state broadcast).
              if (state && state.contentType === "image" && state.itemId === imgId) {
                cmd("present_image", { id: imgId });
              }
            });
          };
        });
        panel.querySelectorAll("[data-preview-image]").forEach(function (b) {
          b.onclick = function () { previewImage(parseInt(b.dataset.previewImage)); };
        });
        panel.querySelectorAll("[data-addq-image]").forEach(function (b) {
          b.onclick = function () {
            var iid = parseInt(b.dataset.addqImage);
            api("/api/images/" + iid).then(function (res) {
              api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                action: "add", item_type: "image", ref_id: iid, data: { title: res.image.title }
              }).then(renderQueue);
            });
          };
        });
        panel.querySelectorAll("[data-del-image]").forEach(function (b) {
          b.onclick = function () {
            var iid = parseInt(b.dataset.delImage);
            if (!window.confirm("Delete this image? This cannot be undone.")) return;
            api("/api/images/" + iid, "DELETE").then(function (res) {
              if (res.error) { showToast(res.error); return; }
              showToast("Image deleted");
              doSearch();
            });
          };
        });
      });
    }
    search.oninput = doSearch;
    doSearch();
    var fileInput = el("imgFile");
    el("uploadBtn").onclick = function () { fileInput.click(); };
    fileInput.onchange = function () {
      handleImageBatch(fileInput.files);
      fileInput.value = "";
    };
    currentImagesRefresh = doSearch;
  }

  // Sequential, one-at-a-time upload with a per-file status row. One failed
  // file never aborts the rest, and nothing is uploaded in parallel (phone
  // hotspot bandwidth).
  var currentImagesRefresh = null;
  var batchActive = false;
  function handleImageBatch(files) {
    var wrap = el("imgUploadList");
    if (!wrap) return;
    // Mobile file pickers can deliver more than one 'change'; keep a running
    // batch authoritative so overlapping batches can't corrupt the rows or
    // the "n of N" counter.
    if (batchActive) return;
    batchActive = true;
    var input = el("imgFile");
    if (input) input.disabled = true;

    var list = Array.prototype.slice.call(files, 0);
    var chosen = list.slice(0, MAX_IMAGES);
    var overflow = list.length - chosen.length;
    var total = chosen.length;
    var done = 0;

    var rows = chosen.map(function (f, i) {
      return '<div class="cc-up-row" id="up' + i + '">' +
        '<span class="cc-up-row__name">' + esc(f.name || "file") + '</span>' +
        '<span class="cc-up-row__size">' + fmtBytes(f.size) + '</span>' +
        '<span class="cc-up-row__status" id="upst' + i + '">waiting…</span>' +
      "</div>";
    }).join("");
    if (overflow > 0) {
      rows += '<div class="cc-up-row"><span class="cc-up-row__name">' + overflow +
        ' more skipped — batch limit is ' + MAX_IMAGES + ' files</span></div>';
    }
    wrap.innerHTML = '<div class="cc-up-count" id="imgUpCount">0 of ' + total + '</div>' + rows;

    function setStatus(i, text, cls) {
      var s = el("upst" + i);
      if (s) { s.textContent = text; s.className = "cc-up-row__status" + (cls ? " " + cls : ""); }
    }
    // One counter increment per file, no matter what. A throw inside a success
// handler must not re-route into the ".catch" and flip a working upload to
// "failed" or bump the count twice (seen live as "2 of 1").
    function advance(i, text, cls) {
      setStatus(i, text, cls);
      done += 1;
      var c = el("imgUpCount");
      if (c) c.textContent = done + " of " + total;
      try { next(i + 1); } catch (e) { console.error("upload next() threw:", e); finish(); }
    }
    function next(i) {
      if (i >= chosen.length) { finish(); return; }
      var f = chosen[i];
      if (f.size > MAX_IMAGE_BYTES) { advance(i, "failed — larger than 15 MB", "err"); return; }
      setStatus(i, "uploading…", "busy");
      var fd = new FormData();
      fd.append("file", f);
      fd.append("title", (f.name || "").replace(/\.[^.]+$/, ""));
      api("/api/images/upload", "POST", fd).then(function (res) {
        if (res && res.duplicate) advance(i, "skipped — already uploaded", "dup");
        else if (res && res.error) advance(i, "failed — " + res.error, "err");
        else advance(i, "done", "ok");
      }).catch(function (err) {
        var why = err && err.status ? "server returned HTTP " + err.status : "request error";
        advance(i, "failed — " + why, "err");
      });
    }
    function finish() {
      batchActive = false;
      var btn = el("uploadBtn");
      if (btn) btn.disabled = false;
      var inp = el("imgFile");
      if (inp) inp.disabled = false;
      try { currentImagesRefresh(); } catch (e) { console.error("upload refresh threw:", e); }
    }
    var btn = el("uploadBtn");
    if (btn) btn.disabled = true;
    next(0);
  }

  function renderAnnouncements() {
    var html = '<div class="cc-panel__search"><input class="cc-input" id="annSearch" placeholder="Search announcements…"></div>';
    html += '<button class="cc-btn cc-btn--block" id="newAnnBtn" style="margin-bottom:12px">+ New Announcement</button>';
    html += '<div class="cc-panel__list" id="annList"></div>';
    paintPanel(html);
    var search = el("annSearch");
    function doSearch() {
      api("/api/announcements?q=" + encodeURIComponent(search.value)).then(function (res) {
        var anns = res.announcements || [];
        var html = "";
        anns.forEach(function (a) {
          html += '<div class="cc-item">' +
            '<div class="cc-item__icon">A</div>' +
            '<div class="cc-item__body"><div class="cc-item__title">' + esc(a.title) + '</div>' +
            '<div class="cc-item__sub">' + esc((a.body || "").substring(0, 50)) + '</div></div>' +
            '<div class="cc-item__actions">' +
              '<button class="cc-item__btn" data-edit-ann="' + a.id + '">Edit</button>' +
              '<button class="cc-item__btn" data-preview-ann="' + a.id + '">Prev</button>' +
              '<button class="cc-item__btn cc-item__btn--present" data-present-ann="' + a.id + '">Present</button>' +
              '<button class="cc-item__btn cc-item__btn--danger" data-addq-ann="' + a.id + '">+Q</button>' +
            '</div></div>';
        });
        if (!html) html = '<div class="cc-empty">No announcements yet.</div>';
        el("annList").innerHTML = html;
        bindPresentButtons();
        panel.querySelectorAll("[data-edit-ann]").forEach(function (b) {
          b.onclick = function () { openAnnEditor(parseInt(b.dataset.editAnn)); };
        });
        panel.querySelectorAll("[data-preview-ann]").forEach(function (b) {
          b.onclick = function () { previewAnnouncement(parseInt(b.dataset.previewAnn)); };
        });
        panel.querySelectorAll("[data-addq-ann]").forEach(function (b) {
          b.onclick = function () {
            var aid = parseInt(b.dataset.addqAnn);
            api("/api/announcements/" + aid).then(function (res) {
              api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                action: "add", item_type: "announcement", ref_id: aid, data: { title: res.announcement.title }
              }).then(renderQueue);
            });
          };
        });
      });
    }
    search.oninput = doSearch;
    doSearch();
    el("newAnnBtn").onclick = function () { openAnnEditor(null); };
  }

  // --- Style editor (font / text size / background) ---
  var BG_COLORS = ["#05070A", "#0B0F14", "#000000", "#FFFFFF", "#1E2A38"];
  var CHROMA_DEFAULT_COLOR = "#00FF00";
  // Chroma presets: pure chroma primaries plus black, so an operator can pick a
  // key colour that vMix/OBS can key out cleanly.
  var CHROMA_PRESETS = ["#00FF00", "#00B140", "#FF00FF", "#0000FF", "#000000"];
  // The four background kinds, matching the server's styles.background.type.
  // "Normal" and "Image" are the original behaviour; "Transparent" is real
  // alpha for a compositing overlay; "Chroma key" paints a flat key colour for
  // capture paths that cannot carry alpha.
  var BG_MODES = [
    { key: "color", label: "Normal" },
    { key: "image", label: "Image" },
    { key: "transparent", label: "Transparent" },
    { key: "chroma", label: "Chroma key" }
  ];

  function renderStyle() {
    var st = JSON.parse(JSON.stringify(stateStyles()));
    var bgType = st.background && st.background.type;
    // A room saved before these modes existed always has type color/image.
    if (!bgType) bgType = "color";
    if (bgType === "transparent" || bgType === "chroma") {
      // These kinds carry no blur; make sure a stale key cannot travel.
      delete st.background.blur;
    }

    function optFont(key) {
      var fam = FONTS[key];
      var style = (FONTS[key] && key !== "default" && key !== "sans" && key !== "serif")
        ? ' style="font-family:' + (fam.match(/^"([^"]+)"/) || [])[1] + '"'
        : "";
      return '<option value="' + key + '"' + style + ">" + FONT_NAMES[key] + "</option>";
    }
    var fontOptions = Object.keys(FONT_NAMES).map(optFont).join("");

    function colorRow(id, label, current) {
      var sw = TEXT_COLORS.map(function (hex) {
        return '<button class="cc-color-swatch' + (current === hex ? " active" : "") +
          '" data-color="' + hex + '" style="background:' + hex + '" title="' + hex + '"></button>';
      }).join("");
      return '<div class="cc-field"><label>' + label + '</label>' +
        '<div class="cc-color-row" id="' + id + '">' + sw +
        '<label class="cc-custom-color"><input type="color" id="' + id + 'Custom" value="' + (current || "#FFFFFF") +
        '"><span>Custom</span></label></div>' +
        '<div class="cc-warn" id="' + id + 'Warn" style="display:none"></div></div>';
    }

    var sizePct = Math.round(((typeof st.size === "number" ? st.size : (SIZE_SCALE_NUM[st.size] || 1)) * 100));

    function seg(id, pairs, current, extra) {
      return pairs.map(function (p) {
        return '<button class="cc-btn' + (current === p[0] ? " active" : "") + '" data-' + extra + '="' + p[0] + '">' + p[1] + "</button>";
      }).join("");
    }

    var swatches = BG_COLORS.map(function (hex) {
      return '<button class="cc-bg-swatch' + (bgType === "color" && st.background.value === hex ? " active" : "") +
        '" data-bg-color="' + hex + '" style="background:' + hex + '"></button>';
    }).join("");

    var html =
      '<div class="cc-field"><div class="cc-mini-preview"><div class="cc-mini-preview__inner" id="styleMiniInner"></div></div></div>' +
      '<div class="cc-field"><label>Font</label><select class="cc-input" id="stFont">' + fontOptions + "</select></div>" +
      colorRow("stTxt", "Text color", st.textColor) +
      colorRow("stRef", "Reference color", st.referenceColor) +
      '<div class="cc-field"><label>Text size</label>' +
        '<div class="cc-size-row"><input type="range" class="cc-size-slider" id="stSizeSlider" min="60" max="160" step="5" value="' + sizePct + '">' +
        '<span class="cc-size-pct" id="stSizePct">' + sizePct + '%</span></div></div>' +
      '<div class="cc-field"><label>Bold text</label><div class="cc-size-seg">' +
        '<button class="cc-btn' + (st.bold ? " active" : "") + '" data-bold="1" id="stBold">On</button>' +
        '<button class="cc-btn' + (!st.bold ? " active" : "") + '" data-bold="0" id="stBoldOff">Off</button></div></div>' +
      '<div class="cc-field"><label>Line spacing</label><div class="cc-size-seg" id="stLine">' +
        seg("stLine", [["tight", LINE_LABELS.tight], ["normal", LINE_LABELS.normal], ["loose", LINE_LABELS.loose]], st.lineSpacing || "normal", "line") +
      "</div></div>" +
      '<div class="cc-field"><label>Alignment</label><div class="cc-size-seg" id="stAlign">' +
        seg("stAlign", [["center", "Center"], ["left", "Left"]], st.align || "center", "al") +
      "</div></div>" +
      '<div class="cc-field"><label>Text shadow</label><div class="cc-size-seg" id="stShadow">' +
        seg("stShadow", [["auto", SHADOW_LABELS.auto], ["off", SHADOW_LABELS.off], ["strong", SHADOW_LABELS.strong]], st.shadow || "auto", "sh") +
      "</div></div>" +
      '<button class="cc-btn cc-btn--ghost cc-btn--block" id="stReset">Reset text style</button>' +

      // --- Background mode ------------------------------------------------
      // Four explicit kinds, matching the server's styles.background.type.
      // "Normal" and "Image" behave exactly as they always have; the last two
      // are for using the wall as a compositing source.
      '<div class="cc-field"><label>Background mode</label><div class="cc-size-seg cc-size-seg--4" id="stBgMode">' +
        BG_MODES.map(function (m) {
          return '<button class="cc-btn' + (bgType === m.key ? " active" : "") + '" data-bgmode="' + m.key + '">' + m.label + "</button>";
        }).join("") +
      "</div></div>" +
      '<div class="cc-warn" id="stAlphaWarn" style="display:none"></div>' +
      '<div class="cc-field" id="stBgColorsWrap"><label>Background color</label><div class="cc-bg-colors" id="stBgColors">' + swatches + "</div></div>" +
      '<div class="cc-field" id="stBgImagesWrap"><label>Or background image</label><div class="cc-bg-images" id="stBgImages"></div></div>' +
      '<div class="cc-field" id="stChromaWrap"><label>Chroma key color</label>' +
        '<div class="cc-color-row" id="stChroma">' +
        CHROMA_PRESETS.map(function (hex) {
          return '<button class="cc-color-swatch' + ((st.background.value || CHROMA_DEFAULT_COLOR).toLowerCase() === hex ? " active" : "") +
            '" data-chroma="' + hex + '" style="background:' + hex + '"></button>';
        }).join("") +
        '<label class="cc-custom-color"><input type="color" id="stChromaCustom" value="' + ((st.background.value || CHROMA_DEFAULT_COLOR).toLowerCase()) + '"><span>Custom</span></label>' +
        "</div></div>" +
      '<div class="cc-field" id="stBlurWrap"><label>Background image blur</label><div class="cc-size-seg" id="stBlur">' +
        ["off", "soft", "strong"].map(function (b) {
          return '<button class="cc-btn' + ((st.background.blur || "off") === b ? " active" : "") + '" data-blur="' + b + '">' + BLUR_LABELS[b] + "</button>";
        }).join("") +
      "</div></div>" +
      '<button class="cc-btn cc-btn--accent cc-btn--block" id="stSave">Save to Display</button>' +
      '<div class="cc-empty" id="stSaved" style="display:none">Saved ✓</div>';
    paintPanel(html);

    function repaint() {
      renderPreviewInto(el("styleMiniInner"), styleSample().ct, styleSample().content, 0, st);
      paintControls();
    }

    function updateContrast() {
      var warn = el("stTxtWarn");
      if (!warn) return;
      // Contrast against a wall colour is meaningful; against an image, a
      // chroma key or "nothing at all" there is no background to measure, so
      // the check is skipped rather than guessing.
      var measurable = st.background.type === "color";
      if (st.textColor && measurable && st.background.value) {
        var c = contrast(st.textColor, st.background.value);
        if (c < 4.5) {
          warn.textContent = "Low contrast — hard to read on this background (" + c.toFixed(2) + ":1).";
          warn.style.display = "";
          return;
        }
      }
      warn.style.display = "none";
    }

    function paintControls() {
      var pct = Math.round(((typeof st.size === "number" ? st.size : (SIZE_SCALE_NUM[st.size] || 1)) * 100));
      el("stFont").value = st.font;
      el("stSizePct").textContent = pct + "%";
      el("stSizeSlider").value = pct;
      el("stTxtCustom").value = st.textColor || "#FFFFFF";
      el("stRefCustom").value = st.referenceColor || "#FFFFFF";
      el("stTxt").querySelectorAll("[data-color]").forEach(function (b) {
        b.classList.toggle("active", st.textColor === b.dataset.color);
      });
      el("stRef").querySelectorAll("[data-color]").forEach(function (b) {
        b.classList.toggle("active", st.referenceColor === b.dataset.color);
      });
      var segs = [
        [el("stLine"), ["tight", "normal", "loose"], st.lineSpacing || "normal", "data-line"],
        [el("stAlign"), ["center", "left"], st.align || "center", "data-al"],
        [el("stShadow"), ["auto", "off", "strong"], st.shadow || "auto", "data-sh"]
      ];
      segs.forEach(function (s) {
        s[0].querySelectorAll("[" + s[3] + "]").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute(s[3]) === s[2]);
        });
      });
      el("stBold").classList.toggle("active", !!st.bold);
      el("stBoldOff").classList.toggle("active", !st.bold);
      paintSwatches();
      updateContrast();
    }

    // Shows only the controls that apply to the selected background mode, so the
    // operator never sees an image blur slider while in chroma mode.
    function paintSwatches() {
      var type = st.background.type;
      var isColor = type === "color";
      var isImage = type === "image";
      var isChroma = type === "chroma";
      var isTransparent = type === "transparent";

      el("stBgMode").querySelectorAll("[data-bgmode]").forEach(function (b) {
        b.classList.toggle("active", b.dataset.bgmode === type);
      });

      el("stBgColorsWrap").style.display = isColor ? "" : "none";
      el("stBgImagesWrap").style.display = isImage ? "" : "none";
      el("stChromaWrap").style.display = isChroma ? "" : "none";
      var blurWrap = el("stBlurWrap");
      if (blurWrap) {
        blurWrap.style.display = isImage ? "" : "none";
        el("stBlur").querySelectorAll("[data-blur]").forEach(function (b) {
          b.classList.toggle("active", (st.background.blur || "off") === b.dataset.blur);
        });
      }
      el("stBgColors").querySelectorAll("[data-bg-color]").forEach(function (b) {
        b.classList.toggle("active", isColor && st.background.value === b.dataset.bgColor);
      });
      el("stBgImages").querySelectorAll("[data-bg-url]").forEach(function (b) {
        b.classList.toggle("active", isImage && st.background.value === b.dataset.bgUrl);
      });
      var chromaValue = (st.background.value || CHROMA_DEFAULT_COLOR).toLowerCase();
      el("stChroma").querySelectorAll("[data-chroma]").forEach(function (b) {
        b.classList.toggle("active", b.dataset.chroma === chromaValue);
      });
      el("stChromaCustom").value = chromaValue;

      // Say plainly what transparent mode will and will not do. The wall really
      // does become see-through, but whether that alpha survives into vMix
      // depends on how vMix captures the browser — a screen/window capture has
      // no alpha channel at all, which is what chroma mode exists for.
      var warn = el("stAlphaWarn");
      if (warn) {
        warn.style.display = "";
        warn.textContent = isTransparent
          ? "Transparent: the wall shows nothing behind the text. Use /display/ROOM?bg=transparent as a vMix Browser source. If your vMix capture flattens alpha to black, use Chroma key instead."
          : isChroma
            ? "Chroma key: the wall is painted a flat " + chromaValue.toUpperCase() + ". Key that colour out in vMix or OBS to composite it over video."
            : "";
        warn.style.display = warn.textContent ? "" : "none";
      }
    }

    // Switching mode keeps whatever the operator had already chosen for the
    // other kinds, so flipping back and forth is lossless.
    el("stBgMode").querySelectorAll("[data-bgmode]").forEach(function (b) {
      b.onclick = function () {
        var next = b.dataset.bgmode;
        if (next === st.background.type) return;
        if (next === "transparent") {
          st.background = { type: "transparent" };
        } else if (next === "chroma") {
          st.background = { type: "chroma", value: st.background.value || CHROMA_DEFAULT_COLOR };
        } else if (next === "image") {
          var first = el("stBgImages").querySelector("[data-bg-url]");
          st.background = {
            type: "image",
            value: first ? first.dataset.bgUrl : "",
            blur: st.background.blur || "off"
          };
        } else {
          st.background = { type: "color", value: st.background.value || BG_COLORS[0] };
        }
        repaint();
      };
    });

    el("stChroma").querySelectorAll("[data-chroma]").forEach(function (b) {
      b.onclick = function () {
        st.background = { type: "chroma", value: b.dataset.chroma };
        repaint();
      };
    });
    el("stChromaCustom").oninput = function () {
      st.background = { type: "chroma", value: el("stChromaCustom").value.toLowerCase() };
      repaint();
    };

    el("stFont").onchange = function () { st.font = el("stFont").value; repaint(); };
    el("stSizeSlider").oninput = function () { st.size = (parseInt(el("stSizeSlider").value, 10)) / 100; repaint(); };
    el("stBold").onclick = function () { st.bold = true; repaint(); };
    el("stBoldOff").onclick = function () { st.bold = false; repaint(); };

    function wireSeg(id, key, attr) {
      el(id).querySelectorAll("[" + attr + "]").forEach(function (b) {
        b.onclick = function () {
          st[key] = b.getAttribute(attr);
          repaint();
        };
      });
    }
    wireSeg("stLine", "lineSpacing", "data-line");
    wireSeg("stAlign", "align", "data-al");
    wireSeg("stShadow", "shadow", "data-sh");

    function wireColors(id, key, customId) {
      el(id).querySelectorAll("[data-color]").forEach(function (b) {
        b.onclick = function () {
          st[key] = b.dataset.color;
          repaint();
        };
      });
      el(customId).oninput = function () {
        st[key] = el(customId).value.toLowerCase();
        repaint();
      };
    }
    wireColors("stTxt", "textColor", "stTxtCustom");
    wireColors("stRef", "referenceColor", "stRefCustom");

    el("stReset").onclick = function () {
      st.font = "default";
      st.size = 1;
      st.textColor = null;
      st.referenceColor = null;
      st.bold = false;
      st.lineSpacing = null;
      st.align = null;
      st.shadow = null;
      repaint();
    };

    loadThumbs();

    function loadThumbs() {
      api("/api/images").then(function (res) {
        paintThumbs(res.images || []);
      });
    }

    function paintThumbs(imgs) {
      var imgHtml = "";
      imgs.forEach(function (i) {
        imgHtml += '<span class="cc-bg-thumb-wrap">' +
          '<button class="cc-bg-thumb" data-bg-url="' + esc(i.url) + '" title="' + esc(i.title || "image") + '"' +
          ' style="background-image:url(\'' + esc(i.thumb || i.url) + '\')"></button>' +
          '<button class="cc-bg-thumb-del" data-del-image="' + i.id + '" title="Delete image">×</button>' +
          "</span>";
      });
      el("stBgImages").innerHTML = imgHtml || '<div class="cc-empty">No images uploaded.</div>';
      paintSwatches();
      el("stBgImages").querySelectorAll("[data-bg-url]").forEach(function (b) {
        b.onclick = function () {
          st.background = { type: "image", value: b.dataset.bgUrl, blur: st.background.blur || "off" };
          paintSwatches();
          repaint();
        };
      });
      el("stBlur").querySelectorAll("[data-blur]").forEach(function (b) {
        b.onclick = function () {
          st.background = { type: "image", value: st.background.value, blur: b.dataset.blur };
          paintSwatches();
          repaint();
        };
      });
      el("stBgImages").querySelectorAll("[data-del-image]").forEach(function (b) {
        b.onclick = function () {
          var iid = parseInt(b.dataset.delImage);
          if (!window.confirm("Delete this background image? This cannot be undone.")) return;
          api("/api/images/" + iid, "DELETE").then(function (res) {
            if (res.error) { showToast(res.error); return; }
            // If the draft background referenced the deleted (unused) image,
            // fall the draft back to a plain background before reloading.
            if (st.background.type === "image") {
              for (var k = 0; k < imgs.length; k++) {
                if (imgs[k].id === iid) {
                  st.background = { type: "color", value: BG_COLORS[0] };
                  break;
                }
              }
            }
            showToast("Image deleted");
            loadThumbs();
            repaint();
          });
        };
      });
    }

    el("stBgColors").querySelectorAll("[data-bg-color]").forEach(function (b) {
      b.onclick = function () {
        st.background = { type: "color", value: b.dataset.bgColor };
        paintSwatches();
        repaint();
      };
    });

    el("stSave").onclick = function () {
      cmd("set_style", { styles: st });
      el("stSaved").style.display = "";
    };

    repaint();
  }

  // WCAG relative luminance + contrast ratio (for the non-blocking warning).
  function channel(c) {
    c /= 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  function contrast(fg, bg) {
    if (!/^#[0-9a-f]{6}$/.test(fg) || !/^#[0-9a-f]{6}$/.test(bg)) return 99;
    var a = [parseInt(fg.slice(1, 3), 16) / 255, parseInt(fg.slice(3, 5), 16) / 255, parseInt(fg.slice(5, 7), 16) / 255].map(channel);
    var b = [parseInt(bg.slice(1, 3), 16) / 255, parseInt(bg.slice(3, 5), 16) / 255, parseInt(bg.slice(5, 7), 16) / 255].map(channel);
    var l1 = 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
    var l2 = 0.2126 * b[0] + 0.7152 * b[1] + 0.0722 * b[2];
    if (l1 < l2) { var t = l1; l1 = l2; l2 = t; }
    return (l1 + 0.05) / (l2 + 0.05);
  }

  // --- Preview before sending ---
  function openPreview(ct, content, title, opts) {
    opts = opts || {};
    var fitRow = "";
    if (ct === "image") {
      fitRow = '<div class="cc-field"><label>Fit</label><div class="cc-size-seg" id="pvFit">' +
        FITS.map(function (f) {
          return '<button class="cc-btn' + ((content.fit || "blur") === f ? " active" : "") + '" data-fit="' + f + '">' + FIT_LABELS[f] + "</button>";
        }).join("") + "</div></div>";
    }
    var body =
      '<div class="cc-field"><div class="cc-mini-preview cc-mini-preview--lg"><div class="cc-mini-preview__inner" id="pvInner"></div></div></div>' +
      fitRow +
      '<button class="cc-btn cc-btn--ghost cc-btn--block" id="pvClose">Close</button>';
    openModal("Preview — " + (title || ct), body);
    renderPreviewInto(el("pvInner"), ct, content, 0, stateStyles());
    if (ct === "image") {
      el("pvFit").querySelectorAll("[data-fit]").forEach(function (b) {
        b.onclick = function () {
          content.fit = b.dataset.fit;
          el("pvFit").querySelectorAll("[data-fit]").forEach(function (x) { x.classList.toggle("active", x === b); });
          renderPreviewInto(el("pvInner"), "image", content, 0, stateStyles());
          if (opts.id != null && opts.editable !== false) {
            api("/api/images/" + opts.id, "POST", { fit: content.fit }).then(function () {
              // Live image: re-present so the new fit reaches the wall now.
              if (state && state.contentType === "image" && state.itemId === opts.id) {
                cmd("present_image", { id: opts.id });
              }
            });
          }
        };
      });
    }
    el("pvClose").onclick = closeModal;
  }

  function songSlides(s) {
    var slides = [];
    (s.sections || []).forEach(function (sec) {
      splitSongSlides(sec.lyrics).forEach(function (chunk) {
        slides.push({ label: sec.label, text: chunk });
      });
    });
    return slides;
  }

  function previewSong(id) {
    api("/api/songs/" + id).then(function (res) {
      var s = res.song || {};
      openPreview("song", { title: s.title, author: s.author, slides: songSlides(s) }, s.title);
    });
  }

  function previewScripture(ref) {
    api("/api/scripture/parse?ref=" + encodeURIComponent(ref)).then(function (res) {
      if (res.error) return;
      openPreview("scripture", { reference: res.reference, slides: res.slides }, res.reference);
    });
  }

  function previewAnnouncement(id) {
    api("/api/announcements/" + id).then(function (res) {
      var a = res.announcement || {};
      openPreview("announcement", { title: a.title, body: a.body }, a.title);
    });
  }

  function previewImage(id) {
    api("/api/images/" + id).then(function (res) {
      var i = res.image || {};
      openPreview(
        "image",
        {
          url: i.url,
          title: i.title,
          fit: i.fit || "blur",
          backdrop: i.strong || imageVariantUrl(i.url, "strong")
        },
        i.title || "Image",
        { id: id }
      );
    });
  }

  function previewQueueItem(i) {
    var q = queue[i];
    if (!q) return;
    if (q.item_type === "song" && q.ref_id) { previewSong(q.ref_id); }
    else if (q.item_type === "scripture" && q.data.reference) { previewScripture(q.data.reference); }
    else if (q.item_type === "announcement" && q.ref_id) { previewAnnouncement(q.ref_id); }
    else if (q.item_type === "image" && q.ref_id) { previewImage(q.ref_id); }
    else if (q.item_type === "countdown") {
      openPreview("countdown", { title: q.data.title || "SERVICE STARTS IN" }, "Countdown " + (q.data.seconds || 0) + "s");
    }
  }

  // --- Present buttons binding ---
  function bindPresentButtons() {
    panel.querySelectorAll("[data-present-song]").forEach(function (b) {
      b.onclick = function () { cmd("present_song", { id: parseInt(b.dataset.presentSong) }); };
    });
    panel.querySelectorAll("[data-present-image]").forEach(function (b) {
      b.onclick = function () { cmd("present_image", { id: parseInt(b.dataset.presentImage) }); };
    });
    panel.querySelectorAll("[data-present-ann]").forEach(function (b) {
      b.onclick = function () { cmd("present_announcement", { id: parseInt(b.dataset.presentAnn) }); };
    });
  }

  function itemCard(type, id, title, sub, icon, action) {
    return '<div class="cc-item">' +
      '<div class="cc-item__icon">' + icon + '</div>' +
      '<div class="cc-item__body"><div class="cc-item__title">' + esc(title) + '</div>' +
      '<div class="cc-item__sub">' + esc(sub) + '</div></div>' +
      '<div class="cc-item__actions">' +
        '<button class="cc-item__btn cc-item__btn--present" data-present-' + type + '="' + id + '">Present</button>' +
      '</div></div>';
  }

  // --- Modals ---
  function openModal(title, bodyHtml) {
    var root = el("modalRoot");
    root.innerHTML = '<div class="cc-modal-overlay" id="modalOverlay"><div class="cc-modal">' +
      '<div class="cc-modal__header"><div class="cc-modal__title">' + esc(title) + '</div>' +
      '<button class="cc-modal__close" id="modalClose">✕</button></div>' +
      '<div id="modalBody">' + bodyHtml + '</div></div></div>';
    el("modalClose").onclick = closeModal;
    el("modalOverlay").onclick = function (e) { if (e.target === this) closeModal(); };
  }

  function closeModal() { el("modalRoot").innerHTML = ""; }

  // Countdown quick-launch
  function openCountdownModal() {
    var running = state && state.countdown && state.countdown.endTime;
    var body = '<div class="cc-field"><label>Title</label><input class="cc-input" id="cdTitle" placeholder="SERVICE STARTS IN"></div>' +
      '<div class="cc-field"><label>Duration</label><div class="cc-countdown-presets" id="cdPresets">' +
      "<button class=\"cc-btn\" data-cd-sec=\"120\">2:00</button>" +
      "<button class=\"cc-btn\" data-cd-sec=\"300\">5:00</button>" +
      "<button class=\"cc-btn\" data-cd-sec=\"600\">10:00</button>" +
      "<button class=\"cc-btn\" data-cd-sec=\"900\">15:00</button>" +
      "</div></div>" +
      '<div class="cc-field"><label>Or exact seconds</label><input class="cc-input" id="cdSecs" type="number" min="1" value="300"></div>' +
      '<button class="cc-btn cc-btn--accent cc-btn--block" id="cdStart">Start Countdown</button>';
    if (running) {
      body += '<button class="cc-btn cc-btn--danger cc-btn--block" id="cdStop" style="margin-top:8px">Stop Countdown</button>';
    }
    openModal("Countdown", body);
    el("cdPresets").querySelectorAll("[data-cd-sec]").forEach(function (b) {
      b.onclick = function () { el("cdSecs").value = parseInt(b.dataset.cdSec); };
    });
    el("cdStart").onclick = function () {
      var secs = parseInt(el("cdSecs").value) || 300;
      cmd("present_countdown", { seconds: secs, title: el("cdTitle").value.trim() });
      closeModal();
    };
    var stop = el("cdStop");
    if (stop) stop.onclick = function () { cmd("stop_countdown"); closeModal(); };
  }

  function openAddQueueModal() {
    var body = '<div class="cc-field"><label>Type</label><select id="qType">' +
      '<option value="song">Song</option>' +
      '<option value="scripture">Scripture</option>' +
      '<option value="announcement">Announcement</option>' +
      '<option value="image">Image</option>' +
      '<option value="countdown">Countdown</option>' +
      "</select></div>" +
      '<div id="qForm"></div>' +
      '<button class="cc-btn cc-btn--accent cc-btn--block" id="qAdd">Add to Queue</button>';
    openModal("Add to Queue", body);
    var qType = el("qType");
    var qForm = el("qForm");
    function renderForm() {
      var t = qType.value;
      if (t === "song") {
        qForm.innerHTML = '<div class="cc-field"><label>Search & select song</label><input class="cc-input" id="qSongSearch" placeholder="Search…"></div><div id="qSongResults"></div>';
        var ss = el("qSongSearch");
        ss.oninput = function () {
          api("/api/songs?q=" + encodeURIComponent(ss.value)).then(function (res) {
            var html = "";
            (res.songs || []).forEach(function (s) {
              html += '<div class="cc-ref-result" data-q-song="' + s.id + '" data-q-title="' + esc(s.title) + '">' + esc(s.title) + " — " + esc(s.author || "") + "</div>";
            });
            el("qSongResults").innerHTML = html || '<div class="cc-empty">No songs.</div>';
            el("qSongResults").querySelectorAll("[data-q-song]").forEach(function (r) {
              r.onclick = function () {
                api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                  action: "add", item_type: "song", ref_id: parseInt(r.dataset.qSong), data: { title: r.dataset.qTitle }
                }).then(function () { closeModal(); switchTab("queue"); });
              };
            });
          });
        };
        ss.oninput();
      } else if (t === "scripture") {
        qForm.innerHTML = '<div class="cc-field"><label>Reference</label><input class="cc-input" id="qRef" placeholder="e.g. John 3:16"></div>';
      } else if (t === "announcement") {
        qForm.innerHTML = '<div class="cc-field"><label>Select announcement</label><div id="qAnnResults"></div></div>';
        api("/api/announcements").then(function (res) {
          var html = "";
          (res.announcements || []).forEach(function (a) {
            html += '<div class="cc-ref-result" data-q-ann="' + a.id + '" data-q-title="' + esc(a.title) + '">' + esc(a.title) + "</div>";
          });
          el("qAnnResults").innerHTML = html || '<div class="cc-empty">No announcements.</div>';
          el("qAnnResults").querySelectorAll("[data-q-ann]").forEach(function (r) {
            r.onclick = function () {
              api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                action: "add", item_type: "announcement", ref_id: parseInt(r.dataset.qAnn), data: { title: r.dataset.qTitle }
              }).then(function () { closeModal(); switchTab("queue"); });
            };
          });
        });
      } else if (t === "image") {
        qForm.innerHTML = '<div class="cc-field"><label>Select image</label><div id="qImgResults"></div></div>';
        api("/api/images").then(function (res) {
          var html = "";
          (res.images || []).forEach(function (i) {
            html += '<div class="cc-ref-result" data-q-img="' + i.id + '" data-q-title="' + esc(i.title) + '">' + esc(i.title || "Image") + "</div>";
          });
          el("qImgResults").innerHTML = html || '<div class="cc-empty">No images.</div>';
          el("qImgResults").querySelectorAll("[data-q-img]").forEach(function (r) {
            r.onclick = function () {
              api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
                action: "add", item_type: "image", ref_id: parseInt(r.dataset.qImg), data: { title: r.dataset.qTitle }
              }).then(function () { closeModal(); switchTab("queue"); });
            };
          });
        });
      } else if (t === "countdown") {
        qForm.innerHTML = '<div class="cc-field"><label>Title (optional)</label><input class="cc-input" id="qCdTitle" placeholder="SERVICE STARTS IN"></div>' +
          '<div class="cc-field"><label>Seconds</label><input class="cc-input" id="qCdSecs" type="number" value="300"></div>';
      }
    }
    qType.onchange = renderForm;
    renderForm();
    el("qAdd").onclick = function () {
      var t = qType.value;
      if (t === "scripture") {
        var ref = el("qRef").value.trim();
        if (!ref) return;
        api("/api/rooms/" + ROOM_CODE + "/queue", "POST", { action: "add", item_type: "scripture", data: { reference: ref } })
          .then(function () { closeModal(); switchTab("queue"); });
      } else if (t === "countdown") {
        var title = el("qCdTitle").value.trim();
        var secs = parseInt(el("qCdSecs").value) || 300;
        api("/api/rooms/" + ROOM_CODE + "/queue", "POST", { action: "add", item_type: "countdown", data: { title: title, seconds: secs } })
          .then(function () { closeModal(); switchTab("queue"); });
      }
    };
  }

  function openSongEditor(songId) {
    var body = '<div class="cc-field"><label>Import lyrics (plain text or ChordPro)</label>' +
      '<textarea class="cc-input" id="sImport" placeholder="Paste lyrics here… Number markers work (1., 2.) or [Verse 1] / [Chorus]. A numbered sequence restarting at 1 starts a new song." style="min-height:110px"></textarea></div>' +
      '<button class="cc-btn cc-btn--block" id="sParse" style="margin-bottom:12px">Parse Import</button>' +
      '<div id="sWarnings" style="margin-bottom:10px"></div>' +
      '<div id="sSections"></div>' +
      '<button class="cc-btn cc-btn--accent cc-btn--block" id="sSave" style="margin-top:12px">Save Song(s)</button>' +
      '<button class="cc-btn cc-btn--danger cc-btn--block" id="sDelete" style="margin-top:8px;display:none">Delete Song</button>';
    openModal(songId ? "Edit Song" : "New Song", body);

    var models = [];
    var rawText = "";

    var LANG_OPTS = [["", "— none —"], ["English", "English"], ["Yoruba", "Yoruba"]];
    function langOptions(cur) {
      var html = "";
      LANG_OPTS.forEach(function (o) {
        html += '<option value="' + o[0] + '"' + (o[0] === (cur || "") ? " selected" : "") + '">' + o[1] + "</option>";
      });
      return html;
    }

    function warningsHtml(warnings) {
      if (!warnings || !warnings.length) return "";
      return '<div style="background:#fff3cd;color:#7a5b00;border:1px solid #f0d27a;padding:6px 10px;border-radius:6px;font-size:13px;margin-bottom:10px">' +
        warnings.map(function (w) { return "<div>" + esc(w) + "</div>"; }).join("") + "</div>";
    }

    function sectionHtml(mi, sec, i) {
      return '<div class="cc-section-edit">' +
        '<div class="cc-section-edit__row">' +
        '<button class="cc-section-edit__move" data-sec-up="' + mi + ':' + i + '" title="Move up">▲</button>' +
        '<button class="cc-section-edit__move" data-sec-down="' + mi + ':' + i + '" title="Move down">▼</button>' +
        '<input class="cc-input" data-sec-label="' + mi + ':' + i + '" value="' + esc(sec.label) + '" placeholder="Label">' +
        '<button class="cc-item__btn cc-item__btn--danger" data-sec-del="' + mi + ':' + i + '">✕</button></div>' +
        '<textarea class="cc-input" data-sec-lyrics="' + mi + ':' + i + '" placeholder="Lyrics" style="min-height:60px">' + esc(sec.lyrics) + '</textarea>' +
        '</div>';
    }

    function songCardHtml(mi) {
      var m = models[mi];
      var header = mi + 1;
      return '<div style="border:1px solid #ddd;border-radius:8px;padding:12px;margin-bottom:14px">' +
        '<div class="cc-field"><label>Song ' + header + ' title' +
        (m.title_found === false ? ' <span style="color:#a33;font-weight:bold">(no title detected — type one here)</span>' : "") +
        '</label><input class="cc-input" data-song-title="' + mi + '" value="' + esc(m.title) + '" placeholder="Song title"></div>' +
        '<div class="cc-field"><label>Language</label><select class="cc-input" data-song-lang="' + mi + '">' + langOptions(m.language) + "</select></div>" +
        warningsHtml(m.warnings) +
        '<div data-song-sections="' + mi + '">' + m.sections.map(function (sec, i) { return sectionHtml(mi, sec, i); }).join("") +
        '<button class="cc-btn cc-btn--ghost" data-sec-add="' + mi + '" style="margin-top:8px">+ Add Section</button></div>' +
        "</div>";
    }

    function bind() {
      el("sSections").querySelectorAll("[data-song-title]").forEach(function (b) {
        b.oninput = function () { models[parseInt(b.dataset.songTitle)].title = b.value; setWarnings(); };
      });
      el("sSections").querySelectorAll("[data-song-lang]").forEach(function (b) {
        b.onchange = function () { models[parseInt(b.dataset.songLang)].language = b.value; };
      });
      el("sSections").querySelectorAll("[data-sec-label]").forEach(function (b) {
        var idx = b.dataset.secLabel.split(":");
        b.oninput = function () { models[parseInt(idx[0])].sections[parseInt(idx[1])].label = b.value; };
      });
      el("sSections").querySelectorAll("[data-sec-lyrics]").forEach(function (b) {
        var idx = b.dataset.secLyrics.split(":");
        b.oninput = function () { models[parseInt(idx[0])].sections[parseInt(idx[1])].lyrics = b.value; };
      });
      el("sSections").querySelectorAll("[data-sec-del]").forEach(function (b) {
        b.onclick = function () {
          var idx = b.dataset.secDel.split(":");
          models[parseInt(idx[0])].sections.splice(parseInt(idx[1]), 1);
          render();
        };
      });
      el("sSections").querySelectorAll("[data-sec-up]").forEach(function (b) {
        b.onclick = function () { moveSection(b.dataset.secUp, -1); };
      });
      el("sSections").querySelectorAll("[data-sec-down]").forEach(function (b) {
        b.onclick = function () { moveSection(b.dataset.secDown, 1); };
      });
      el("sSections").querySelectorAll("[data-sec-add]").forEach(function (b) {
        b.onclick = function () {
          var mi = parseInt(b.dataset.secAdd);
          models[mi].sections.push({ label: "Verse " + (models[mi].sections.length + 1), lyrics: "" });
          render();
        };
      });
    }

    function moveSection(key, dir) {
      var idx = key.split(":");
      var mi = parseInt(idx[0]);
      var i = parseInt(idx[1]);
      var j = i + dir;
      if (j < 0 || j >= models[mi].sections.length) return;
      var tmp = models[mi].sections[i];
      models[mi].sections[i] = models[mi].sections[j];
      models[mi].sections[j] = tmp;
      render();
    }

    function globalWarnings() {
      if (!models.length) return [];
      if (models.length === 1 && !String(models[0].title).trim()) {
        return ["No title — type one in the song title box before saving."];
      }
      return [];
    }

    function setWarnings() {
      el("sWarnings").innerHTML = warningsHtml(globalWarnings());
    }

    function render() {
      var html = "";
      for (var mi = 0; mi < models.length; mi++) html += songCardHtml(mi);
      el("sSections").innerHTML = html;
      bind();
      setWarnings();
    }

    function loadSong(s) {
      models = [{
        id: s.id, title: s.title || "", author: s.author || "",
        language: s.language || "", raw_text: s.raw_text || "",
        title_found: true, warnings: [],
        sections: (s.sections || []).map(function (sec) { return { label: sec.label, lyrics: sec.lyrics }; }),
      }];
      rawText = s.raw_text || "";
      el("sImport").value = rawText;
      render();
    }

    if (songId) {
      api("/api/songs/" + songId).then(function (res) { loadSong(res.song); });
      el("sDelete").style.display = "block";
      el("sDelete").onclick = function () {
        if (confirm("Delete this song?")) {
          api("/api/songs/" + songId + "/delete", "DELETE").then(function () { closeModal(); switchTab("songs"); });
        }
      };
    } else {
      models = [{ id: null, title: "", author: "", language: "", raw_text: "", title_found: true, warnings: [], sections: [{ label: "Verse 1", lyrics: "" }] }];
      render();
    }

    el("sParse").onclick = function () {
      var text = el("sImport").value;
      if (!text.trim()) return;
      api("/api/songs/import", "POST", { text: text, format: "auto" }).then(function (res) {
        rawText = text;
        var songs = res.songs && res.songs.length ? res.songs
          : (res.sections ? [{ sections: res.sections }] : []);
        models = songs.map(function (s) {
          return {
            id: null,
            title: s.title || "", author: "", language: s.language || "",
            raw_text: text,
            title_found: !!s.title_found,
            warnings: s.warnings || [],
            sections: (s.sections || []).map(function (sec) { return { label: sec.label, lyrics: sec.lyrics }; }),
          };
        });
        if (!models.length) {
          models = [{ id: null, title: "", author: "", language: "", raw_text: text, title_found: true, warnings: [], sections: [{ label: "Verse 1", lyrics: text }] }];
        }
        render();
      });
    };

    el("sSave").onclick = function () {
      var pending = [];
      for (var mi = 0; mi < models.length; mi++) {
        var m = models[mi];
        pending.push(
          api("/api/songs/save", "POST", {
            id: m.id,
            title: String(m.title).trim() || "Untitled",
            author: m.author || "",
            language: m.language || "",
            raw_text: rawText,
            sections: m.sections.map(function (sec) {
              return { label: sec.label || "Verse", lyrics: sec.lyrics };
            }),
          })
        );
      }
      Promise.all(pending).then(function () { closeModal(); switchTab("songs"); });
    };
  }

  function openAnnEditor(annId) {
    var body = '<div class="cc-field"><label>Title</label><input class="cc-input" id="aTitle"></div>' +
      '<div class="cc-field"><label>Body</label><textarea class="cc-input" id="aBody" placeholder="Announcement text…" style="min-height:120px"></textarea></div>' +
      '<button class="cc-btn cc-btn--accent cc-btn--block" id="aSave">Save Announcement</button>' +
      '<button class="cc-btn cc-btn--danger cc-btn--block" id="aDelete" style="margin-top:8px;display:none">Delete</button>';
    openModal(annId ? "Edit Announcement" : "New Announcement", body);

    if (annId) {
      api("/api/announcements/" + annId).then(function (res) {
        var a = res.announcement;
        el("aTitle").value = a.title || "";
        el("aBody").value = a.body || "";
        el("aDelete").style.display = "block";
        el("aDelete").onclick = function () {
          if (confirm("Delete this announcement?")) {
            api("/api/announcements/" + annId + "/delete", "DELETE").then(function () { closeModal(); switchTab("announcements"); });
          }
        };
      });
    }

    el("aSave").onclick = function () {
      api("/api/announcements/save", "POST", {
        id: annId,
        title: el("aTitle").value || "Untitled",
        body: el("aBody").value,
      }).then(function () { closeModal(); switchTab("announcements"); });
    };
  }

  // ============================================================
  // Subtitles tab — transparent caption overlay for OBS/vMix
  // ============================================================
  // Settings live under state.subtitle, separate from style. Every control
  // applies live (debounced) and saves automatically; there is no Save button.
  var subDraft = null;
  var subPending = false;
  var subSendTimer = null;
  var SUB_DEFAULTS = {
    font: "noto-sans", size: 64, bold: true, align: "center", vAlign: "bottom",
    widthPct: 90, marginX: 60, marginBottom: 60, maxLines: 2,
    textColor: "#ffffff",
    outline: { enabled: true, color: "#000000", width: 3 },
    shadow: { enabled: true },
    showReference: true, showTitle: true,
    background: { mode: "box", color: "#000000", opacity: 0.65 },
    animation: { type: "fade", speedMs: 300 }
  };
  var SUB_TEXT_SWATCHES = ["#FFFFFF", "#FFF7E6", "#FFE86A", "#A8D4FF", "#000000"];
  var SUB_OUTLINE_SWATCHES = ["#000000", "#FFFFFF", "#0B0F14", "#1E2A38"];
  var SUB_BG_SWATCHES = ["#000000", "#05070A", "#0B0F14", "#FFFFFF", "#1E2A38"];

  function cloneSubtitle(o) { return JSON.parse(JSON.stringify(o)); }

  function normalizeSubtitle(raw) {
    var out = cloneSubtitle(SUB_DEFAULTS);
    if (!raw || typeof raw !== "object") return out;
    var simple = ["font", "align", "vAlign", "textColor"];
    simple.forEach(function (k) { if (typeof raw[k] === "string") out[k] = raw[k]; });
    ["size", "widthPct", "marginX", "marginBottom", "maxLines"].forEach(function (k) {
      if (typeof raw[k] === "number" && isFinite(raw[k])) out[k] = raw[k];
    });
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

  function stateSubtitle() {
    return normalizeSubtitle(state && state.subtitle);
  }

  function subtitleHasSource() {
    if (!state) return false;
    var ct = state.contentType;
    var c = state.content || {};
    if (ct === "announcement") {
      return !!(String(c.body || "").trim() || String(c.title || "").trim());
    }
    if (ct !== "song" && ct !== "scripture") return false;
    var slides = c.slides || [];
    var idx = state.slideIndex || 0;
    var slide = slides[idx] || slides[0];
    return !!(slide && (slide.text || "").trim());
  }

  function subtitleSteppingActive() {
    return !!(state && state.subtitleConnected && !state.blank &&
      !state.subtitleHidden && subtitleHasSource());
  }

  function subtitleSample() {
    if (state && subtitleHasSource()) {
      var c = state.content || {};
      if (state.contentType === "announcement") {
        var title = String(c.title || "").trim();
        var body = c.body || "";
        return {
          text: String(body).trim() ? body : title,
          source: "announcement",
          meta: { title: title }
        };
      }
      var slides = c.slides || [];
      var idx = state.slideIndex || 0;
      var slide = slides[idx] || slides[0] || {};
      if (state.contentType === "scripture") {
        return {
          text: slide.text || "",
          source: "scripture",
          meta: { reference: slide.reference || c.reference || "" }
        };
      }
      return {
        text: slide.text || "",
        source: "song",
        meta: { title: c.title || "" }
      };
    }
    return {
      text: "For God so loved the world, that he gave his only begotten Son, that whosoever believeth in him should not perish, but have everlasting life.",
      source: "scripture",
      meta: { reference: "John 3:16" }
    };
  }

  function subRgba(hex, alpha) {
    var h = /^#[0-9a-f]{6}$/i.test(hex || "") ? hex : "#000000";
    return "rgba(" + parseInt(h.slice(1, 3), 16) + ", " + parseInt(h.slice(3, 5), 16) +
      ", " + parseInt(h.slice(5, 7), 16) + ", " + Math.max(0, Math.min(1, alpha == null ? 1 : alpha)) + ")";
  }

  function subShadowFor(st, scale) {
    var parts = [];
    if (st.outline && st.outline.enabled && st.outline.width > 0) {
      var w = Math.max(0.4, st.outline.width * scale);
      var color = st.outline.color || "#000000";
      for (var i = 0; i < 8; i++) {
        var a = (Math.PI * 2 * i) / 8;
        parts.push((Math.cos(a) * w).toFixed(2) + "px " + (Math.sin(a) * w).toFixed(2) + "px 0 " + color);
      }
    }
    if (st.shadow && st.shadow.enabled) {
      parts.push("0 " + (4 * scale).toFixed(2) + "px " + (12 * scale).toFixed(2) + "px rgba(0,0,0,0.75)");
    }
    return parts.length ? parts.join(", ") : "none";
  }

  function onSubtitleStateChanged() {
    if (activeTab !== "subtitles") return;
    paintSubtitleIndicator();
    paintSubtitlePreview();
  }

  function scheduleSubtitleSend() {
    subPending = true;
    if (subSendTimer) clearTimeout(subSendTimer);
    subSendTimer = setTimeout(function () {
      subSendTimer = null;
      subPending = false;
      cmd("set_subtitle", { subtitle: cloneSubtitle(subDraft) });
    }, 120);
  }

  function subEdited() {
    state.subtitle = cloneSubtitle(subDraft);
    paintSubtitleControls();
    paintSubtitlePreview();
    paintSubtitleIndicator();
    renderNavState();
    scheduleSubtitleSend();
  }

  function subtitleColorRow(id, customId, label, swatches, current) {
    var hex = (current || "#FFFFFF").toLowerCase();
    var sw = swatches.map(function (c) {
      return '<button type="button" class="cc-color-swatch' + (hex === c.toLowerCase() ? " active" : "") +
        '" data-subcolor="' + c + '" style="background:' + c + '" title="' + c + '"></button>';
    }).join("");
    return '<div class="cc-field"><label>' + label + '</label>' +
      '<div class="cc-color-row" id="' + id + '">' + sw +
      '<label class="cc-custom-color"><input type="color" id="' + customId + '" value="' + hex +
      '"><span>Custom</span></label></div></div>';
  }

  function segButtons(attr, pairs, current) {
    return pairs.map(function (p) {
      return '<button type="button" class="cc-btn' + (String(current) === String(p[0]) ? " active" : "") +
        '" data-' + attr + '="' + p[0] + '">' + p[1] + "</button>";
    }).join("");
  }

  function subSlider(id, label, min, max, step, value, valId, valText) {
    return '<div class="cc-field"><label>' + label + '</label>' +
      '<div class="cc-size-row"><input type="range" class="cc-size-slider" id="' + id +
      '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '">' +
      '<span class="cc-size-pct" id="' + valId + '">' + valText + "</span></div></div>";
  }

  function renderSubtitles() {
    var st = stateSubtitle();
    subDraft = cloneSubtitle(st);

    var fontOptions = Object.keys(FONT_NAMES).map(function (key) {
      var fam = FONTS[key];
      var style = (fam && key !== "default" && key !== "sans" && key !== "serif")
        ? ' style="font-family:' + (fam.match(/^"([^"]+)"/) || [])[1] + '"'
        : "";
      return '<option value="' + key + '"' + style + (st.font === key ? " selected" : "") + ">" +
        FONT_NAMES[key] + "</option>";
    }).join("");

    var html =
      '<div class="cc-sub-status">' +
        '<span class="cc-sub-status__conn" id="subConn"><span class="cc-dot" id="subDot"></span><span id="subConnText">Overlay not connected</span></span>' +
        '<span class="cc-sub-status__ind" id="subIndicator">Caption 1 of 1</span>' +
      "</div>" +
      '<div class="cc-field"><div class="cc-sub-preview" id="subPreview">' +
        '<div class="cc-sub-preview__scene" aria-hidden="true"></div>' +
        '<div class="cc-sub-preview__stage" id="subPvStage" data-valign="bottom" data-bg="box">' +
          '<div class="cc-sub-preview__wrap" id="subPvWrap">' +
            '<div class="cc-sub-preview__box" id="subPvBox">' +
              '<div class="cc-sub-preview__meta" id="subPvMeta" hidden></div>' +
              '<div class="cc-sub-preview__text" id="subPvText"></div>' +
            "</div>" +
          "</div>" +
        "</div>" +
        '<div class="cc-sub-preview__probe" id="subPvProbe" aria-hidden="true"></div>' +
        '<div class="cc-sub-preview__tag">Preview over sample video</div>' +
      "</div></div>" +
      '<div class="cc-warn" id="subOfflineWarn" style="display:none">' +
        "No captions display connected. Open /display/" + esc(ROOM_CODE) +
        "?mode=captions (or the old /display/subtitle?room=" + esc(ROOM_CODE) +
        " alias) as a Browser source in OBS or vMix.</div>" +
      '<button type="button" class="cc-btn cc-btn--danger cc-btn--block" id="subHideBtn">Hide caption</button>' +
      '<div class="cc-field" style="margin-top:14px"><label>Font</label>' +
        '<select class="cc-input" id="subFont">' + fontOptions + "</select></div>" +
      '<div class="cc-field"><label>Text size</label>' +
        '<div class="cc-sub-steprow">' +
          '<button type="button" class="cc-btn cc-sub-step" id="subSizeMinus" aria-label="Smaller text">−</button>' +
          '<input type="range" class="cc-size-slider" id="subSizeSlider" min="24" max="160" step="2" value="' + st.size + '">' +
          '<button type="button" class="cc-btn cc-sub-step" id="subSizePlus" aria-label="Larger text">+</button>' +
          '<span class="cc-size-pct" id="subSizeVal">' + st.size + "</span>" +
        "</div></div>" +
      '<div class="cc-field"><label>Bold</label><div class="cc-size-seg" id="subBold">' +
        segButtons("subbold", [["1", "On"], ["0", "Off"]], st.bold ? "1" : "0") +
      "</div></div>" +
      '<div class="cc-field"><label>Horizontal alignment</label><div class="cc-size-seg" id="subAlign">' +
        segButtons("subalign", [["left", "Left"], ["center", "Center"], ["right", "Right"]], st.align) +
      "</div></div>" +
      '<div class="cc-field"><label>Vertical position</label><div class="cc-size-seg" id="subVAlign">' +
        segButtons("subvalign", [["top", "Top"], ["middle", "Middle"], ["bottom", "Bottom"]], st.vAlign) +
      "</div></div>" +
      subSlider("subWidth", "Width", 30, 100, 1, st.widthPct, "subWidthVal", st.widthPct + "%") +
      subSlider("subMarginX", "Side margin", 0, 480, 4, st.marginX, "subMarginXVal", st.marginX + " px") +
      subSlider("subMarginBottom", "Bottom margin", 0, 400, 4, st.marginBottom, "subMarginBottomVal", st.marginBottom + " px") +
      '<div class="cc-field"><label>Edge-to-edge</label>' +
        '<button type="button" class="cc-btn cc-btn--block cc-edge-btn" id="subEdge" aria-pressed="' +
        (st.widthPct === 100 && st.marginX === 0 ? "true" : "false") + '">' +
        "Edge-to-edge (100% width, 0 side margin)</button></div>" +
      subSlider("subMaxLines", "Max lines per caption", 1, 6, 1, st.maxLines, "subMaxLinesVal", st.maxLines) +
      subtitleColorRow("subTxt", "subTxtCustom", "Text colour", SUB_TEXT_SWATCHES, st.textColor) +
      '<div class="cc-field"><label>Text outline</label><div class="cc-size-seg" id="subOutline">' +
        segButtons("suboutline", [["1", "On"], ["0", "Off"]], st.outline.enabled ? "1" : "0") +
      "</div></div>" +
      subtitleColorRow("subOutlineColors", "subOutlineCustom", "Outline colour", SUB_OUTLINE_SWATCHES, st.outline.color) +
      subSlider("subOutlineWidth", "Outline width", 0, 12, 0.5, st.outline.width, "subOutlineWidthVal", st.outline.width + " px") +
      '<div class="cc-field"><label>Text shadow</label><div class="cc-size-seg" id="subShadow">' +
        segButtons("subshadow", [["1", "On"], ["0", "Off"]], st.shadow.enabled ? "1" : "0") +
      "</div></div>" +
      '<div class="cc-field"><label>Show Bible reference (scripture)</label><div class="cc-size-seg" id="subShowRef">' +
        segButtons("subshowref", [["1", "Show"], ["0", "Hide"]], st.showReference ? "1" : "0") +
      "</div></div>" +
      '<div class="cc-field"><label>Show song title (songs)</label><div class="cc-size-seg" id="subShowTitle">' +
        segButtons("subshowtitle", [["1", "Show"], ["0", "Hide"]], st.showTitle ? "1" : "0") +
      "</div></div>" +
      '<div class="cc-field"><label>Text background</label><div class="cc-size-seg" id="subBgMode">' +
        segButtons("subbgmode", [["none", "None"], ["box", "Box"], ["bar", "Full bar"]], st.background.mode) +
      "</div></div>" +
      subtitleColorRow("subBgColors", "subBgCustom", "Background colour", SUB_BG_SWATCHES, st.background.color) +
      subSlider("subBgOpacity", "Background opacity", 0, 100, 1, Math.round(st.background.opacity * 100),
        "subBgOpacityVal", Math.round(st.background.opacity * 100) + "%") +
      '<div class="cc-field"><label>Animation</label><div class="cc-size-seg" id="subAnim">' +
        segButtons("subanim", [["none", "None"], ["fade", "Fade"], ["slideUp", "Slide up"]], st.animation.type) +
      "</div></div>" +
      subSlider("subSpeed", "Animation speed", 100, 1200, 50, st.animation.speedMs, "subSpeedVal", st.animation.speedMs + " ms") +
      '<div class="cc-empty">Changes apply live and save automatically.</div>';
    paintPanel(html);

    // Neutralise any stale edit timer from a previous build of this panel.
    subPending = false;
    if (subSendTimer) { clearTimeout(subSendTimer); subSendTimer = null; }

    function wireSeg(id, attr, apply) {
      el(id).querySelectorAll("[" + attr + "]").forEach(function (b) {
        b.onclick = function () {
          apply(b.getAttribute(attr));
          subEdited();
        };
      });
    }

    function wireColorRow(id, customId, apply) {
      el(id).querySelectorAll("[data-subcolor]").forEach(function (b) {
        b.onclick = function () {
          apply(b.getAttribute("data-subcolor").toLowerCase());
          subEdited();
        };
      });
      el(customId).oninput = function () {
        apply(el(customId).value.toLowerCase());
        subEdited();
      };
    }

    el("subFont").onchange = function () { subDraft.font = el("subFont").value; subEdited(); };
    el("subSizeSlider").oninput = function () {
      subDraft.size = parseInt(el("subSizeSlider").value, 10);
      subEdited();
    };
    el("subSizeMinus").onclick = function () {
      subDraft.size = Math.max(24, (subDraft.size || 24) - 2);
      subEdited();
    };
    el("subSizePlus").onclick = function () {
      subDraft.size = Math.min(160, (subDraft.size || 24) + 2);
      subEdited();
    };
    wireSeg("subBold", "data-subbold", function (v) { subDraft.bold = v === "1"; });
    wireSeg("subAlign", "data-subalign", function (v) { subDraft.align = v; });
    wireSeg("subVAlign", "data-subvalign", function (v) { subDraft.vAlign = v; });

    el("subWidth").oninput = function () { subDraft.widthPct = parseInt(el("subWidth").value, 10); subEdited(); };
    el("subMarginX").oninput = function () { subDraft.marginX = parseInt(el("subMarginX").value, 10); subEdited(); };
    el("subMarginBottom").oninput = function () { subDraft.marginBottom = parseInt(el("subMarginBottom").value, 10); subEdited(); };
    el("subEdge").onclick = function () {
      subDraft.widthPct = 100;
      subDraft.marginX = 0;
      subEdited();
    };
    el("subMaxLines").oninput = function () { subDraft.maxLines = parseInt(el("subMaxLines").value, 10); subEdited(); };

    wireColorRow("subTxt", "subTxtCustom", function (v) { subDraft.textColor = v; });
    wireSeg("subOutline", "data-suboutline", function (v) { subDraft.outline.enabled = v === "1"; });
    wireColorRow("subOutlineColors", "subOutlineCustom", function (v) { subDraft.outline.color = v; });
    el("subOutlineWidth").oninput = function () {
      subDraft.outline.width = parseFloat(el("subOutlineWidth").value);
      subEdited();
    };
    wireSeg("subShadow", "data-subshadow", function (v) { subDraft.shadow.enabled = v === "1"; });
    wireSeg("subShowRef", "data-subshowref", function (v) { subDraft.showReference = v === "1"; });
    wireSeg("subShowTitle", "data-subshowtitle", function (v) { subDraft.showTitle = v === "1"; });
    wireSeg("subBgMode", "data-subbgmode", function (v) { subDraft.background.mode = v; });
    wireColorRow("subBgColors", "subBgCustom", function (v) { subDraft.background.color = v; });
    el("subBgOpacity").oninput = function () {
      subDraft.background.opacity = parseInt(el("subBgOpacity").value, 10) / 100;
      subEdited();
    };
    wireSeg("subAnim", "data-subanim", function (v) { subDraft.animation.type = v; });
    el("subSpeed").oninput = function () {
      subDraft.animation.speedMs = parseInt(el("subSpeed").value, 10);
      subEdited();
    };

    el("subHideBtn").onclick = function () {
      var next = !(state && state.subtitleHidden);
      cmd("hide_subtitle", { hidden: next });
    };

    paintSubtitleControls();
    paintSubtitlePreview();
    paintSubtitleIndicator();
  }

  function setSubText(id, text) {
    var node = el(id);
    if (node) node.textContent = text;
  }

  function paintSubtitleControls() {
    if (activeTab !== "subtitles" || !el("subFont")) return;
    var st = subDraft || stateSubtitle();
    function setVal(id, value) {
      var n = el(id);
      if (n && String(n.value) !== String(value)) n.value = value;
    }
    setVal("subFont", st.font);
    setVal("subSizeSlider", st.size);
    setSubText("subSizeVal", String(st.size));
    setVal("subWidth", st.widthPct);
    setSubText("subWidthVal", st.widthPct + "%");
    setVal("subMarginX", st.marginX);
    setSubText("subMarginXVal", st.marginX + " px");
    setVal("subMarginBottom", st.marginBottom);
    setSubText("subMarginBottomVal", st.marginBottom + " px");
    setVal("subMaxLines", st.maxLines);
    setSubText("subMaxLinesVal", String(st.maxLines));
    setVal("subTxtCustom", st.textColor);
    setVal("subOutlineCustom", st.outline.color);
    setVal("subOutlineWidth", st.outline.width);
    setSubText("subOutlineWidthVal", st.outline.width + " px");
    setVal("subBgCustom", st.background.color);
    setVal("subBgOpacity", Math.round(st.background.opacity * 100));
    setSubText("subBgOpacityVal", Math.round(st.background.opacity * 100) + "%");
    setVal("subSpeed", st.animation.speedMs);
    setSubText("subSpeedVal", st.animation.speedMs + " ms");

    function paintSeg(id, attr, current) {
      var node = el(id);
      if (!node) return;
      node.querySelectorAll("[" + attr + "]").forEach(function (b) {
        b.classList.toggle("active", b.getAttribute(attr) === String(current));
      });
    }
    paintSeg("subBold", "data-subbold", st.bold ? "1" : "0");
    paintSeg("subAlign", "data-subalign", st.align);
    paintSeg("subVAlign", "data-subvalign", st.vAlign);
    var edge = el("subEdge");
    if (edge) {
      var edgeOn = st.widthPct === 100 && st.marginX === 0;
      edge.classList.toggle("active", edgeOn);
      edge.setAttribute("aria-pressed", edgeOn ? "true" : "false");
    }
    paintSeg("subOutline", "data-suboutline", st.outline.enabled ? "1" : "0");
    paintSeg("subShadow", "data-subshadow", st.shadow.enabled ? "1" : "0");
    paintSeg("subShowRef", "data-subshowref", st.showReference ? "1" : "0");
    paintSeg("subShowTitle", "data-subshowtitle", st.showTitle ? "1" : "0");
    paintSeg("subBgMode", "data-subbgmode", st.background.mode);
    paintSeg("subAnim", "data-subanim", st.animation.type);

    [["subTxt", st.textColor], ["subOutlineColors", st.outline.color], ["subBgColors", st.background.color]]
      .forEach(function (pair) {
        var node = el(pair[0]);
        if (!node) return;
        node.querySelectorAll("[data-subcolor]").forEach(function (b) {
          b.classList.toggle("active", b.getAttribute("data-subcolor").toLowerCase() === pair[1].toLowerCase());
        });
      });
  }

  function paintSubtitleIndicator() {
    if (activeTab !== "subtitles" || !el("subIndicator")) return;
    var connected = !!(state && state.subtitleConnected);
    var dot = el("subDot");
    if (dot) dot.classList.toggle("on", connected);
    setSubText("subConnText", connected ? "Overlay connected" : "Overlay not connected");
    var warn = el("subOfflineWarn");
    if (warn) warn.style.display = connected ? "none" : "";
    var hideBtn = el("subHideBtn");
    var hidden = !!(state && state.subtitleHidden);
    if (hideBtn) hideBtn.textContent = hidden ? "Show caption" : "Hide caption";
    var ind = el("subIndicator");
    if (ind) {
      if (hidden) {
        ind.textContent = "Caption hidden";
      } else if (!subtitleHasSource()) {
        ind.textContent = "No caption on this slide";
      } else {
        var page = (state && state.subtitlePage) || 0;
        var count = Math.max(1, (state && state.subtitlePageCount) || 1);
        ind.textContent = "Caption " + (page + 1) + " of " + count;
      }
    }
  }

  function paintSubtitlePreview() {
    if (activeTab !== "subtitles" || !el("subPreview")) return;
    var pv = el("subPreview");
    var stage = el("subPvStage"), wrap = el("subPvWrap"), box = el("subPvBox");
    var metaEl = el("subPvMeta"), textEl = el("subPvText"), probe = el("subPvProbe");
    if (!stage || !wrap || !box || !textEl) return;
    var st = cloneSubtitle(subDraft || stateSubtitle());
    var sample = subtitleSample();

    var w = pv.clientWidth || 320;
    var h = pv.clientHeight || Math.round(w * 9 / 16);
    var scale = Math.min(w / 1920, h / 1080);
    if (!(scale > 0)) scale = w / 1920 || 0.18;
    var fam = FONTS[st.font] || FONTS.default;
    var shadow = subShadowFor(st, scale);

    stage.style.display = "flex";
    stage.style.flexDirection = "column";
    stage.style.alignItems = "center";
    stage.style.justifyContent = st.vAlign === "top" ? "flex-start" :
      (st.vAlign === "middle" ? "center" : "flex-end");
    stage.style.paddingBottom = st.vAlign === "bottom" ? (st.marginBottom * scale) + "px" : "0px";

    var maxW = Math.max(0, w - 2 * st.marginX * scale);
    var wrapW = Math.max(1, Math.min(w * (st.widthPct / 100), maxW));
    wrap.style.width = wrapW + "px";
    wrap.style.textAlign = st.align;

    var mode = st.background.mode;
    var padV = (mode === "bar" ? 12 : (mode === "box" ? 10 : 0)) * scale;
    var padH = (mode === "box" || mode === "bar") ? 24 * scale : 0;
    var bg = mode === "none" ? "transparent" : subRgba(st.background.color, st.background.opacity);

    box.style.display = mode === "box" ? "inline-block" : "block";
    box.style.width = mode === "box" ? "auto" : "100%";
    box.style.maxWidth = "100%";
    box.style.boxSizing = "border-box";
    box.style.padding = padV + "px " + padH + "px";
    box.style.background = bg;
    box.style.borderRadius = (mode === "box" ? 10 * scale : 0) + "px";
    box.style.textAlign = st.align;
    box.style.color = st.textColor;

    var metaText = "";
    if (sample.source === "scripture" && st.showReference) metaText = sample.meta.reference || "";
    else if ((sample.source === "song" || sample.source === "announcement") && st.showTitle) {
      metaText = sample.meta.title || "";
    }
    if (metaText) {
      metaEl.textContent = metaText;
      metaEl.hidden = false;
    } else {
      metaEl.textContent = "";
      metaEl.hidden = true;
    }
    metaEl.style.fontFamily = fam;
    metaEl.style.fontSize = (st.size * scale * 0.42) + "px";
    metaEl.style.fontWeight = st.bold ? "700" : "400";
    metaEl.style.lineHeight = "1.2";
    metaEl.style.letterSpacing = "0.06em";
    metaEl.style.textTransform = "uppercase";
    metaEl.style.marginBottom = (6 * scale) + "px";
    metaEl.style.color = st.textColor;
    metaEl.style.textShadow = shadow;

    var fontSize = st.size * scale;
    [textEl, probe].forEach(function (node) {
      node.style.fontFamily = fam;
      node.style.fontSize = fontSize + "px";
      node.style.fontWeight = st.bold ? "700" : "400";
      node.style.lineHeight = "1.25";
      node.style.letterSpacing = "0.005em";
      node.style.whiteSpace = "pre";
      node.style.color = st.textColor;
      node.style.textShadow = shadow;
    });
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.left = "-99999px";
    probe.style.top = "0";
    probe.style.width = "auto";
    probe.style.textAlign = "left";

    var avail = Math.max(20, wrapW - 2 * padH);
    var fitsLine = function (line) {
      probe.textContent = line;
      return probe.getBoundingClientRect().width <= avail + 0.5;
    };
    var pages = [sample.text];
    if (window.SubtitlePaginate) {
      var maxLines = typeof window.SubtitlePaginate.fitMaxLines === "function"
        ? window.SubtitlePaginate.fitMaxLines(st, !!metaText, 1080)
        : st.maxLines;
      pages = window.SubtitlePaginate.paginate(sample.text, { maxLines: maxLines, fitsLine: fitsLine });
    }
    var idx = Math.max(0, Math.min((state && state.subtitlePage) || 0, pages.length - 1));
    // Hidden captions show nothing over the sample video, exactly like the
    // overlay when Hide is active.
    var hidden = !!(state && state.subtitleHidden);
    textEl.textContent = hidden ? "" : (pages[idx] || "");
    if (hidden) {
      metaEl.textContent = "";
      metaEl.hidden = true;
    }
    box.style.display = hidden ? "none" : (mode === "box" ? "inline-block" : "block");
  }

  // --- Tab switching ---
  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll(".cc-tab").forEach(function (t) {
      t.classList.toggle("active", t.dataset.tab === tab);
    });
    renderTab();
    // New tab starts at the top; re-renders within it keep their scroll.
    panel.scrollTop = 0;
  }

  document.querySelectorAll(".cc-tab").forEach(function (t) {
    t.onclick = function () { switchTab(t.dataset.tab); };
  });

  // --- Full / Captions switch ---
  document.querySelectorAll("[data-display-mode]").forEach(function (btn) {
    btn.onclick = function () {
      var mode = btn.getAttribute("data-display-mode");
      if (!state) return;
      state.displayMode = mode;
      renderDisplayMode();
      cmd("set_display_mode", { mode: mode });
    };
  });

  // --- Nav button handlers ---
  prevBtn.onclick = function () { cmd("prev"); };
  nextBtn.onclick = function () { cmd("next"); };
  blankBtn.onclick = function () {
    var willBlank = !(state && state.blank);
    cmd("blank", { blank: willBlank });
  };

  // Queue navigation (service order) — server is authoritative at the edges.
  qPrevBtn.onclick = function () { cmd("prev_item"); };
  qNextBtn.onclick = function () { cmd("next_item"); };
  cdBtn.onclick = openCountdownModal;

  // Slide strip clicks (section/slide jump)
  slideStrip.addEventListener("click", function (e) {
    var chip = e.target.closest("[data-slide]");
    if (chip) { cmd("goto_slide", { slideIndex: parseInt(chip.dataset.slide) }); }
  });

  // --- Collapsible live preview ---
  // The wall is the real confidence monitor; the phone's 16:9 canvas just
  // eats thumb-reach. Tap the preview box to collapse it to a status line.
  var PREVIEW_KEY = "churchcast.preview.collapsed";

  function setPreviewCollapsed(collapsed) {
    el("previewBox").classList.toggle("collapsed", collapsed);
    try { localStorage.setItem(PREVIEW_KEY, collapsed ? "1" : "0"); } catch (e) {}
  }

  function renderPeek() {
    var box = el("previewBox");
    if (!box || !box.classList.contains("collapsed")) return;
    var txt;
    if (!state) txt = "Connecting…";
    else if (state.blank) txt = "Blanked";
    else if (!state.contentType) txt = "No content";
    else txt = liveTitle.textContent || "—";
    if (state && state.slideCount > 1) {
      txt += " · " + ((state.slideIndex || 0) + 1) + "/" + state.slideCount;
    }
    el("previewPeekText").textContent = txt;
    el("peekDot").classList.toggle("live", statusDot.classList.contains("live"));
  }

  el("previewBox").addEventListener("click", function () {
    setPreviewCollapsed(!el("previewBox").classList.contains("collapsed"));
    renderPeek();
  });
  try {
    if (localStorage.getItem(PREVIEW_KEY) === "1") setPreviewCollapsed(true);
  } catch (e) {}

  // --- Quick Find overlay ---
  // One input across songs, scripture, announcements, images and the queue,
  // so mid-service lookups never mean leaving the Queue tab.
  var findOpen = false;
  var findSel = 0;
  var findRows = [];
  var findTimer = null;
  var findToken = 0;

  function openFind() {
    if (findOpen) return;
    findOpen = true;
    el("findRoot").hidden = false;
    el("findInput").value = "";
    // The queue may have changed since the last paint (other controller).
    api("/api/rooms/" + ROOM_CODE + "/queue").then(function (res) {
      queue = res.items || [];
      if (findOpen && !el("findInput").value.trim()) paintFindRecents();
    });
    paintFindRecents();
    el("findInput").focus();
  }

  function closeFind() {
    if (!findOpen) return;
    findOpen = false;
    findToken++;
    el("findRoot").hidden = true;
    if (findTimer) { clearTimeout(findTimer); findTimer = null; }
  }

  function findRowHtml(r, i) {
    var kind = { scripture: "Scripture", song: "Song", announcement: "Announcement", image: "Image", queue: "In queue" }[r.kind] || r.kind;
    var title = r.kind === "queue" ? ("▶ " + r.title) : r.title;
    // Queue rows are already in the queue, no +Q.
    var add = r.kind === "queue" ? "" :
      '<button class="cc-find__add" data-find-add="' + i + '" title="Add to queue">+Q</button>';
    return '<div class="cc-find__row' + (i === findSel ? " sel" : "") + '" data-find-idx="' + i + '">' +
      '<button class="cc-find__row-main" data-find-go="' + i + '">' +
        '<span class="cc-find__row-kind">' + esc(kind) + '</span>' +
        '<span class="cc-find__row-title">' + esc(title) + '</span>' +
        (r.sub ? '<span class="cc-find__row-sub">' + esc(r.sub) + '</span>' : "") +
      '</button>' + add +
    '</div>';
  }

  function paintFindRecents() {
    findRows = [];
    findSel = 0;
    var html = "";
    var recent = BiblePicker.getRecent();
    if (recent.length) {
      html += '<div class="cc-find__section">Recent scripture</div>';
      for (var i = 0; i < recent.length; i++) {
        findRows.push({ kind: "scripture", ref: recent[i].ref, title: recent[i].ref, recent: recent[i] });
        html += findRowHtml(findRows[i], i);
      }
    }
    html += '<div class="cc-find__empty">Type to search songs, scripture, announcements, images, and this service queue.</div>';
    html += '<div class="cc-find__hint">Enter present · ↑↓ choose · Esc close</div>';
    el("findResults").innerHTML = html;
    bindFindRows();
  }

  function paintFindResults(q, script, songs, anns, imgs) {
    findRows = [];
    findSel = 0;
    var html = "";

    if (script) {
      findRows.push(script);
      html += findRowHtml(script, 0);
    }

    var qMatches = [];
    var ql = q.toLowerCase();
    for (var i = 0; i < queue.length; i++) {
      if (String(queueItemLabel(queue[i])).toLowerCase().indexOf(ql) !== -1) {
        qMatches.push({ kind: "queue", index: i, title: queueItemLabel(queue[i]), sub: queue[i].item_type });
      }
      if (qMatches.length >= 4) break;
    }
    for (var qi = 0; qi < qMatches.length; qi++) {
      html += findRowHtml(qMatches[qi], findRows.length);
      findRows.push(qMatches[qi]);
    }

    var addRows = function (rows) {
      for (var i = 0; i < rows.length; i++) {
        html += findRowHtml(rows[i], findRows.length);
        findRows.push(rows[i]);
      }
    };
    addRows(((songs && songs.songs) || []).slice(0, 6).map(function (s) {
      return { kind: "song", id: s.id, title: s.title, sub: s.author || "Song" };
    }));
    addRows(((anns && anns.announcements) || []).slice(0, 4).map(function (a) {
      return { kind: "announcement", id: a.id, title: a.title, sub: (a.body || "").substring(0, 60) };
    }));
    addRows(((imgs && imgs.images) || []).slice(0, 4).map(function (im) {
      return { kind: "image", id: im.id, title: im.title || "Image" };
    }));

    if (!findRows.length) {
      html = '<div class="cc-find__empty">No matches for “' + esc(q) + '”.</div>' +
        '<div class="cc-find__hint">Esc close</div>';
    }
    el("findResults").innerHTML = html;
    bindFindRows();
  }

  function bindFindRows() {
    el("findResults").querySelectorAll("[data-find-go]").forEach(function (b) {
      b.onclick = function () { findActivate(parseInt(b.dataset.findGo)); };
    });
    el("findResults").querySelectorAll("[data-find-add]").forEach(function (b) {
      b.onclick = function (e) {
        e.stopPropagation();
        findQueue(parseInt(b.dataset.findAdd));
      };
    });
  }

  function findActivate(i) {
    var r = findRows[i];
    if (!r) return;
    closeFind();
    if (r.kind === "scripture") {
      if (r.recent) {
        BiblePicker.pushRecent(r.recent);
        cmd("present_scripture", { reference: r.recent.ref });
      } else {
        cmd("present_scripture", { reference: r.ref });
        if (r.book) {
          sc.book = r.book; sc.chapter = r.chapter; sc.verse = r.verse || null;
          pushRecent();
        }
      }
    } else if (r.kind === "song") cmd("present_song", { id: r.id });
    else if (r.kind === "announcement") cmd("present_announcement", { id: r.id });
    else if (r.kind === "image") cmd("present_image", { id: r.id });
    else if (r.kind === "queue") cmd("goto_queue", { index: r.index });
  }

  function findQueue(i) {
    var r = findRows[i];
    if (!r) return;
    if (r.kind === "song") {
      api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
        action: "add", item_type: "song", ref_id: r.id, data: { title: r.title }
      }).then(function () { showToast("Added to queue"); });
    } else if (r.kind === "scripture") {
      var ref = r.ref || (r.recent && r.recent.ref);
      if (!ref) return;
      api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
        action: "add", item_type: "scripture", data: { reference: ref }
      }).then(function () { showToast("Added " + ref + " to queue"); });
    } else if (r.kind === "announcement") {
      api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
        action: "add", item_type: "announcement", ref_id: r.id, data: { title: r.title }
      }).then(function () { showToast("Added to queue"); });
    } else if (r.kind === "image") {
      api("/api/rooms/" + ROOM_CODE + "/queue", "POST", {
        action: "add", item_type: "image", ref_id: r.id, data: { title: r.title }
      }).then(function () { showToast("Added to queue"); });
    }
  }

  function findRun() {
    var q = el("findInput").value.trim();
    var token = ++findToken;
    if (!q) { paintFindRecents(); return; }

    var jobs = [
      api("/api/songs?q=" + encodeURIComponent(q)),
      api("/api/announcements?q=" + encodeURIComponent(q)),
      api("/api/images?q=" + encodeURIComponent(q)),
    ];
    // Scripture: client-side parse when the index is warm; fall back to the
    // server parser so Find works before the picker index ever loaded.
    var scriptJob;
    if (scIndex) {
      var pr = BiblePicker.parse(q, scIndex);
      var scRef = (pr && pr.chapter)
        ? pr.book + " " + pr.chapter + (pr.verse ? ":" + pr.verse : "") : "";
      scriptJob = Promise.resolve(scRef ? {
        kind: "scripture", ref: scRef, title: scRef,
        book: pr.book, chapter: pr.chapter, verse: pr.verse || null,
      } : null);
    } else {
      scriptJob = api("/api/scripture/parse?ref=" + encodeURIComponent(q)).then(
        function (res) {
          return (res && !res.error && res.reference)
            ? { kind: "scripture", ref: res.reference, title: res.reference } : null;
        },
        function () { return null; }
      );
    }

    Promise.all([scriptJob].concat(jobs)).then(function (res) {
      if (token !== findToken || !findOpen) return;
      paintFindResults(q, res[0], res[1], res[2], res[3]);
    }).catch(function () {
      if (token !== findToken || !findOpen) return;
      paintFindResults(q, null, null, null, null);
    });
  }

  function findMove(delta) {
    if (!findRows.length) return;
    findSel = (findSel + delta + findRows.length) % findRows.length;
    var nodes = el("findResults").querySelectorAll(".cc-find__row");
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle("sel", i === findSel);
    }
    var active = nodes[findSel];
    if (active && active.scrollIntoView) active.scrollIntoView({ block: "nearest" });
  }

  el("findBtn").onclick = openFind;
  el("findClose").onclick = closeFind;
  el("findRoot").addEventListener("click", function (e) {
    if (e.target === this) closeFind();
  });
  el("findInput").addEventListener("input", function () {
    if (findTimer) clearTimeout(findTimer);
    findTimer = setTimeout(findRun, 160);
  });
  el("findInput").addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") { e.preventDefault(); findMove(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); findMove(-1); }
    else if (e.key === "Enter") { e.preventDefault(); findActivate(findSel); }
    else if (e.key === "Escape") { e.preventDefault(); closeFind(); }
  });

  // --- Hardware keyboard transport ---
  // ←/→ slides, B blank, / find, for laptop + BT-keyboard operators.
  // Never steals keys from a text field the operator is typing in.
  document.addEventListener("keydown", function (e) {
    var t = e.target;
    var typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
      t.tagName === "SELECT" || t.isContentEditable);
    if (typing) return;
    if (e.key === "/") { e.preventDefault(); openFind(); return; }
    if (findOpen) {
      // Focus can land on the body while the overlay is up.
      if (e.key === "Escape") closeFind();
      else if (e.key === "ArrowDown") { e.preventDefault(); findMove(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); findMove(-1); }
      else if (e.key === "Enter") { e.preventDefault(); findActivate(findSel); }
      return;
    }
    if (e.key === "ArrowRight") { e.preventDefault(); cmd("next"); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); cmd("prev"); }
    else if (e.key === "b" || e.key === "B") {
      cmd("blank", { blank: !(state && state.blank) });
    }
  });

  el("updateReload").onclick = function () { location.reload(); };
  el("updateDismiss").onclick = function () { el("updateBanner").hidden = true; };

  // --- Init ---
  connect();
  renderTab();
  loadTranslations();

  function esc(s) {
    if (s == null) return "";
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
})();