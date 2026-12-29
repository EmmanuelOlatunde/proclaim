"""
WebSocket consumer for room state synchronization.

Network-efficient protocol
===========================

The server keeps the authoritative room state. It never retransmits
full presentation content when only the slide position changes.

Messages sent by the server:

  {"type": "state", "state": {...}}
      Full snapshot. Sent on connect, get_state, and whenever the
      presented *content itself* changes (present_song / present_scripture /
      present_image / present_announcement / present_countdown /
      goto_queue / next_item / prev_item / next_chapter / prev_chapter /
      clear / stop_countdown). The CONNECT snapshot additionally carries
      "build": the server's static-asset stamp (newest mtime of the runtime
      JS/CSS). Clients compare it with their own embedded
      <meta name="proclaim-build"> value and, on mismatch, prompt for a
      refresh — they never auto-reload (a reload mid-service is worse than
      stale code). No other message carries it.

  {"type": "slide_change", "contentType": ..., "itemId": ..., "slideIndex": n,
   "slideCount": n}
      Minimal navigation message for next / prev / goto_slide. Carries no
      content; clients already hold the content from the full snapshot.
      next / prev are strict within-item controls: at the first or last
      slide they are ignored server-side (nothing saved, nothing
      broadcast), so the operator can never walk into the next queue item
      or across a chapter boundary by accident. Crossing items is done with
      next_item / prev_item; crossing chapters with next_chapter /
      prev_chapter.

  {"type": "blank", "blank": true|false}
      Minimal blank/unblank toggle. Position is preserved server-side.

Normal operation therefore consumes only a handful of bytes per slide
change, and never re-sends a song's lyrics or an image URL.

State shape
===========
{
  "room": "CHURCH1",
  "contentType": "song" | "scripture" | "announcement" | "image" | "countdown" | null,
  "itemId": <id or null>,
  "content": { ... inline content needed to render ... },
  "slideIndex": 0,
  "slideCount": 1,
"blank": false,
   "countdown": { "endTime": <ms>, "title": "..." } | null,
"styles": { "font": "default"|"serif"|"sans",
               "size": "sm"|"md"|"lg",
               "background": {"type": "color", "value": "#05070A"} |
                              {"type": "image", "value": "/media/...",
                               "blur": "off"|"soft"|"strong"} |
                              {"type": "transparent"} |
                              {"type": "chroma", "value": "#00FF00"} },
               "textColor", "referenceColor", "bold", "lineSpacing",
               "align", "shadow"   /* optional; absent = CSS default */ },
   "translation": "world_english_bible",
   "queueIndex": -1
 }

"background.type" chooses what is painted behind the slide:

  "color"        a solid colour (the original behaviour, unchanged)
  "image"        a slide background image, optionally using a pre-blurred variant
  "transparent"  nothing at all — the page really is see-through, so the display
                 can be used as a compositing/overlay source
  "chroma"       a solid key colour, the fallback for capture paths that cannot
                 carry an alpha channel (vMix screen/window capture, OBS)

Transparency never fakes itself with a colour: see presentation.css and
README.md for exactly which elements each mode clears.

"translation" is the full-name-slug id of the active Scripture translation
(default: "king_james_version"), persisted in room state like "styles".
Changing it never re-renders the current slide; it applies from the next
present_scripture. It travels only inside the full "state" snapshot — it is
never broadcast as its own message type.

Style messages
==============

  {"type": "style_change", "styles": {...}}
      Minimal broadcast when the operator edits display appearance
      (font / text size / background). Content and position are unaffected;
      clients re-render with the new styles.
"""
import copy
import math
import time
import json
import re
import threading
from urllib.parse import parse_qs
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from asgiref.sync import sync_to_async
from .models import Room, QueueItem, Song, SongSection, Announcement, ImageItem
from .scripture import DEFAULT_TRANSLATION_ID
from .templatetags.versioned_static import build_stamp

STYLE_FONTS = ("default", "serif", "sans", "noto-sans", "noto-serif", "montserrat", "merriweather")
STYLE_SIZES = ("sm", "md", "lg")
STYLE_LINE_SPACING = ("tight", "normal", "loose")
STYLE_ALIGN = ("center", "left")
STYLE_SHADOW = ("auto", "off", "strong")
STYLE_SIZE_MIN = 0.6
STYLE_SIZE_MAX = 1.6
STYLE_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
DEFAULT_STYLES = {
    "font": "default",
    "size": "md",
    "background": {"type": "color", "value": "#05070A"},
}
# Optional overrides: when absent the CSS keeps its built-in defaults, so the
# wall looks exactly like it always has. A null/empty value sent here clears
# the override and returns to that built-in default.
OPTIONAL_STYLE_FIELDS = ("textColor", "referenceColor", "bold", "lineSpacing", "align", "shadow")

# Background kinds. "color" and "image" are the original two and behave
# exactly as before. "transparent" makes the whole page genuinely see-through
# so the display can be used as a vMix overlay source; "chroma" paints a solid
# key colour instead, which is the honest fallback when the capture path cannot
# carry an alpha channel (see README.md, "Transparent display mode").
STYLE_BACKGROUND_TYPES = ("color", "image", "transparent", "chroma")
CHROMA_DEFAULT_COLOR = "#00FF00"

# --- Subtitle Mode ---------------------------------------------------------
# The subtitle overlay is a second, independent display page
# (/display/subtitle?room=ROOM). Its settings live under state["subtitle"],
# completely separate from the projector's state["styles"], so tuning one
# never changes the other. All geometry values are design pixels at a
# 1920x1080 reference frame; the overlay scales them to its own viewport.
SUBTITLE_FONTS = STYLE_FONTS
SUBTITLE_ALIGNS = ("left", "center", "right")
SUBTITLE_VALIGNS = ("top", "middle", "bottom")
SUBTITLE_BG_MODES = ("none", "box", "bar")
SUBTITLE_ANIMATIONS = ("none", "fade", "slideUp")
SUBTITLE_SIZE_MIN = 24
SUBTITLE_SIZE_MAX = 160
SUBTITLE_WIDTH_MIN = 30
SUBTITLE_WIDTH_MAX = 100
SUBTITLE_MARGIN_X_MAX = 480
SUBTITLE_MARGIN_BOTTOM_MAX = 400
SUBTITLE_MAX_LINES_MIN = 1
SUBTITLE_MAX_LINES_MAX = 6
SUBTITLE_OUTLINE_MAX = 12
SUBTITLE_OPACITY_MIN = 0.0
SUBTITLE_OPACITY_MAX = 1.0
SUBTITLE_SPEED_MIN = 100
SUBTITLE_SPEED_MAX = 1200
DEFAULT_SUBTITLE = {
    "font": "noto-sans",
    "size": 64,
    "align": "center",
    "vAlign": "bottom",
    "widthPct": 90,
    "marginX": 60,
    "marginBottom": 60,
    "maxLines": 2,
    "textColor": "#ffffff",
    "bold": True,
    "outline": {"enabled": True, "color": "#000000", "width": 3},
    "shadow": {"enabled": True},
    "showReference": True,
    "showTitle": True,
    "background": {"mode": "box", "color": "#000000", "opacity": 0.65},
    "animation": {"type": "fade", "speedMs": 300},
}
# Changing any of these changes how text wraps, so the caption leader
# re-paginates. The old pages stay on screen until the new report arrives, then
# the server lands on the page containing the first words that were visible.
SUBTITLE_LAYOUT_KEYS = (
    "font", "size", "bold", "widthPct", "marginX", "maxLines",
    "marginBottom", "vAlign", "showReference", "showTitle",
)
# Background mode changes the box padding, which changes the usable text width.
SUBTITLE_LAYOUT_EXTRA_KEYS = ("background.mode",)
# Derived on every read, never persisted into Room.state.
SUBTITLE_TRANSIENT_KEYS = (
    "subtitleView", "subtitleConnected", "captionsOnScreen", "presentation",
)
# Internal bookkeeping persisted with the room but never shipped to clients.
# The page cache survives restarts so Prev can land on a previous slide's last
# page immediately; the anchor/pending target are only needed until the leader
# reports the new page breaks.
PUBLIC_STATE_STRIP_KEYS = (
    "subtitleCache", "subtitleAnchor", "subtitlePendingTarget",
)

