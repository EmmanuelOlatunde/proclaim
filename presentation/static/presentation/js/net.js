/* ============================================================
   Proclaim — Connect panel behaviour (laptop landing page only)

   Four jobs, all local:

     1. keep the address list and QR code pointing at the network the
        laptop is on *now* (a Wi-Fi switch changes the laptop's IP but
        never restarts the server),
     2. point the QR code at whichever address the operator picks,
     3. show whether a phone controller is actually connected,
     4. surface the Windows Firewall remedy if the phone cannot connect.

   Presence comes from the same process-local registry the
   RoomConsumer maintains, over a single small JSON read. The poll is
   deliberately slow (10s): this page is a setup screen, not the live
   display, and the control page's WebSocket already carries connection
   state. It stops entirely once the tab is hidden.

   The address list is repainted only when /api/network reports a
   different set, so a stable network costs one small request and no DOM
   work. The QR <img> is cache-busted on repaint, otherwise the browser
   would keep showing the code for the old address.
   ============================================================ */
(function () {
  "use strict";

  var PRESENT_INTERVAL_MS = 10000;

  var qrImage = document.getElementById("qrImage");
  var qrLabel = document.getElementById("qrLabel");
  var netDot = document.getElementById("netDot");
  var netStatusText = document.getElementById("netStatusText");
  var netNotice = document.getElementById("netNotice");
  var list = document.getElementById("netList");
  var firewallBtn = document.getElementById("firewallBtn");
  var controlRoom = document.getElementById("controlRoom");
  var controlNewTab = document.getElementById("controlNewTab");
  var copyStatus = document.getElementById("copyStatus");
  var timer = null;
  var lastAddressKey = null;

  function setStatus(connected, count) {
    if (netDot) netDot.classList.toggle("on", connected);
    if (netStatusText) {
      netStatusText.textContent = connected
        ? "Phone connected (" + count + ")"
        : "Waiting for a controller…";
    }
  }

  // The room rows render their state server-side, so a page left open while the
  // phone connects (or drops) would otherwise keep claiming the old answer.
  function paintRooms(presence) {
    var rows = document.querySelectorAll("[data-room]");
    Array.prototype.forEach.call(rows, function (row) {
      var code = row.getAttribute("data-room");
      var on = !!(presence[code] && presence[code].control);
      var label = row.querySelector(".cc-presence");
      if (!label) return;
      label.classList.toggle("cc-presence--on", on);
      label.textContent = on ? "● phone connected" : "○ no controller";
    });
  }

  // --- Address list ------------------------------------------------------

  function keyFor(primaryUrl, urls) {
    return JSON.stringify(
      [primaryUrl].concat(urls.map(function (option) { return option.url; }))
    );
  }

  // What the server already rendered, in the same shape as keyFor(). Used only
  // on the first poll so a page that is already correct does not flash.
  function renderedKey() {
    var links = list ? list.querySelectorAll("a.cc-addr__url") : [];
    var urls = Array.prototype.map.call(links, function (a) {
      return a.textContent.trim();
    });
    var primary = qrLabel ? qrLabel.textContent.trim() : "";
    return JSON.stringify([primary].concat(urls));
  }

  function buildAddress(option) {
    var li = document.createElement("li");
    li.className = "cc-addr" + (option.likely ? " cc-addr--primary" : "");

    var link = document.createElement("a");
    link.className = "cc-addr__url";
    link.href = option.url;
    link.textContent = option.url;
    li.appendChild(link);

    var label = document.createElement("span");
    label.className = "cc-addr__label";
    label.textContent = option.label || "";
    li.appendChild(label);

    if (option.note) {
      var note = document.createElement("span");
      note.className = "cc-addr__note";
      note.textContent = option.note;
      li.appendChild(note);
    }
    return li;
  }

  function buildEmpty() {
    var li = document.createElement("li");
    li.className = "cc-addr cc-addr--warn";

    var url = document.createElement("span");
    url.className = "cc-addr__url";
    url.textContent = "No network address found";
    li.appendChild(url);

    var label = document.createElement("span");
    label.className = "cc-addr__label";
    label.textContent = "Connect this laptop to Wi-Fi or a phone hotspot.";
    li.appendChild(label);
    return li;
  }

  function repaint(urls, primaryUrl) {
    if (!list) return;
    while (list.firstChild) list.removeChild(list.firstChild);
    if (!urls.length) {
      list.appendChild(buildEmpty());
    } else {
      urls.forEach(function (option) {
        list.appendChild(buildAddress(option));
      });
    }
    if (qrImage) {
      // Same URL, new network: without &v= the browser serves the cached image.
      qrImage.src = "/api/network/qr?index=0&v=" + Date.now();
      qrImage.alt = "QR code: " + primaryUrl;
    }
    if (qrLabel) qrLabel.textContent = primaryUrl;
    if (netNotice) netNotice.hidden = false;
  }

  function renderAddresses(data) {
    var urls = data.urls || [];
    var primaryUrl = data.primaryUrl || "";
    var key = keyFor(primaryUrl, urls);
    if (key === lastAddressKey) return;
    var first = lastAddressKey === null;
    lastAddressKey = key;
    if (first && key === renderedKey()) return;
    repaint(urls, primaryUrl);
  }

  // --- Live refresh ------------------------------------------------------

  function refresh() {
    fetch("/api/network", { headers: { Accept: "application/json" } })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        renderAddresses(data);
        var rooms = data.presence || {};
        var total = 0;
        Object.keys(rooms).forEach(function (code) {
          total += (rooms[code] && rooms[code].control) || 0;
        });
        setStatus(total > 0, total);
        paintRooms(rooms);
      })
      .catch(function () {
        // Offline or the server restarted: say so rather than lying.
        setStatus(false, 0);
        if (netStatusText) netStatusText.textContent = "Server unreachable — is Proclaim still running?";
      });
  }

  // Point the QR code at a specific address when the operator clicks one.
  function wireAddresses() {
    if (!list) return;
    list.addEventListener("click", function (ev) {
      var link = ev.target.closest ? ev.target.closest(".cc-addr__url") : null;
      if (!link) return;
      // Let the browser follow the link; only take over when it is one of the
      // addresses Proclaim itself advertised (never a click on plain text).
      var index = Array.prototype.indexOf.call(
        list.querySelectorAll(".cc-addr"), link.parentNode
      );
      if (index < 0 || !qrImage) return;
      ev.preventDefault();
      var url = link.textContent.trim();
      qrImage.src = "/api/network/qr?index=" + index + "&v=" + Date.now();
      if (qrLabel) qrLabel.textContent = url;
      window.location.href = url;
    });
  }

  function wireFirewall() {
    if (!firewallBtn) return;
    // ms-settings: is a local Windows protocol; it only opens that machine's
    // own firewall settings page. Nothing is changed automatically and the
    // firewall is never disabled — the operator has to allow the rule.
    firewallBtn.onclick = function () {
      window.location.href = "ms-settings:network-firewall";
    };
  }

  // --- Copy a display link, open control in its own tab -----------------

  function announce(message) {
    if (!copyStatus) return;
    // Clear first: some screen readers ignore a re-set of the same string.
    copyStatus.textContent = "";
    window.setTimeout(function () { copyStatus.textContent = message; }, 40);
  }

  // The pre-Clipboard API path, still needed for a plain LAN address (not a
  // secure context) and as a retry when the modern API refuses permission.
  function legacyCopy(text) {
    var field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.position = "fixed";
    field.style.top = "-1000px";
    field.style.opacity = "0";
    document.body.appendChild(field);
    field.select();
    var ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (err) {
      ok = false;
    }
    document.body.removeChild(field);
    return ok;
  }

  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).catch(function () {
        if (!legacyCopy(text)) throw new Error("copy failed");
      });
    }
    return legacyCopy(text)
      ? Promise.resolve()
      : Promise.reject(new Error("copy failed"));
  }

  function flashLabel(button, text) {
    if (!button.dataset.label) button.dataset.label = button.textContent.trim();
    button.textContent = text;
    button.classList.add('cc-copy--done');
    window.clearTimeout(button._copyTimer);
    button._copyTimer = window.setTimeout(function () {
      button.textContent = button.dataset.label;
      button.classList.remove('cc-copy--done');
    }, 1600);
  }

  // Delegated, so a row repainted later keeps working without rebinding.
  function wireCopy() {
    document.addEventListener("click", function (ev) {
      var button = ev.target.closest ? ev.target.closest("[data-copy]") : null;
      if (!button) return;
      var url = button.getAttribute("data-copy");
      if (!url) return;
      copyText(url).then(function () {
        flashLabel(button, "Copied");
        announce("Copied " + url);
      }).catch(function () {
        flashLabel(button, "Copy failed");
        announce("Could not copy automatically. The link is " + url);
      });
    });
  }

  // The new-tab link follows the room code field, so it opens what the
  // operator typed rather than a stale default.
  function wireControlTab() {
    if (!controlRoom || !controlNewTab) return;
    function sync() {
      var code = (controlRoom.value || "").trim() || "CHURCH1";
      controlNewTab.href = "/control?room=" + encodeURIComponent(code);
    }
    controlRoom.addEventListener("input", sync);
    sync();
  }

  function start() {
    refresh();
    timer = setInterval(refresh, PRESENT_INTERVAL_MS);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        clearInterval(timer);
        timer = null;
      } else if (!timer) {
        refresh();
        timer = setInterval(refresh, PRESENT_INTERVAL_MS);
      }
    });
  }

  wireAddresses();
  wireFirewall();
  wireCopy();
  wireControlTab();
  start();
})();
