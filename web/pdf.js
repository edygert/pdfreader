// Thin wrapper over PDF.js that renders one page at a time to a canvas.
// Mirrors the standalone document.py: scale 1.0 == 72 DPI == 1px per point.

import * as pdfjsLib from "./vendor/pdfjs/pdf.js";
import { buildPageIndex } from "./search.js";

const { TextLayer } = pdfjsLib;
const VENDOR = new URL("./vendor/pdfjs/", import.meta.url);
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.js", VENDOR).href;

// Heuristic: is a page's extracted text real, copyable Unicode — or glyph-index
// garbage? PDFs whose fonts use Identity-H encoding with no ToUnicode map (a
// common CJK case) yield text that renders fine but extracts as nonsense: the
// codes are raw glyph indices, so they land on scattered, unrelated scripts and
// C0/C1 control codes. Building a text layer from that gives garbage copies and
// erratic selection (the junk includes RTL + combining chars), so we detect it
// and skip the layer instead. Thresholds calibrated on known good (Latin + CJK)
// and bad PDFs: garbage pages show ctrl ratio ~0.16+ and 7-9 distinct scripts;
// good pages show ~0 control codes and 1-2 scripts.
const COPY_SCRIPTS = ["Latin", "Han", "Hiragana", "Katakana", "Hangul",
  "Bopomofo", "Cyrillic", "Greek", "Arabic", "Hebrew", "Devanagari",
  "Armenian", "Thai"];
const COPY_SCRIPT_RES = COPY_SCRIPTS.map((s) => [s, new RegExp(`\\p{Script=${s}}`, "u")]);
const COPY_LETTER = /\p{L}/u;

function scriptOf(ch) {
  for (const [name, re] of COPY_SCRIPT_RES) if (re.test(ch)) return name;
  return "Other";
}

function isCopyableText(text) {
  let visible = 0;
  let control = 0;
  const scriptCounts = Object.create(null);
  for (const ch of text) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
    const cp = ch.codePointAt(0);
    visible++;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xfffd) control++;
    if (COPY_LETTER.test(ch)) {
      const s = scriptOf(ch);
      scriptCounts[s] = (scriptCounts[s] || 0) + 1;
    }
  }
  if (visible < 16) return true; // too little text to judge — assume fine
  const controlRatio = control / visible;
  const distinctScripts = Object.values(scriptCounts).filter((c) => c >= 3).length;
  return !(controlRatio > 0.08 || distinctScripts >= 4);
}

// Named actions a link may carry that map onto existing navigation commands.
const NAMED_ACTIONS = new Set(["NextPage", "PrevPage", "FirstPage", "LastPage"]);

export class PdfDoc {
  static async open(data) {
    // data: ArrayBuffer. PDF.js may detach it; we keep the parsed doc, not data.
    const task = pdfjsLib.getDocument({
      data,
      standardFontDataUrl: new URL("standard_fonts/", VENDOR).href,
      // CMaps let PDF.js map CID-keyed CJK fonts (Simplified GB1, Traditional
      // CNS1, JP, KR) to Unicode, so selected text copies correctly. Rendering
      // works without them; text extraction does not.
      cMapUrl: new URL("cmaps/", VENDOR).href,
      cMapPacked: true,
    });
    const doc = await task.promise;
    return new PdfDoc(doc);
  }

  constructor(doc) {
    this._doc = doc;
    this._pages = new Map(); // index (0-based) -> PDFPageProxy
    this._text = new Map(); // index (0-based) -> Promise<{ source, copyable, index }>
    this._task = null;
  }

  get pageCount() {
    return this._doc.numPages;
  }

  async _page(index) {
    let p = this._pages.get(index);
    if (!p) {
      p = await this._doc.getPage(index + 1); // PDF.js is 1-based
      this._pages.set(index, p);
    }
    return p;
  }

  // Displayed [width, height] in points at the given extra rotation (degrees
  // clockwise, on top of the page's own /Rotate). Swaps for 90/270.
  async pageSize(index, rotation = 0) {
    const page = await this._page(index);
    const vp = page.getViewport({ scale: 1, rotation: page.rotate + rotation });
    return [vp.width, vp.height];
  }