DISPLAY_MODES = ("full", "captions")
DEFAULT_DISPLAY_MODE = "full"
CAPTION_PENDING_NAV_MAX = 20

# Who is currently connected to each room, so the Connect panel can tell the
# operator whether the phone is actually talking to Proclaim.
#
# Daphne runs as a single process and the channel layer is already the
# in-memory backend (settings.CHANNEL_LAYERS), so a process-local registry is
# consistent with the existing architecture — no database, no extra traffic.
# The lock guards a handful of dict operations.
_PRESENCE_LOCK = threading.Lock()
_PRESENCE = {}
# Per-display metadata: {"room": code, "role": "display"|"subtitle",
#                        "pinned": None|"full"|"captions",
#                        "client": client_id}.
# Insertion order is the leader election order. Only displays that currently
# render captions (pinned captions, or unpinned while the room mode is
# captions) can be caption-page leader.
_DISPLAY_META = {}
_META_LOCK = threading.Lock()
# Navigation pressed while the caption leader has not reported the current
# slide's page breaks yet. Deltas wait here instead of skipping pages/slides.
_NAV_LOCK = threading.Lock()
_NAV_PENDING = {}


def _valid_size(value):
    """A size is either a named preset or a number in [0.6, 1.6] rounded to a 0.05 step."""
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if value < STYLE_SIZE_MIN or value > STYLE_SIZE_MAX:
            return None
        return round(float(value) * 20) / 20
    if isinstance(value, str) and value in STYLE_SIZES:
        return value
    return None


def _presence_add(room_code, role, channel_name):
    with _PRESENCE_LOCK:
        _PRESENCE.setdefault(room_code, {"control": set(), "display": set()}).setdefault(
            role, set()
        ).add(channel_name)


def _presence_remove(room_code, role, channel_name):
    with _PRESENCE_LOCK:
        entry = _PRESENCE.get(room_code)
        if not entry:
            return
        entry.get(role, set()).discard(channel_name)
        if not any(entry.values()):
            _PRESENCE.pop(room_code, None)


def presence(room_code):
    """How many controllers / displays / subtitle overlays are connected."""
    with _PRESENCE_LOCK:
        entry = _PRESENCE.get(room_code) or {}
        return {
            "control": len(entry.get("control", ())),
            "display": len(entry.get("display", ())),
            "subtitle": len(entry.get("subtitle", ())),
        }


def rooms_with_controller():
    """Room codes that currently have at least one phone controller attached."""
    with _PRESENCE_LOCK:
        return sorted(
            code for code, entry in _PRESENCE.items() if entry.get("control")
        )


def _display_meta_add(room_code, role, channel_name, pinned, client):
    with _META_LOCK:
        _DISPLAY_META[channel_name] = {
            "room": room_code,
            "role": role,
            "pinned": pinned if pinned in DISPLAY_MODES else None,
            "client": client or channel_name,
        }


def _display_meta_remove(channel_name):
    with _META_LOCK:
        return _DISPLAY_META.pop(channel_name, None)


def _display_meta_for_room(room_code):
    with _META_LOCK:
        return [
            (channel, dict(meta))
            for channel, meta in _DISPLAY_META.items()
            if meta.get("room") == room_code
        ]


def _room_channels(room_code):
    """Every live consumer channel name in the room (all roles)."""
    with _PRESENCE_LOCK:
        entry = _PRESENCE.get(room_code) or {}
        out = []
        for role in ("control", "display", "subtitle"):
            out.extend(entry.get(role, ()))
        return out


def _display_signature(state):
    caps = _captions_displays(state)
    leader_channel, leader_meta = _caption_leader(state)
    return (
        bool(caps),
        len(caps),
        leader_channel,
        leader_meta.get("client") if leader_meta else None,
    )


def _captions_displays(state):
    """Connected displays that are currently rendering captions.

    Role "subtitle" (the legacy /ws/subtitle route) is always pinned to
    captions. Unified displays use their ?mode= pin or, when unpinned, follow
    the room's phone-selected displayMode.
    """
    mode = state.get("displayMode") or DEFAULT_DISPLAY_MODE
    out = []
    for channel, meta in _display_meta_for_room(state.get("room")):
        effective = meta.get("pinned") or mode
        if effective == "captions":
            out.append((channel, meta))
    return out


def _caption_leader(state):
    caps = _captions_displays(state)
    if not caps:
        return None, None
    return caps[0]


def _pending_nav_append(room_code, delta, limit=CAPTION_PENDING_NAV_MAX):
    with _NAV_LOCK:
        queue = _NAV_PENDING.setdefault(room_code, [])
        if len(queue) < limit:
            queue.append(delta)


def _pending_nav_pop(room_code):
    with _NAV_LOCK:
        queue = _NAV_PENDING.get(room_code)
        if not queue:
            return None
        return queue.pop(0)


def _pending_nav_clear(room_code):
    with _NAV_LOCK:
        _NAV_PENDING.pop(room_code, None)


def _pending_nav_count(room_code):
    with _NAV_LOCK:
        return len(_NAV_PENDING.get(room_code) or [])


