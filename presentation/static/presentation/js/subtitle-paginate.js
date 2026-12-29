/* ============================================================
   Proclaim — Subtitle Mode pagination
   ------------------------------------------------------------
   Pure text layout in rendered lines. The overlay supplies a
   fitting callback that measures a candidate line with the real
   font/width after fonts load; this module only decides where
   lines and pages break:

     1. explicit line breaks first,
     2. then punctuation (after . , ; : ! ? … etc.),
     3. then spaces,
     4. never inside a word.

   Works in the browser (window.SubtitlePaginate) and in Node
   (module.exports) so the splitting rules can be unit tested
   without a DOM.
   ============================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.SubtitlePaginate = factory();
  }
}(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Punctuation that makes a natural caption break. Trailing closing
  // quotes/brackets stay attached to the word, so "world," and ("word,")
  // both count at the end of the word.
  var PUNCT_END = /[.,;:!?…。،؛؟—–]["'\u2019\u201D\u2019\u00BB)\]]*$/;
  var SPACE_SPLIT = /[ \t\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/;

  function endsWithPunctuation(word) {
    return PUNCT_END.test(word);
  }

  // Split one paragraph (no newlines) into lines using the caller's width
  // test. Lines are returned as arrays of words so the caller may join them.
  function wrapParagraph(words, fitsLine, emit) {
    var line = [];
    for (var w = 0; w < words.length; w++) {
      var word = words[w];
      // If this word cannot join the current line, close a line first.
      var guard = 0;
      while (line.length && !fitsLine(line.concat([word]).join(" ")) &&
             guard++ < words.length + 2) {
        // Prefer breaking right after punctuation. Only consider a cut
        // that leaves a remainder on the current line; otherwise the
        // whole line ends at a space, which is the same break.
        var cut = -1;
        for (var i = 0; i < line.length; i++) {
          if (endsWithPunctuation(line[i])) cut = i + 1;
        }
        if (cut > 0 && cut < line.length) {
          emit(line.slice(0, cut).join(" "));
          line = line.slice(cut);
        } else {
          emit(line.join(" "));
          line = [];
        }
      }
      line.push(word);
    }
    if (line.length) emit(line.join(" "));
  }

  /**
   * How many rendered lines actually fit inside the 1920x1080 reference
   * stage at the current font size, vertical position and margins. Returns
   * at least one line and never exceeds the operator's maxLines setting.
   *
   * @param {{size:number, maxLines:number, vAlign:string,
   *          marginBottom:number, background:{mode:string}}} settings
   * @param {boolean} hasMeta whether the title/reference line is shown
   * @param {number} [refH=1080]
   */
  function fitMaxLines(settings, hasMeta, refH) {
    settings = settings || {};
    var maxLines = Math.max(1, parseInt(settings.maxLines, 10) || 1);
    var size = Number(settings.size) > 0 ? Number(settings.size) : 64;
    var lineH = size * 1.25;
    var metaH = hasMeta ? (size * 0.42 * 1.2 + 6) : 0;
    var bgMode = settings.background && settings.background.mode;
    var padV = bgMode === "none" ? 0 : (bgMode === "bar" ? 24 : 20);
    var height = Number(refH) > 0 ? Number(refH) : 1080;
    var availH = height -
      (settings.vAlign === "bottom" ? Math.max(0, Number(settings.marginBottom) || 0) : 0);
    var fit = Math.floor((availH - metaH - padV + 0.5) / lineH);
    return Math.max(1, Math.min(maxLines, fit));
  }

  /**
   * Paginate text into caption pages.
   *
   * @param {string} text
   * @param {{maxLines:number, fitsLine:function(string):boolean}} opts
   * @returns {string[]} non-empty list of page strings; rendered lines
   *   inside a page are separated by "\n" (no line exceeds maxLines).
   */
  function paginate(text, opts) {
    opts = opts || {};
    var maxLines = Math.max(1, parseInt(opts.maxLines, 10) || 1);
    var fitsLine = typeof opts.fitsLine === "function"
      ? opts.fitsLine
      : function () { return true; };

    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var paragraphs = source.split("\n");
    var lines = [];

    function emit(line) {
      if (line) lines.push(line);
    }

    for (var p = 0; p < paragraphs.length; p++) {
      var words = paragraphs[p].split(SPACE_SPLIT).filter(function (w) {
        return w.length > 0;
      });
      if (!words.length) continue;
      wrapParagraph(words, fitsLine, emit);
    }

    if (!lines.length) return [""];
    var pages = [];
    for (var i = 0; i < lines.length; i += maxLines) {
      pages.push(lines.slice(i, i + maxLines).join("\n"));
    }
    return pages;
  }

  return {
    paginate: paginate,
    fitMaxLines: fitMaxLines,
    endsWithPunctuation: endsWithPunctuation
  };
}));