  // Render page `index` at `scale` (1.0 = 72 DPI) into `canvas`, sharp on HiDPI
  // via `dpr`, rotated `rotation` degrees clockwise. Returns the logical
  // {width, height} in CSS pixels.
  async render(index, scale, dpr, canvas, rotation = 0) {
    const page = await this._page(index);
    const viewport = page.getViewport({ scale, rotation: page.rotate + rotation });
    const out = dpr || 1;
    canvas.width = Math.floor(viewport.width * out);
    canvas.height = Math.floor(viewport.height * out);
    canvas.style.width = Math.floor(viewport.width) + "px";
    canvas.style.height = Math.floor(viewport.height) + "px";
    const ctx = canvas.getContext("2d");
    const transform = out !== 1 ? [out, 0, 0, out, 0, 0] : undefined;
    this._task = page.render({ canvasContext: ctx, viewport, transform });
    await this._task.promise;
    return { width: viewport.width, height: viewport.height };
  }

  // Build a selectable text overlay for page `index` matching a render() at the
  // same `scale`/`rotation`. Returns { copyable, container }:
  //   - copyable false  -> the page's text is glyph-index garbage (see
  //     isCopyableText); container is null and the caller should skip selection.
  //   - copyable true   -> container is a *detached* <div class="textLayer"> of
  //     absolutely-positioned transparent spans the browser can select and copy;
  //     the caller sets `--scale-factor` (= scale) on it and swaps it into the
  //     DOM. Built detached (not into a shared node) so overlapping renders
  //     can't interleave their spans — only the latest result gets swapped in.
  //   - textDivs: the layer's spans, one per text item that has a `str`, in
  //     item order — so span i is item i of pageText()'s search index.
  async renderText(index, scale, rotation = 0) {
    const page = await this._page(index);
    const { source, copyable } = await this.pageText(index);
    if (!copyable) return { copyable: false, container: null, textDivs: [] };
    const viewport = page.getViewport({ scale, rotation: page.rotate + rotation });
    const container = document.createElement("div");
    container.className = "textLayer";
    const layer = new TextLayer({ textContentSource: source, container, viewport });
    await layer.render();
    return { copyable: true, container, textDivs: layer.textDivs };
  }

  // Extracted text of page `index`, cached per page and shared by the text layer
  // and search: { source, copyable, index }. source is PDF.js's TextContent;
  // copyable is false for glyph-index garbage (see isCopyableText), in which case
  // index is null; otherwise index is search.js's buildPageIndex() over the items
  // that carry a `str` (the same items the TextLayer turns into spans).
  async pageText(index) {
    let entry = this._text.get(index);
    if (!entry) {
      entry = (async () => {
        const page = await this._page(index);
        const source = await page.getTextContent();
        const strItems = source.items.filter((it) => it.str !== undefined);
        const copyable = isCopyableText(strItems.map((it) => it.str).join(""));
        return { source, copyable, index: copyable ? buildPageIndex(strItems) : null };
      })();
      this._text.set(index, entry);
      entry.catch(() => this._text.delete(index)); // allow a retry after failure
    }
    return entry;
  }

  // Resolve a PDF destination (named or explicit) to { page, top }: page is a
  // 0-based index (null if unresolvable); top is the destination's PDF-space y
  // coordinate when the destination type carries one (/XYZ, /FitH, /FitBH),
  // otherwise null.
  async _resolveDest(dest) {
    const none = { page: null, top: null };
    if (!dest) return none;
    let explicit = dest;
    if (typeof dest === "string") {
      try {
        explicit = await this._doc.getDestination(dest);
      } catch (_) {
        return none;
      }
    }
    if (!Array.isArray(explicit) || !explicit[0]) return none;
    let page;
    try {
      const ref = explicit[0];
      // A destination's page is normally an object reference; some producers
      // write a bare 0-based page number instead.
      page = Number.isInteger(ref) ? ref : await this._doc.getPageIndex(ref);
    } catch (_) {
      return none;
    }
    const kind = explicit[1] && explicit[1].name;
    let top = null;
    if (kind === "XYZ") top = explicit[3];
    else if (kind === "FitH" || kind === "FitBH") top = explicit[2];
    if (typeof top !== "number") top = null;
    return { page, top };
  }

