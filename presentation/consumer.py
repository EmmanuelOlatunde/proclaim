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
    "outline": {"enabled": True, "color": "#000000", "width": 3},
    "shadow": {"enabled": True},
    "showReference": True,
    "showTitle": True,
    "background": {"mode": "box", "color": "#000000", "opacity": 0.65},
    "animation": {"type": "fade", "speedMs": 300},
}
# Changing any of these changes how text wraps, so the overlay re-paginates
# and the server moves back to the first caption page.
SUBTITLE_LAYOUT_KEYS = ("font", "size", "widthPct", "marginX", "maxLines")
# Derived on every read, never persisted into Room.state.
SUBTITLE_TRANSIENT_KEYS = ("subtitleView", "subtitleConnected")

# Who is currently connected to each room, so the Connect panel can tell the
# operator whether the phone is actually talking to Proclaim.
#
# Daphne runs as a single process and the channel layer is already the
# in-memory backend (settings.CHANNEL_LAYERS), so a process-local registry is
# consistent with the existing architecture — no database, no extra traffic.
# The lock guards a handful of dict operations.
_PRESENCE_LOCK = threading.Lock()
_PRESENCE = {}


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

    Only songs and scripture produce captions today. The shape is deliberately
    source-independent: another source can later feed (token, text, meta)
    without changing the overlay's renderer.
    """
    ct = state.get("contentType")
    c = state.get("content") or {}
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


def subtitle_view(state):
    """The overlay-facing snapshot: current plain text, page and visibility."""
    slide = subtitle_slide(state)
    count = max(1, int(state.get("subtitlePageCount") or 1))
    page = max(0, min(int(state.get("subtitlePage") or 0), count - 1))
    visible = bool(
        slide and slide["text"].strip()
        and not state.get("blank")
        and not state.get("subtitleHidden")
    )
    return {
        "visible": visible,
        "page": page,
        "pageCount": count,
        "token": slide["token"] if slide else None,
        "source": slide["source"] if slide else None,
        "text": slide["text"] if slide else "",
        "meta": copy.deepcopy(slide["meta"]) if slide else {},
    }


def reset_subtitle_nav(state):
    """Back to caption page 0 and visible after content or slide changes."""
    state["subtitlePage"] = 0
    state["subtitlePageCount"] = 1
    state["subtitleHidden"] = False


class RoomConsumer(AsyncJsonWebsocketConsumer):
    def __init__(self, *args, **kwargs):
        # The controller connects on a separate route (/ws/control/<room>/) so
        # the Connect panel can show "phone connected". Displays keep using
        # /ws/room/<room>/, so existing display URLs are unaffected and the
        # message protocol is unchanged.
        self.role = kwargs.pop("role", "display")
        super().__init__(*args, **kwargs)

    async def connect(self):
        self.room_code = self.scope["url_route"]["kwargs"]["room_code"]
        self.group = f"room_{self.room_code}"
        self.subtitle_group = f"subtitle_{self.room_code}"
        # The subtitle overlay only needs the subtitle feed, so it is kept out
        # of the room group entirely. Controllers and displays are unchanged.
        if self.role == "subtitle":
            await self.channel_layer.group_add(self.subtitle_group, self.channel_name)
        else:
            await self.channel_layer.group_add(self.group, self.channel_name)
        await self.accept()
        _presence_add(self.room_code, self.role, self.channel_name)
        # Send current state on connect (reconnection / late display / late operator).
        # The snapshot carries the build stamp so a client running stale JS can
        # prompt a refresh (see module docstring).
        state = await self.get_room_state()
        await self.send_json({"type": "state", "state": state, "build": build_stamp()})
        if self.role == "subtitle":
            await self._broadcast_presence_to_room()

    async def disconnect(self, close_code):
        _presence_remove(self.room_code, self.role, self.channel_name)
        if self.role == "subtitle":
            await self.channel_layer.group_discard(self.subtitle_group, self.channel_name)
            await self._broadcast_presence_to_room()
        else:
            await self.channel_layer.group_discard(self.group, self.channel_name)

    async def receive_json(self, data):
        msg_type = data.get("type")
        if msg_type == "get_state":
            state = await self.get_room_state()
            await self.send_json({"type": "state", "state": state})
        elif msg_type == "subtitle_pages":
            await self.handle_subtitle_pages(data)
        elif msg_type == "command":
            await self.handle_command(data.get("command", {}))

    def _subtitle_connected(self):
        return presence(self.room_code).get("subtitle", 0) > 0

    async def _broadcast_presence_to_room(self):
        await self.broadcast_payload({
            "type": "subtitle_presence",
            "connected": self._subtitle_connected(),
            "count": presence(self.room_code).get("subtitle", 0),
        })

    async def broadcast_subtitle(self, payload):
        await self.channel_layer.group_send(
            self.subtitle_group,
            {"type": "room.message", "payload": payload},
        )

    async def _notify_subtitle_view(self, state):
        if not self._subtitle_connected():
            return
        await self.broadcast_subtitle({"type": "subtitle_view", "view": subtitle_view(state)})

    async def _notify_subtitle_page(self, state):
        if not self._subtitle_connected():
            return
        payload = {
            "type": "subtitle_page",
            "page": int(state.get("subtitlePage") or 0),
            "pageCount": max(1, int(state.get("subtitlePageCount") or 1)),
        }
        await self.broadcast_payload(payload)
        await self.broadcast_subtitle(payload)

    async def _notify_subtitle_hidden(self, state):
        if not self._subtitle_connected():
            return
        await self.broadcast_payload({
            "type": "subtitle_hidden",
            "hidden": bool(state.get("subtitleHidden")),
        })

    async def _subtitle_step(self, state, delta):
        """Move one caption page inside the current slide, if allowed.

        Only steps when an overlay is connected and the caption is actually
        visible. At the first/last page this returns False so the normal
        slide navigation runs; without an overlay the legacy path is exact.
        """
        if not self._subtitle_connected():
            return False
        if state.get("blank") or state.get("subtitleHidden"):
            return False
        if not subtitle_slide(state):
            return False
        count = max(1, int(state.get("subtitlePageCount") or 1))
        page = max(0, min(int(state.get("subtitlePage") or 0), count - 1))
        new_page = page + delta
        if new_page < 0 or new_page >= count:
            return False
        state["subtitlePage"] = new_page
        await self.save_room_state(state)
        await self._notify_subtitle_view(state)
        await self._notify_subtitle_page(state)
        return True

    async def handle_subtitle_pages(self, data):
        """The overlay reports how many caption pages it measured."""
        if self.role != "subtitle":
            return
        state = await self.get_room_state()
        slide = subtitle_slide(state)
        if not slide or data.get("token") != slide["token"]:
            return
        try:
            count = int(data.get("count", 1))
        except (TypeError, ValueError):
            return
        count = max(1, min(count, 50))
        page = max(0, int(state.get("subtitlePage") or 0))
        new_page = min(page, count - 1)
        if state.get("subtitlePageCount") == count and new_page == page:
            return
        state["subtitlePageCount"] = count
        state["subtitlePage"] = new_page
        await self.save_room_state(state)
        await self._notify_subtitle_page(state)
        if new_page != page:
            await self._notify_subtitle_view(state)

    async def handle_command(self, cmd):
        action = cmd.get("action")
        state = await self.get_room_state()

        if action == "next":
            if await self._subtitle_step(state, +1):
                pass
            elif await self._step(state, +1):
                reset_subtitle_nav(state)
                await self.save_room_state(state)
                await self.broadcast_slide(state)
                await self._notify_subtitle_view(state)
                await self._notify_subtitle_page(state)
                await self._notify_subtitle_hidden(state)
        elif action == "prev":
            if await self._subtitle_step(state, -1):
                pass
            elif await self._step(state, -1):
                reset_subtitle_nav(state)
                await self.save_room_state(state)
                await self.broadcast_slide(state)
                await self._notify_subtitle_view(state)
                await self._notify_subtitle_page(state)
                await self._notify_subtitle_hidden(state)
        elif action == "next_item":
            qi = int(state.get("queueIndex", -1))
            if qi >= 0 and await self._goto_queue(state, qi + 1):
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "prev_item":
            qi = int(state.get("queueIndex", -1))
            if qi >= 0 and await self._goto_queue(state, qi - 1):
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "next_chapter":
            if await self._cross_scripture(state, +1):
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "prev_chapter":
            if await self._cross_scripture(state, -1):
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "goto_slide":
            idx = int(cmd.get("slideIndex", 0))
            old_idx = state.get("slideIndex") or 0
            state["slideIndex"] = max(0, min(idx, max(0, state.get("slideCount", 1) - 1)))
            if state["slideIndex"] != old_idx:
                reset_subtitle_nav(state)
            await self.save_room_state(state)
            await self.broadcast_slide(state)
            await self._notify_subtitle_view(state)
            await self._notify_subtitle_page(state)
            await self._notify_subtitle_hidden(state)
        elif action == "blank":
            state["blank"] = bool(cmd.get("blank", True))
            await self.save_room_state(state)
            await self.broadcast_payload({"type": "blank", "blank": state["blank"]})
            await self._notify_subtitle_view(state)
        elif action == "stop_countdown":
            state["countdown"] = None
            state["contentType"] = None
            state["content"] = None
            state["itemId"] = None
            state["slideIndex"] = 0
            state["slideCount"] = 1
            reset_subtitle_nav(state)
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
            reset_subtitle_nav(state)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "goto_queue":
            if await self._goto_queue(state, int(cmd.get("index", 0))):
                await self.save_room_state(state)
                await self.broadcast_full(state)
        elif action == "present_song":
            await self._present_song(state, int(cmd.get("id", 0)))
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_scripture":
            ok, err = await self._present_scripture(state, cmd)
            if ok:
                await self.save_room_state(state)
                await self.broadcast_full(state)
            else:
                # Invalid input: never broadcast; tell only the sender.
                await self.send_json({"type": "error", "message": err})
        elif action == "present_announcement":
            await self._present_announcement(state, int(cmd.get("id", 0)))
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_image":
            await self._present_image(state, int(cmd.get("id", 0)))
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "present_countdown":
            self._present_countdown(state, cmd)
            await self.save_room_state(state)
            await self.broadcast_full(state)
        elif action == "set_style":
            self._set_style(state, cmd.get("styles", {}))
            await self.save_room_state(state)
            await self.broadcast_payload({"type": "style_change", "styles": state["styles"]})
        elif action == "set_subtitle":
            before = state.get("subtitle") or {}
            state["subtitle"] = normalize_subtitle(cmd.get("subtitle", {}), before)
            layout_changed = any(
                before.get(k) != state["subtitle"].get(k) for k in SUBTITLE_LAYOUT_KEYS
            )
            if layout_changed:
                state["subtitlePage"] = 0
                state["subtitlePageCount"] = 1
            await self.save_room_state(state)
            # Style updates are applied live by the overlay without replaying
            # the entrance animation; the layout reset travels in the same
            # message so a re-paginate never flashes.
            payload = {
                "type": "subtitle_style_change",
                "subtitle": state["subtitle"],
                "page": int(state.get("subtitlePage") or 0),
                "pageCount": max(1, int(state.get("subtitlePageCount") or 1)),
                "layoutChanged": layout_changed,
            }
            await self.broadcast_payload(payload)
            if self._subtitle_connected():
                await self.broadcast_subtitle(payload)
        elif action == "hide_subtitle":
            state["subtitleHidden"] = bool(cmd.get("hidden", True))
            await self.save_room_state(state)
            await self._notify_subtitle_view(state)
            await self._notify_subtitle_hidden(state)
        elif action == "set_translation":
            if self._set_translation(state, cmd.get("translation")):
                await self.save_room_state(state)
                # Full snapshot only: the currently shown slide is untouched.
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
        reset_subtitle_nav(state)
        return True

    async def _present_scripture(self, state, cmd):
        """Present scripture. cmd is either a dict ({book, chapter[, verse]}
        or {reference: "John 3:16"}) or a plain reference string.

        The chapter is the load unit and the verse is the navigation unit:
        the whole chapter is loaded as one-slide-per-verse and slideIndex
        points at verse-1, so Prev/Next walk the chapter within it. Crossing
        into the adjacent chapter is done explicitly with the next_chapter /
        prev_chapter commands (never by plain next/prev).

        An optional "translation" key overrides the room's stored translation
        for this presentation; otherwise the room's active translation is
        used (default King James Version). Returns (ok, error_message). On
        failure nothing is broadcast and the caller forwards the message to
        the operator's socket only.
        """
        from .scripture import canonicalize, chapter_slides, translation_id
        canon_input = cmd.get("reference") if isinstance(cmd, dict) and cmd.get("reference") else cmd
        canon = canonicalize(canon_input)
        if not canon:
            return False, "Could not parse that scripture reference."
        # Explicit translation wins; otherwise the room's stored translation
        # (default King James Version).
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
        reset_subtitle_nav(state)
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
        reset_subtitle_nav(state)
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
                # The display never blurs at runtime; the pre-blurred strong
                # variant is the backdrop for the default "blur" fit.
                "backdrop": img.variant_url("strong"),
            },
            "slideIndex": 0,
            "slideCount": 1,
            "countdown": None,
            "blank": False,
        })
        reset_subtitle_nav(state)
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
        reset_subtitle_nav(state)
        return True

    def _set_style(self, state, styles):
        """Merge a validated styles update into the room state."""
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
        """Validate one optional text-style field. A null/empty value clears
        the stored override so the CSS default shows again; anything invalid
        is ignored silently."""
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
        """Set the room's active scripture translation. Returns False (and
        changes nothing) for an unknown identifier."""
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
        """Move one slide within the current item only.

        Returns True when the position actually moved (a minimal
        slide_change should be broadcast); at the item's first or last
        slide it is a strict no-op — the state is untouched and nothing is
        saved or broadcast. Item navigation belongs to next_item / prev_item
        and chapter navigation to next_chapter / prev_chapter.
        """
        count = max(1, state.get("slideCount", 1))
        idx = int(state.get("slideIndex", 0)) + delta
        if 0 <= idx < count:
            state["slideIndex"] = idx
            return True
        return False

    async def _cross_scripture(self, state, delta):
        """Cross into the adjacent chapter. Driven only by the explicit
        chapter buttons (next_chapter / prev_chapter) — plain next/prev
        never auto-advance a chapter."""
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
        reset_subtitle_nav(state)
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
        # Subtitle settings and navigation are a separate slice of room
        # state; defaults are merged on every read so old rooms upgrade
        # without a migration.
        st["subtitle"] = normalize_subtitle(
            st.get("subtitle") if isinstance(st.get("subtitle"), dict) else {}, None
        )
        try:
            st["subtitlePage"] = max(0, int(st.get("subtitlePage") or 0))
        except (TypeError, ValueError):
            st["subtitlePage"] = 0
        try:
            st["subtitlePageCount"] = max(1, int(st.get("subtitlePageCount") or 1))
        except (TypeError, ValueError):
            st["subtitlePageCount"] = 1
        st["subtitlePage"] = min(st["subtitlePage"], st["subtitlePageCount"] - 1)
        st["subtitleHidden"] = bool(st.get("subtitleHidden"))
        st["subtitleView"] = subtitle_view(st)
        st["subtitleConnected"] = self._subtitle_connected()
        return st

    async def save_room_state(self, state):
        room = await self._get_room()
        clean = {k: v for k, v in state.items() if k not in SUBTITLE_TRANSIENT_KEYS}
        await sync_to_async(room.set_state)(clean)

    # --- broadcasts ---

    async def broadcast_full(self, state):
        state["subtitleView"] = subtitle_view(state)
        state["subtitleConnected"] = self._subtitle_connected()
        await self.broadcast_payload({"type": "state", "state": state})
        if self._subtitle_connected():
            await self.broadcast_subtitle({"type": "subtitle_view", "view": state["subtitleView"]})

    async def broadcast_slide(self, state):
        await self.broadcast_payload({
            "type": "slide_change",
            "contentType": state.get("contentType"),
            "itemId": state.get("itemId"),
            "slideIndex": state.get("slideIndex", 0),
            "slideCount": state.get("slideCount", 1),
        })

    async def broadcast_payload(self, payload):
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