def normalize_background(bg):
    """Validate a styles.background payload, or return None to leave it alone.

    "color" / "image" behave exactly as they always have. "transparent" takes
    no value. "chroma" takes a hex key colour and falls back to pure green
    rather than accepting anything unparseable — a bad value must never paint
    an unreadable background over the wall.
    """
    if not isinstance(bg, dict):
        return None
    btype = bg.get("type")
    if btype not in STYLE_BACKGROUND_TYPES:
        return None
    if btype == "transparent":
        return {"type": "transparent"}
    if btype == "chroma":
        value = bg.get("value")
        if not (isinstance(value, str) and STYLE_HEX_RE.match(value)):
            value = CHROMA_DEFAULT_COLOR
        return {"type": "chroma", "value": value.lower()}
    if not bg.get("value"):
        return None
    out = {"type": btype, "value": str(bg["value"])}
    if btype == "image":
        # Blur level selects which PRE-BLURRED variant the display
        # loads (no runtime CSS filter). Anything else means "off".
        blur = str(bg.get("blur") or "off").lower()
        out["blur"] = blur if blur in ("off", "soft", "strong") else "off"
    return out


def _subtitle_number(value, lo, hi, digits=0):
    """Clamp a numeric subtitle setting into its allowed range."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    v = max(lo, min(hi, float(value)))
    if digits == 0:
        return int(round(v))
    step = 10 ** (-digits)
    return round(round(v / step) * step, digits)


def _subtitle_hex(value):
    if isinstance(value, str) and STYLE_HEX_RE.match(value):
        return value.lower()
    return None


def normalize_subtitle(raw, current=None):
    """Merge a partial subtitle settings update over the current defaults.

    Invalid or out-of-range values are ignored (or clamped for numbers), so a
    bad phone payload can never make the overlay unreadable. Returns a fresh
    dict; neither argument is mutated.
    """
    out = copy.deepcopy(DEFAULT_SUBTITLE)
    if isinstance(current, dict):
        _merge_subtitle(out, current)
    if isinstance(raw, dict):
        _merge_subtitle(out, raw)
    return out


def _merge_subtitle(out, src):
    if src.get("font") in SUBTITLE_FONTS:
        out["font"] = src["font"]
    v = _subtitle_number(src.get("size"), SUBTITLE_SIZE_MIN, SUBTITLE_SIZE_MAX)
    if v is not None:
        out["size"] = v
    if src.get("align") in SUBTITLE_ALIGNS:
        out["align"] = src["align"]
    if src.get("vAlign") in SUBTITLE_VALIGNS:
        out["vAlign"] = src["vAlign"]
    v = _subtitle_number(src.get("widthPct"), SUBTITLE_WIDTH_MIN, SUBTITLE_WIDTH_MAX)
    if v is not None:
        out["widthPct"] = v
    v = _subtitle_number(src.get("marginX"), 0, SUBTITLE_MARGIN_X_MAX)
    if v is not None:
        out["marginX"] = v
    v = _subtitle_number(src.get("marginBottom"), 0, SUBTITLE_MARGIN_BOTTOM_MAX)
    if v is not None:
        out["marginBottom"] = v
    v = _subtitle_number(src.get("maxLines"), SUBTITLE_MAX_LINES_MIN, SUBTITLE_MAX_LINES_MAX)
    if v is not None:
        out["maxLines"] = v
    h = _subtitle_hex(src.get("textColor"))
    if h:
        out["textColor"] = h
    if isinstance(src.get("bold"), bool):
        out["bold"] = src["bold"]
    for key in ("showReference", "showTitle"):
        if isinstance(src.get(key), bool):
            out[key] = src[key]

    outline = src.get("outline")
    if isinstance(outline, dict):
        if isinstance(outline.get("enabled"), bool):
            out["outline"]["enabled"] = outline["enabled"]
        h = _subtitle_hex(outline.get("color"))
        if h:
            out["outline"]["color"] = h
        v = _subtitle_number(outline.get("width"), 0, SUBTITLE_OUTLINE_MAX, digits=1)
        if v is not None:
            out["outline"]["width"] = v

    shadow = src.get("shadow")
    if isinstance(shadow, dict) and isinstance(shadow.get("enabled"), bool):
        out["shadow"]["enabled"] = shadow["enabled"]

    background = src.get("background")
    if isinstance(background, dict):
        if background.get("mode") in SUBTITLE_BG_MODES:
            out["background"]["mode"] = background["mode"]
        h = _subtitle_hex(background.get("color"))
        if h:
            out["background"]["color"] = h
        v = _subtitle_number(background.get("opacity"), SUBTITLE_OPACITY_MIN,
                             SUBTITLE_OPACITY_MAX, digits=2)
        if v is not None:
            out["background"]["opacity"] = v

    animation = src.get("animation")
    if isinstance(animation, dict):
        if animation.get("type") in SUBTITLE_ANIMATIONS:
            out["animation"]["type"] = animation["type"]
        v = _subtitle_number(animation.get("speedMs"), SUBTITLE_SPEED_MIN,
                             SUBTITLE_SPEED_MAX, digits=0)
        if v is not None:
            out["animation"]["speedMs"] = v


def subtitle_slide(state):
    """The plain-text caption source for the current slide, or None.

    Songs, scripture and typed announcements produce captions. Images and
    countdowns have none, so the captions layer clears while Full still
    renders them normally.
    """
    ct = state.get("contentType")
    c = state.get("content") or {}
    if ct == "announcement":
        title = (c.get("title") or "").strip()
        body = c.get("body") or ""
        text = body if body.strip() else title
        return {
            "token": "announcement:%s:0" % (state.get("itemId") or 0),
            "source": "announcement",
            "text": text,
            "meta": {"title": title},
        }
    if ct not in ("song", "scripture"):
        return None
    slides = c.get("slides") or []
    idx = state.get("slideIndex") or 0
    if idx < 0 or idx >= len(slides):
        idx = 0
    slide = slides[idx] if slides else None
    if not slide:
        return None
    if ct == "song":
        return {
            "token": "song:%s:%s" % (state.get("itemId") or 0, idx),
            "source": "song",
            "text": slide.get("text") or "",
            "meta": {"title": c.get("title") or "", "label": slide.get("label") or ""},
        }
    if ct == "scripture":
        return {
            "token": "scripture:%s:%s" % (c.get("reference") or "", idx),
            "source": "scripture",
            "text": slide.get("text") or "",
            "meta": {"reference": slide.get("reference") or c.get("reference") or ""},
        }
    return None


def _pages_list(state):
    pages = state.get("subtitlePages")
    if not isinstance(pages, list):
        return []
    out = []
    for item in pages:
        if not isinstance(item, str):
            return []
        out.append(item)
    return out


def presentation_view(state):
    """The single revisioned snapshot every screen and controller shares.

    Contains the room mode, current slide identity, caption text/meta, the
    authoritative caption page list and cursor, hidden/blank state, and which
    connected client is the caption measurement leader.
    """
    slide = subtitle_slide(state)
    token = slide["token"] if slide else None
    pages = _pages_list(state)
    count = len(pages) if pages else max(1, int(state.get("subtitlePageCount") or 1))
    try:
        page = int(state.get("subtitlePage") or 0)
    except (TypeError, ValueError):
        page = 0
    page = max(0, min(page, count - 1))
    visible = bool(
        slide and slide["text"].strip()
        and not state.get("blank")
        and not state.get("subtitleHidden")
    )
    caps = _captions_displays(state)
    _leader_channel, leader_meta = _caption_leader(state)
    return {
        "revision": int(state.get("revision") or 0),
        "mode": state.get("displayMode") or DEFAULT_DISPLAY_MODE,
        "blank": bool(state.get("blank")),
        "hidden": bool(state.get("subtitleHidden")),
        "visible": visible,
        "slide": {
            "contentType": state.get("contentType"),
            "itemId": state.get("itemId"),
            "slideIndex": int(state.get("slideIndex") or 0),
            "slideCount": int(state.get("slideCount") or 1),
            "token": token,
            "source": slide["source"] if slide else None,
        },
        "text": slide["text"] if slide else "",
        "meta": copy.deepcopy(slide["meta"]) if slide else {},
        "page": page,
        "pageCount": count,
        "pages": list(pages),
        "pagesToken": state.get("subtitlePagesToken"),
        "pagesLayoutRev": int(state.get("subtitlePagesLayoutRev") or 0),
        "layoutRev": int(state.get("subtitleLayoutRev") or 0),
        "captionsConnected": bool(caps),
        "captionsCount": len(caps),
        "captionsOnScreen": bool(visible and caps),
        "captionLeaderId": leader_meta.get("client") if leader_meta else None,
    }


def subtitle_view(state):
    """Legacy overlay-facing shape kept for compatibility with old callers."""
    p = presentation_view(state)
    slide = subtitle_slide(state)
    return {
        "visible": p["visible"],
        "page": p["page"],
        "pageCount": p["pageCount"],
        "token": slide["token"] if slide else None,
        "source": slide["source"] if slide else None,
        "text": slide["text"] if slide else "",
        "meta": copy.deepcopy(slide["meta"]) if slide else {},
    }


def public_state(state):
    out = {
        k: v for k, v in state.items()
        if k not in SUBTITLE_TRANSIENT_KEYS and k not in PUBLIC_STATE_STRIP_KEYS
    }
    out["subtitlePages"] = _pages_list(state)
    out["presentation"] = presentation_view(state)
    out["subtitleView"] = subtitle_view(state)
    out["subtitleConnected"] = bool(_captions_displays(state))
    out["captionsOnScreen"] = out["presentation"]["captionsOnScreen"]
    return out


def bump_revision(state):
    state["revision"] = int(state.get("revision") or 0) + 1


def _pages_ready(state, slide=None):
    if slide is None:
        slide = subtitle_slide(state)
    if not slide or not slide["text"].strip():
        return False
    pages = _pages_list(state)
    return bool(
        pages
        and state.get("subtitlePagesToken") == slide["token"]
        and int(state.get("subtitlePagesLayoutRev") or 0)
        == int(state.get("subtitleLayoutRev") or 0)
    )


def _captions_on_screen(state):
    if state.get("blank") or state.get("subtitleHidden"):
        return False
    slide = subtitle_slide(state)
    if not slide or not slide["text"].strip():
        return False
    return bool(_captions_displays(state))


def _current_page_anchor(state):
    """The words at the start of the caption page currently on screen."""
    pages = _pages_list(state)
    if not pages:
        return None
    try:
        page = int(state.get("subtitlePage") or 0)
    except (TypeError, ValueError):
        page = 0
    page = max(0, min(page, len(pages) - 1))
    words = (pages[page] or "").split()
    return words or None


def _find_anchor_page(pages, anchor):
    """Which new page contains the first words that were on screen?

    Pagination preserves word order, so the old page's leading words appear
    in the concatenated new pages. Try the longest leading prefix first to
    disambiguate repeated words, falling back to shorter prefixes when a new
    break split the old first line/page.
    """
    if not anchor:
        return None
    flat = []
    for page_idx, page in enumerate(pages):
        for word in (page or "").split():
            flat.append((word, page_idx))
    if not flat:
        return None
    max_len = min(len(anchor), 12)
    for length in range(max_len, 0, -1):
        needle = anchor[:length]
        for start in range(0, len(flat) - length + 1):
            if [flat[j][0] for j in range(start, start + length)] == needle:
                return flat[start][1]
    return None


def _sync_subtitle_page_count(state):
    pages = _pages_list(state)
    if pages:
        state["subtitlePageCount"] = len(pages)
    else:
        try:
            count = max(1, int(state.get("subtitlePageCount") or 1))
        except (TypeError, ValueError):
            count = 1
        state["subtitlePageCount"] = count
    try:
        page = int(state.get("subtitlePage") or 0)
    except (TypeError, ValueError):
        page = 0
    state["subtitlePage"] = max(0, min(page, state["subtitlePageCount"] - 1))


def reset_subtitle_nav(state, target="first"):
    """Reset caption navigation after content or slide changes.

    Hidden resets to visible, matching the existing Hide/Show behaviour. When
    the target slide's pages are already in the cache under the current layout
    revision they are restored (landing on the last page for Prev); otherwise
    the leader will report them and the server applies ``target`` then.
    """
    state["subtitleHidden"] = False
    state["subtitleAnchor"] = None
    layout_rev = int(state.get("subtitleLayoutRev") or 0)
    slide = subtitle_slide(state)
    token = slide["token"] if slide else None
    cache = state.get("subtitleCache")
    if not isinstance(cache, dict):
        cache = {}
    entry = cache.get(token) if token else None
    if slide and slide["text"].strip():
        if (isinstance(entry, dict)
                and int(entry.get("layoutRev") or 0) == layout_rev
                and isinstance(entry.get("pages"), list) and entry["pages"]):
            pages = [str(p) for p in entry["pages"]]
            state["subtitlePages"] = pages
            state["subtitlePagesToken"] = token
            state["subtitlePagesLayoutRev"] = layout_rev
            state["subtitlePageCount"] = len(pages)
            state["subtitlePage"] = 0 if target != "last" else len(pages) - 1
            state["subtitlePendingTarget"] = None
        else:
            state["subtitlePages"] = []
            state["subtitlePagesToken"] = None
            state["subtitlePagesLayoutRev"] = layout_rev
            state["subtitlePageCount"] = 1
            state["subtitlePage"] = 0
            state["subtitlePendingTarget"] = "last" if target == "last" else "first"
    else:
        state["subtitlePages"] = []
        state["subtitlePagesToken"] = None
        state["subtitlePagesLayoutRev"] = layout_rev
        state["subtitlePageCount"] = 1
        state["subtitlePage"] = 0
        state["subtitlePendingTarget"] = None


class RoomConsumer(AsyncJsonWebsocketConsumer):
    def __init__(self, *args, **kwargs):
        # The controller connects on a separate route (/ws/control/<room>/) so
        # the Connect panel can show "phone connected". Displays keep using
        # /ws/room/<room>/; the legacy /ws/subtitle/<room>/ route is an alias
        # for a display pinned to captions. Every route joins the same room
        # group and receives the same revisioned snapshot.
        self.role = kwargs.pop("role", "display")
        super().__init__(*args, **kwargs)

    async def connect(self):
        self.room_code = self.scope["url_route"]["kwargs"]["room_code"]
        self.group = f"room_{self.room_code}"
        params = parse_qs((self.scope.get("query_string") or b"").decode("utf-8", "ignore"))
        client = (params.get("client") or [None])[0]
        mode = (params.get("mode") or [None])[0]
        pinned = None
        if self.role == "subtitle":
            pinned = "captions"
        elif self.role == "display" and mode in DISPLAY_MODES:
            pinned = mode
        self.client_id = client or self.channel_name

        existing = _room_channels(self.room_code)
        state_before = await self.get_room_state()
        had_display = self.role in ("display", "subtitle")
        sig_before = _display_signature(state_before) if had_display else None

        await self.channel_layer.group_add(self.group, self.channel_name)
        await self.accept()
        _presence_add(self.room_code, self.role, self.channel_name)
        if had_display:
            _display_meta_add(self.room_code, self.role, self.channel_name, pinned, self.client_id)

        state = await self.get_room_state()
        sig_changed = had_display and _display_signature(state) != sig_before
        if sig_changed:
            bump_revision(state)
            await self.save_room_state(state)

        await self.send_json(self._state_payload(state, include_build=True))

        # Existing screens/controllers need the new captions connection and
        # leader identity. The joining client already got the same snapshot in
        # its state message above, so this is delivered to the others only,
        # and only when the captions presence/leader actually changed.
        if had_display and existing and sig_changed:
            p = presentation_view(state)
            payload = {
                "type": "presentation",
                "presentation": p,
                "revision": p["revision"],
            }
            for channel in existing:
                if channel != self.channel_name:
                    await self.channel_layer.send(
                        channel, {"type": "room.message", "payload": payload}
                    )

    async def disconnect(self, close_code):
        had_display = self.role in ("display", "subtitle")
        old_sig = None
        if had_display:
            try:
                state_before = await self.get_room_state()
                old_sig = _display_signature(state_before)
            except Exception:
                old_sig = None

        _presence_remove(self.room_code, self.role, self.channel_name)
        if had_display:
            _display_meta_remove(self.channel_name)
        await self.channel_layer.group_discard(self.group, self.channel_name)

        if not had_display:
            return
        try:
            state_after = await self.get_room_state()
        except Exception:
            return
        new_sig = _display_signature(state_after)
        remaining = _room_channels(self.room_code)
        if new_sig != old_sig:
            bump_revision(state_after)
            await self.save_room_state(state_after)
        if remaining and new_sig != old_sig:
            p = presentation_view(state_after)
            payload = {
                "type": "presentation",
                "presentation": p,
                "revision": p["revision"],
            }
            for channel in remaining:
                if channel != self.channel_name:
                    await self.channel_layer.send(
                        channel, {"type": "room.message", "payload": payload}
                    )

    async def receive_json(self, data):
        msg_type = data.get("type")
        if msg_type == "get_state":
            state = await self.get_room_state()
            await self.send_json(self._state_payload(state))
        elif msg_type == "subtitle_pages":
            await self.handle_subtitle_pages(data)
        elif msg_type == "command":
            await self.handle_command(data.get("command", {}))

    def _state_payload(self, state, include_build=False):
        pub = public_state(state)
        payload = {
            "type": "state",
            "state": pub,
            "presentation": pub["presentation"],
            "revision": pub["presentation"]["revision"],
        }
        if include_build:
            payload["build"] = build_stamp()
        return payload

    async def _apply_caption_delta(self, state, delta, allow_queue=True):
        """Apply one Next/Prev under caption-first rules.

        Returns (kind, slide_changed) where kind is page / slide / queued / noop.
        """
        if not _pages_ready(state):
            if allow_queue:
                _pending_nav_append(self.room_code, delta)
                return "queued", False
            return "queued", False
        pages = _pages_list(state)
        count = max(1, len(pages))
        try:
            page = int(state.get("subtitlePage") or 0)
        except (TypeError, ValueError):
            page = 0
        page = max(0, min(page, count - 1))
        if delta > 0 and page < count - 1:
            state["subtitlePage"] = page + 1
            return "page", False
        if delta < 0 and page > 0:
            state["subtitlePage"] = page - 1
            return "page", False
        target = "last" if delta < 0 else "first"
        if await self._step(state, delta):
            reset_subtitle_nav(state, target)
            return "slide", True
        return "noop", False

    async def handle_subtitle_pages(self, data):
        """The elected caption leader reports the current slide's pages."""
        if self.role not in ("display", "subtitle"):
            return
        state = await self.get_room_state()
        leader_channel, _ = _caption_leader(state)
        if leader_channel != self.channel_name:
            return
        slide = subtitle_slide(state)
        if not slide or data.get("token") != slide["token"]:
            return
        layout_rev = int(state.get("subtitleLayoutRev") or 0)
        raw_layout = data.get("layoutRev")
        if raw_layout is None:
            # Legacy /ws/subtitle clients only sent token + count.
            sent_layout_rev = layout_rev
        else:
            try:
                sent_layout_rev = int(raw_layout)
            except (TypeError, ValueError):
                return
        if sent_layout_rev != layout_rev:
            return

        raw_pages = data.get("pages")
        if raw_pages is None and "count" in data:
            try:
                count = int(data.get("count"))
            except (TypeError, ValueError):
                return
            if count < 1 or count > 500:
                return
            words = (slide["text"] or "").split()
            pages = []
            if count == 1:
                pages = [slide["text"] or ""]
            elif not words:
                pages = [""] * count
            else:
                per = max(1, (len(words) + count - 1) // count)
                for i in range(count):
                    pages.append(" ".join(words[i * per:(i + 1) * per]))
            if any(not isinstance(p, str) for p in pages):
                return
        else:
            if not isinstance(raw_pages, list) or len(raw_pages) > 500:
                return
            if any(not isinstance(p, str) for p in raw_pages):
                return
            pages = list(raw_pages) or [""]

        token = slide["token"]
        old_page = int(state.get("subtitlePage") or 0)
        old_pages = _pages_list(state)
        old_pages_token = state.get("subtitlePagesToken")
        old_layout = state.get("subtitlePagesLayoutRev")
        old_anchor = state.get("subtitleAnchor")
        old_target = state.get("subtitlePendingTarget")
        old_hidden = state.get("subtitleHidden")
        old_page_count = state.get("subtitlePageCount")

        cache = state.get("subtitleCache")
        if not isinstance(cache, dict):
            cache = {}
            state["subtitleCache"] = cache
        cache[token] = {"pages": list(pages), "layoutRev": layout_rev}
        if len(cache) > 200:
            for key in list(cache.keys())[: len(cache) - 200]:
                cache.pop(key, None)

        if old_anchor:
            found = _find_anchor_page(pages, old_anchor)
            new_page = found if found is not None else min(max(0, old_page), len(pages) - 1)
        elif old_target == "last":
            new_page = len(pages) - 1
        elif old_target == "first":
            new_page = 0
        else:
            new_page = min(max(0, old_page), len(pages) - 1)

        state["subtitlePages"] = list(pages)
        state["subtitlePagesToken"] = token
        state["subtitlePagesLayoutRev"] = layout_rev
        state["subtitlePageCount"] = len(pages)
        state["subtitlePage"] = new_page
        state["subtitleAnchor"] = None
        state["subtitlePendingTarget"] = None

        slide_changed = False
        while _pending_nav_count(self.room_code):
            if not _captions_on_screen(state) or not _pages_ready(state):
                break
            delta = _pending_nav_pop(self.room_code)
            if delta is None:
                break
            kind, moved = await self._apply_caption_delta(state, delta, allow_queue=False)
            if moved:
                slide_changed = True
            if kind == "slide" and not _pages_ready(state) and _pending_nav_count(self.room_code):
                break

        changed = (
            old_page != state.get("subtitlePage")
            or old_pages != state.get("subtitlePages")
            or old_pages_token != state.get("subtitlePagesToken")
            or old_layout != state.get("subtitlePagesLayoutRev")
            or old_anchor != state.get("subtitleAnchor")
            or old_target != state.get("subtitlePendingTarget")
            or old_hidden != state.get("subtitleHidden")
            or old_page_count != state.get("subtitlePageCount")
            or slide_changed
        )
        if not changed:
            return
        bump_revision(state)
        await self.save_room_state(state)
        if slide_changed:
            await self.broadcast_slide(state)
        else:
            await self.broadcast_page(state)

    async def handle_command(self, cmd):
        action = cmd.get("action")
        state = await self.get_room_state()

        if action == "next" or action == "prev":
            delta = 1 if action == "next" else -1
            if _captions_on_screen(state):
                if not _pages_ready(state):
                    _pending_nav_append(self.room_code, delta)
                    return
                kind, moved = await self._apply_caption_delta(state, delta, allow_queue=False)
                if kind in ("noop", "queued"):
                    return
                bump_revision(state)
                await self.save_room_state(state)
                if moved:
                    await self.broadcast_slide(state)
                elif kind == "page":
                    await self.broadcast_page(state)
                else:
                    await self.broadcast_presentation(state)
            else:
                if await self._step(state, delta):
                    _pending_nav_clear(self.room_code)
                    reset_subtitle_nav(state, "first")
                    bump_revision(state)
                    await self.save_room_state(state)
                    await self.broadcast_slide(state)
        elif action == "next_item":
            qi = int(state.get("queueIndex", -1))
            if qi >= 0 and await self._goto_queue(state, qi + 1):
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "prev_item":
            qi = int(state.get("queueIndex", -1))
            if qi >= 0 and await self._goto_queue(state, qi - 1):
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "next_chapter":
            if await self._cross_scripture(state, +1):
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "prev_chapter":
            if await self._cross_scripture(state, -1):
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "goto_slide":
            idx = int(cmd.get("slideIndex", 0))
            old_idx = state.get("slideIndex") or 0
            state["slideIndex"] = max(0, min(idx, max(0, state.get("slideCount", 1) - 1)))
            if state["slideIndex"] != old_idx:
                _pending_nav_clear(self.room_code)
                reset_subtitle_nav(state, "first")
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_slide(state)
        elif action == "blank":
            state["blank"] = bool(cmd.get("blank", True))
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_payload({"type": "blank", "blank": state["blank"]}, state)
        elif action == "stop_countdown":
            state["countdown"] = None
            state["contentType"] = None
            state["content"] = None
            state["itemId"] = None
            state["slideIndex"] = 0
            state["slideCount"] = 1
            _pending_nav_clear(self.room_code)
            reset_subtitle_nav(state, "first")
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "clear":
            state["contentType"] = None
            state["content"] = None
            state["itemId"] = None
            state["slideIndex"] = 0
            state["slideCount"] = 1
            state["countdown"] = None
            state["blank"] = False
            state["queueIndex"] = -1
            _pending_nav_clear(self.room_code)
            reset_subtitle_nav(state, "first")
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "goto_queue":
            if await self._goto_queue(state, int(cmd.get("index", 0))):
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "present_song":
            await self._present_song(state, int(cmd.get("id", 0)))
            _pending_nav_clear(self.room_code)
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_scripture":
            ok, err = await self._present_scripture(state, cmd)
            if ok:
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
            else:
                await self.send_json({"type": "error", "message": err})
        elif action == "present_announcement":
            await self._present_announcement(state, int(cmd.get("id", 0)))
            _pending_nav_clear(self.room_code)
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_image":
            await self._present_image(state, int(cmd.get("id", 0)))
            _pending_nav_clear(self.room_code)
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_countdown":
            self._present_countdown(state, cmd)
            _pending_nav_clear(self.room_code)
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "set_style":
            self._set_style(state, cmd.get("styles", {}))
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_payload(
                {"type": "style_change", "styles": state["styles"]}, state)
        elif action == "set_subtitle":
            before = state.get("subtitle") or {}
            new_sub = normalize_subtitle(cmd.get("subtitle", {}), before)
            old_bg = (before.get("background") or {}).get("mode")
            new_bg = new_sub["background"]["mode"]
            layout_changed = (
                any(before.get(k) != new_sub.get(k) for k in SUBTITLE_LAYOUT_KEYS)
                or old_bg != new_bg
            )
            if layout_changed:
                anchor = _current_page_anchor(state)
                if anchor:
                    state["subtitleAnchor"] = anchor
                state["subtitleLayoutRev"] = int(state.get("subtitleLayoutRev") or 0) + 1
            state["subtitle"] = new_sub
            bump_revision(state)
            await self.save_room_state(state)
            payload = {
                "type": "subtitle_style_change",
                "subtitle": state["subtitle"],
                "page": int(state.get("subtitlePage") or 0),
                "pageCount": max(1, int(state.get("subtitlePageCount") or 1)),
                "layoutChanged": layout_changed,
            }
            await self.broadcast_payload(payload, state)
        elif action == "hide_subtitle":
            hidden = bool(cmd.get("hidden", True))
            state["subtitleHidden"] = hidden
            if hidden:
                _pending_nav_clear(self.room_code)
            bump_revision(state)
            await self.save_room_state(state)
            await self.broadcast_payload(
                {"type": "subtitle_hidden", "hidden": hidden}, state)
        elif action == "set_display_mode":
            mode = cmd.get("mode")
            if mode in DISPLAY_MODES and mode != state.get("displayMode"):
                state["displayMode"] = mode
                _pending_nav_clear(self.room_code)
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_payload(
                    {"type": "display_mode_change", "mode": mode}, state)
        elif action == "set_translation":
            if self._set_translation(state, cmd.get("translation")):
                bump_revision(state)
                await self.save_room_state(state)
                await self.broadcast_full(state)
            else:
                await self.send_json({"type": "error", "message": "Unknown translation."})

    # --- content loaders ---

    async def _present_song(self, state, song_id):
        song = await sync_to_async(Song.objects.filter(id=song_id).prefetch_related("sections").first)()
        if not song:
            return False
        sections = await sync_to_async(list)(song.sections.all())
        slides = []
        for s in sections:
            for chunk in split_song_slides(s.lyrics):
                slides.append({"label": s.label, "text": chunk})
        if not slides:
            slides = [{"label": "", "text": song.title}]
        state.update({
            "contentType": "song",
            "itemId": song.id,
            "content": {"title": song.title, "author": song.author, "slides": slides},
            "slideIndex": 0,
            "slideCount": len(slides),
            "countdown": None,
            "blank": False,
        })
        reset_subtitle_nav(state, "first")
        return True

    async def _present_scripture(self, state, cmd):
        from .scripture import canonicalize, chapter_slides, translation_id
        canon_input = cmd.get("reference") if isinstance(cmd, dict) and cmd.get("reference") else cmd
        canon = canonicalize(canon_input)
        if not canon:
            return False, "Could not parse that scripture reference."
        explicit = translation_id(cmd.get("translation") if isinstance(cmd, dict) else None)
        translation = explicit or state.get("translation") or DEFAULT_TRANSLATION_ID
        slides = chapter_slides(canon["book"], canon["chapter"], translation)
        if not slides:
            return False, f'"{canon["book"]} {canon["chapter"]}" was not found in the local Bible.'
        idx = 0
        if canon["verse"]:
            if canon["verse"] > len(slides):
                return False, f'"{canon["book"]} {canon["chapter"]}:{canon["verse"]}" was not found in the local Bible.'
            idx = canon["verse"] - 1
        state.update({
            "contentType": "scripture",
            "itemId": None,
            "content": {
                "reference": f'{canon["book"]} {canon["chapter"]}',
                "book": canon["book"],
                "chapter": canon["chapter"],
                "slides": slides,
            },
            "slideIndex": idx,
            "slideCount": len(slides),
            "countdown": None,
            "blank": False,
            "translation": translation,
        })
        reset_subtitle_nav(state, "first")
        return True, None

    async def _present_announcement(self, state, ann_id):
        ann = await sync_to_async(Announcement.objects.filter(id=ann_id).first)()
        if not ann:
            return False
        state.update({
            "contentType": "announcement",
            "itemId": ann.id,
            "content": {"title": ann.title, "body": ann.body},
            "slideIndex": 0,
            "slideCount": 1,
            "countdown": None,
            "blank": False,
        })
        reset_subtitle_nav(state, "first")
        return True

    async def _present_image(self, state, img_id):
        img = await sync_to_async(ImageItem.objects.filter(id=img_id).first)()
        if not img:
            return False
        await sync_to_async(img.ensure_variants)()
        state.update({
            "contentType": "image",
            "itemId": img.id,
            "content": {
                "url": img.file.url,
                "title": img.title,
                "fit": img.fit_value(),
                "backdrop": img.variant_url("strong"),
            },
            "slideIndex": 0,
            "slideCount": 1,
            "countdown": None,
            "blank": False,
        })
        reset_subtitle_nav(state, "first")
        return True

    def _present_countdown(self, state, cmd):
        seconds = int(cmd.get("seconds", 300))
        title = cmd.get("title", "")
        state.update({
            "contentType": "countdown",
            "itemId": None,
            "content": {"title": title},
            "slideIndex": 0,
            "slideCount": 1,
            "countdown": {"endTime": int(time.time() * 1000) + seconds * 1000, "title": title},
            "blank": False,
        })
        reset_subtitle_nav(state, "first")
        return True

    def _set_style(self, state, styles):
        cur = state.setdefault("styles", dict(DEFAULT_STYLES))
        if styles.get("font") in STYLE_FONTS:
            cur["font"] = styles["font"]
        size = _valid_size(styles.get("size"))
        if size is not None:
            cur["size"] = size
        if "background" in styles:
            background = normalize_background(styles["background"])
            if background is not None:
                cur["background"] = background
        for field in OPTIONAL_STYLE_FIELDS:
            if field in styles:
                self._apply_optional_style(cur, field, styles[field])

    @staticmethod
    def _apply_optional_style(cur, field, raw):
        if field in ("textColor", "referenceColor"):
            if raw is None or raw == "":
                cur.pop(field, None)
            elif isinstance(raw, str) and STYLE_HEX_RE.match(raw):
                cur[field] = raw.lower()
            return
        if field == "bold":
            if raw is None:
                cur.pop("bold", None)
            elif isinstance(raw, bool):
                cur["bold"] = raw
            return
        if field == "lineSpacing" and raw in STYLE_LINE_SPACING:
            cur["lineSpacing"] = raw
        elif field == "lineSpacing" and raw is None:
            cur.pop("lineSpacing", None)
        if field == "align" and raw in STYLE_ALIGN:
            cur["align"] = raw
        elif field == "align" and raw is None:
            cur.pop("align", None)
        if field == "shadow" and raw in STYLE_SHADOW:
            cur["shadow"] = raw
        elif field == "shadow" and raw is None:
            cur.pop("shadow", None)

    def _set_translation(self, state, value):
        from .scripture import translation_id
        tid = translation_id(value)
        if not tid:
            return False
        state["translation"] = tid
        return True

    async def _goto_queue(self, state, index):
        room = await self._get_room()
        items = await sync_to_async(list)(room.queue.all().order_by("order"))
        if index < 0 or index >= len(items):
            return False
        item = items[index]
        state["queueIndex"] = index
        if item.item_type == "song" and item.ref_id:
            return await self._present_song(state, item.ref_id)
        elif item.item_type == "scripture":
            ref = item.get_data().get("reference", "")
            ok, _err = await self._present_scripture(state, {"reference": ref})
            return ok
        elif item.item_type == "announcement" and item.ref_id:
            return await self._present_announcement(state, item.ref_id)
        elif item.item_type == "image" and item.ref_id:
            return await self._present_image(state, item.ref_id)
        elif item.item_type == "countdown":
            d = item.get_data()
            self._present_countdown(state, {"seconds": d.get("seconds", 300), "title": d.get("title", "")})
            return True
        return False

    async def _step(self, state, delta):
        count = max(1, state.get("slideCount", 1))
        idx = int(state.get("slideIndex", 0)) + delta
        if 0 <= idx < count:
            state["slideIndex"] = idx
            return True
        return False

    async def _cross_scripture(self, state, delta):
        from .scripture import adjacent_chapter, chapter_slides, resolve_translation
        content = state.get("content") or {}
        book = content.get("book")
        chapter = content.get("chapter")
        if not book or not chapter:
            return False
        translation = resolve_translation(state.get("translation"))
        adj = adjacent_chapter(book, chapter, delta, translation)
        if not adj:
            return False
        nbook, nchapter = adj
        slides = chapter_slides(nbook, nchapter, translation)
        if not slides:
            return False
        state["content"] = {
            "reference": f"{nbook} {nchapter}",
            "book": nbook,
            "chapter": nchapter,
            "slides": slides,
        }
        state["itemId"] = None
        state["slideIndex"] = 0 if delta > 0 else len(slides) - 1
        state["slideCount"] = len(slides)
        reset_subtitle_nav(state, "first")
        return True

    # --- persistence helpers ---

    async def _get_room(self):
        room, _ = await sync_to_async(Room.objects.get_or_create)(code=self.room_code)
        return room

    async def get_room_state(self):
        room = await self._get_room()
        st = room.get_state()
        if "room" not in st:
            st["room"] = self.room_code
        st.setdefault("contentType", None)
        st.setdefault("content", None)
        st.setdefault("itemId", None)
        st.setdefault("slideIndex", 0)
        st.setdefault("slideCount", 1)
        st.setdefault("blank", False)
        st.setdefault("countdown", None)
        st.setdefault("styles", dict(DEFAULT_STYLES))
        st.setdefault("translation", DEFAULT_TRANSLATION_ID)
        st.setdefault("queueIndex", -1)
        try:
            st["revision"] = max(0, int(st.get("revision") or 0))
        except (TypeError, ValueError):
            st["revision"] = 0
        if st.get("displayMode") not in DISPLAY_MODES:
            st["displayMode"] = DEFAULT_DISPLAY_MODE
        st["subtitle"] = normalize_subtitle(
            st.get("subtitle") if isinstance(st.get("subtitle"), dict) else {}, None
        )
        try:
            st["subtitleLayoutRev"] = max(0, int(st.get("subtitleLayoutRev") or 0))
        except (TypeError, ValueError):
            st["subtitleLayoutRev"] = 0
        pages = st.get("subtitlePages")
        if not isinstance(pages, list) or any(not isinstance(p, str) for p in pages):
            pages = []
        st["subtitlePages"] = pages
        token = st.get("subtitlePagesToken")
        st["subtitlePagesToken"] = token if isinstance(token, str) else None
        try:
            st["subtitlePagesLayoutRev"] = max(0, int(st.get("subtitlePagesLayoutRev") or 0))
        except (TypeError, ValueError):
            st["subtitlePagesLayoutRev"] = 0
        cache = st.get("subtitleCache")
        if not isinstance(cache, dict):
            cache = {}
        st["subtitleCache"] = cache
        anchor = st.get("subtitleAnchor")
        if isinstance(anchor, list):
            anchor = [w for w in anchor if isinstance(w, str)]
        else:
            anchor = None
        st["subtitleAnchor"] = anchor or None
        target = st.get("subtitlePendingTarget")
        st["subtitlePendingTarget"] = target if target in ("first", "last") else None
        try:
            st["subtitlePage"] = max(0, int(st.get("subtitlePage") or 0))
        except (TypeError, ValueError):
            st["subtitlePage"] = 0
        if pages:
            count = len(pages)
        else:
            try:
                count = max(1, int(st.get("subtitlePageCount") or 1))
            except (TypeError, ValueError):
                count = 1
        st["subtitlePageCount"] = max(1, count)
        st["subtitlePage"] = min(st["subtitlePage"], st["subtitlePageCount"] - 1)
        st["subtitleHidden"] = bool(st.get("subtitleHidden"))
        return st

    async def save_room_state(self, state):
        room = await self._get_room()
        clean = {k: v for k, v in state.items() if k not in SUBTITLE_TRANSIENT_KEYS}
        await sync_to_async(room.set_state)(clean)

    # --- broadcasts ---

    async def broadcast_full(self, state):
        await self.broadcast_payload(self._state_payload(state), state)

    async def broadcast_slide(self, state):
        payload = {
            "type": "slide_change",
            "contentType": state.get("contentType"),
            "itemId": state.get("itemId"),
            "slideIndex": state.get("slideIndex", 0),
            "slideCount": state.get("slideCount", 1),
        }
        await self.broadcast_payload(payload, state)

    async def broadcast_presentation(self, state):
        await self.broadcast_payload({"type": "presentation"}, state)

    async def broadcast_page(self, state):
        pages = _pages_list(state)
        await self.broadcast_payload({
            "type": "subtitle_page",
            "page": int(state.get("subtitlePage") or 0),
            "pageCount": max(1, len(pages) if pages else int(state.get("subtitlePageCount") or 1)),
            "pages": list(pages),
        }, state)

    async def broadcast_payload(self, payload, state=None):
        payload = dict(payload)
        if state is not None:
            p = presentation_view(state)
            payload["presentation"] = p
            payload["revision"] = p["revision"]
        await self.channel_layer.group_send(
            self.group,
            {"type": "room.message", "payload": payload},
        )

    async def room_message(self, event):
        await self.send_json(event["payload"])


def split_song_slides(text, max_lines=6):
    """Split lyric text into slide-sized chunks.

    A section stays on ONE slide whenever it is ``max_lines`` lines or fewer.
    Longer sections are cut at line boundaries into balanced chunks (a
    10-line section becomes 5+5, never 6+4). Blank lines separate paragraphs
    and are split first. Line bytes are preserved unchanged.

    Mirrors ``splitSongSlides`` in presentation/js/song-slides.js — keep the
    two implementations identical (see presentation/data/song_slides_fixtures.json).
    """
    if text is None:
        return []
    text = str(text)
    paras = []
    cur = []
    for ln in text.split("\n"):
        if ln.strip(" \t\u00a0") == "":
            if cur:
                paras.append(cur)
                cur = []
        else:
            cur.append(ln)
    if cur:
        paras.append(cur)
    if not paras:
        return [text]
    slides = []
    for para in paras:
        n = len(para)
        if n <= max_lines:
            slides.append("\n".join(para))
            continue
        chunks = (n + max_lines - 1) // max_lines
        base, rem = divmod(n, chunks)
        idx = 0
        for c in range(chunks):
            size = base + (1 if c < rem else 0)
            slides.append("\n".join(para[idx:idx + size]))
            idx += size
    return slides


def _split_lyrics(text, max_lines=6):
    """Back-compat alias for split_song_slides()."""
    return split_song_slides(text, max_lines)