  // Resolve a PDF destination (named or explicit) to a 0-based page index.
  async _destToPage(dest) {
    return (await this._resolveDest(dest)).page;
  }

  // The page's /Link annotations, positioned for a render() at the same
  // `scale`/`rotation`. Returns [{ left, top, width, height, url?, page?,
  // destTop?, action? }] with the rectangle in CSS pixels of the rotated
  // viewport (so the overlay needs no CSS rotation). Exactly one target kind is
  // set per entry: url (external), page (+ destTop, PDF-space y or null), or
  // action (NextPage / PrevPage / FirstPage / LastPage). Links with no target
  // this reader can follow are omitted.
  async getLinks(index, scale, rotation = 0) {
    const page = await this._page(index);
    const annots = await page.getAnnotations({ intent: "display" });
    const viewport = page.getViewport({ scale, rotation: page.rotate + rotation });
    const out = [];
    for (const a of annots) {
      if (a.subtype !== "Link" || !a.rect) continue;
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(a.rect);
      const box = {
        left: Math.min(x1, x2),
        top: Math.min(y1, y2),
        width: Math.abs(x2 - x1),
        height: Math.abs(y2 - y1),
      };
      if (box.width < 1 || box.height < 1) continue;
      if (a.url) {
        out.push({ ...box, url: a.url }); // PDF.js has already dropped unsafe schemes
      } else if (a.dest) {
        const { page: target, top } = await this._resolveDest(a.dest);
        if (target != null) out.push({ ...box, page: target, destTop: top });
      } else if (NAMED_ACTIONS.has(a.action)) {
        out.push({ ...box, action: a.action });
      }
    }
    return out;
  }

  // Where to scroll so a destination's PDF-space y coordinate `pdfY` is at the
  // leading edge of the reading pane, for a render() of page `index` at
  // `scale`/`rotation`. A destination's y marks the top of its content in the
  // unrotated page, so the scroll axis and direction follow the total rotation:
  //   0°   -> { axis: "y", px, fromEnd: false }  content starts at px, downward
  //   90°  -> { axis: "x", px, fromEnd: true }   content extends leftward of px
  //   180° -> { axis: "y", px, fromEnd: true }   content extends upward of px
  //   270° -> { axis: "x", px, fromEnd: false }  content extends rightward of px
  // fromEnd means the caller aligns px with the far edge of the pane
  // (scroll = px - pane size) instead of the near edge (scroll = px).
  async destScroll(index, scale, rotation, pdfY) {
    const page = await this._page(index);
    const total = (((page.rotate + rotation) % 360) + 360) % 360;
    const viewport = page.getViewport({ scale, rotation: total });
    const [vx, vy] = viewport.convertToViewportPoint(0, pdfY);
    if (total === 90) return { axis: "x", px: vx, fromEnd: true };
    if (total === 180) return { axis: "y", px: vy, fromEnd: true };
    if (total === 270) return { axis: "x", px: vx, fromEnd: false };
    return { axis: "y", px: vy, fromEnd: false };
  }

  // Flatten the document outline (bookmarks) to a list of
  // { title, level, page } with page resolved to a 0-based index.
  async getToc() {
    let raw;
    try {
      raw = await this._doc.getOutline();
    } catch (_) {
      return [];
    }
    if (!raw || !raw.length) return [];
    const out = [];
    const walk = async (items, level) => {
      for (const it of items) {
        out.push({
          title: (it.title || "").trim(),
          level,
          page: await this._destToPage(it.dest),
        });
        if (it.items && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(raw, 0);
    return out;
  }

  cancel() {
    if (this._task) {
      try {
        this._task.cancel();
      } catch (_) {}
    }
  }

  destroy() {
    try {
      this._doc.destroy();
    } catch (_) {}
  }
}
