// Main app: rendering, navigation, scaling, vim keymap, status line, per-file
// memory, drag-drop + picker, OS file handler. Mirrors the standalone viewer.py.

import { PdfDoc } from "./pdf.js";
import * as state from "./state.js";
import { FIT_WIDTH, FIT_HEIGHT, CUSTOM } from "./state.js";
import { CHEATS, helpHTML } from "./shortcuts.js";
import { compileQuery, findMatches, matchToItemRanges } from "./search.js";

const MARGIN = 4; // px shaved off the viewport in fit modes
const PAN_STEP = 60; // px per arrow/hjkl pan

// ---- DOM ----
const viewportEl = document.getElementById("viewport");
const pageWrapEl = document.getElementById("page-wrap");
const canvas = document.getElementById("page");
let textLayerEl = document.getElementById("text-layer");
const linkLayerEl = document.getElementById("link-layer");
const statusEl = document.getElementById("status");
const helpEl = document.getElementById("help");
const tocEl = document.getElementById("toc");
const recentEl = document.getElementById("recent");
const hintEl = document.getElementById("hint");
const noticeEl = document.getElementById("notice");
const fileInput = document.getElementById("file-input");
const installEl = document.getElementById("install");
const toolbarEl = document.getElementById("toolbar");
const tbPageEl = document.getElementById("tb-page");
const tbMoreEl = document.getElementById("tb-more");
const searchLineEl = document.getElementById("search-line");
const searchInputEl = document.getElementById("search-input");

// ---- session state ----
let doc = null;
let page = 0;
let record = null; // per-file IndexedDB record (page/scaleMode/customFactor/uiScale)
let uiScale = 1.0;
let lastScale = 1.0; // last effective page scale (for the status %)
let gPending = false;
let renderSeq = 0;
let resizeJob = null;
let uiMsgJob = null;
let lastVW = 0; // viewport size the current page was last fit against — the
let lastVH = 0; // ResizeObserver re-renders only when the box actually changes.
// Positions to return to after following internal links: { page, scrollTop,
// scrollLeft }, newest last, capped at BACK_MAX entries.
let backStack = [];
const BACK_MAX = 50;
// Vim-style search (see the "search" section): the last pattern and the current
// match, or null before the first search of a document.
//   re/pattern: compiled query and the text typed
//   page/ordinal: current match = findMatches(page)[ordinal]; ordinal -1 = none
//   hl: highlights shown (vim hlsearch); Esc sets false, n/N set true again
let search = null;
let searchSeq = 0; // cancels a page scan superseded by a newer search/step/open
let curText = null; // { page, textDivs } of the text layer now in the DOM
let hlDivs = []; // [[span, originalStr]] text-layer spans split for highlights

// ---------- rendering & scaling ----------
async function effectiveScale() {
  const [wpt, hpt] = await doc.pageSize(page, record.rotation || 0);
  const vw = viewportEl.clientWidth;
  const vh = viewportEl.clientHeight;
  lastVW = vw; // remember what we fit against so the ResizeObserver can tell a
  lastVH = vh; // real box change from a redundant callback.
  if (record.scaleMode === FIT_WIDTH) return Math.max(0.05, (vw - MARGIN) / wpt);
  if (record.scaleMode === FIT_HEIGHT) return Math.max(0.05, (vh - MARGIN) / hpt);
  return record.customFactor;
}

async function currentFactor() {
  if (record.scaleMode === CUSTOM) return record.customFactor;
  return effectiveScale();
}

async function renderCurrent() {
  if (!doc) return;
  const seq = ++renderSeq;
  doc.cancel();
  textLayerEl.replaceChildren(); // drop the stale selection layer immediately
  curText = null; // ...and with it any search highlights
  hlDivs = [];
  linkLayerEl.replaceChildren(); // and the stale page's link rectangles
  const scale = await effectiveScale();
  lastScale = scale;
  const dpr = window.devicePixelRatio || 1;
  try {
    await doc.render(page, scale, dpr, canvas, record.rotation || 0);
  } catch (err) {
    if (err && err.name === "RenderingCancelledException") return;
    console.error(err);
    return;
  }
  if (seq !== renderSeq) return; // a newer render superseded this one
  updateStatus();
  await renderTextLayer(seq, scale);
  await renderLinkLayer(seq, scale);
}

// Build the clickable link overlay (one <a> per /Link annotation) and swap it
// in, but only if this is still the latest render. Failure is non-fatal.
async function renderLinkLayer(seq, scale) {
  let links;
  try {
    links = await doc.getLinks(page, scale, record.rotation || 0);
  } catch (err) {
    if (seq === renderSeq) console.error("link layer:", err);
    return;
  }
  if (seq !== renderSeq) return; // superseded while building; discard
  const frag = document.createDocumentFragment();
  for (const link of links) {
    const a = document.createElement("a");
    a.style.left = `${link.left}px`;
    a.style.top = `${link.top}px`;
    a.style.width = `${link.width}px`;
    a.style.height = `${link.height}px`;
    if (link.url) {
      // External: the browser opens it natively, in a new tab/window.
      a.href = link.url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.title = link.url;
    } else {
      a.href = "#";
      a.title = link.action ? LINK_ACTION_TITLES[link.action] : `Page ${link.page + 1}`;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        followLink(link);
      });
    }
    frag.appendChild(a);
  }
  linkLayerEl.replaceChildren(frag);
}

const LINK_ACTION_TITLES = {
  NextPage: "Next page",
  PrevPage: "Previous page",
  FirstPage: "First page",
  LastPage: "Last page",
};

// Follow an internal link: remember the current position for goBack(), go to
// the target page, then scroll so the destination's y coordinate (if the
// destination has one) is at the leading edge of the reading pane.
async function followLink(link) {
  if (!doc) return;
  backStack.push({
    page,
    scrollTop: viewportEl.scrollTop,
    scrollLeft: viewportEl.scrollLeft,
  });
  if (backStack.length > BACK_MAX) backStack.shift();
  if (link.action) {
    const target = {
      NextPage: page + 1,
      PrevPage: page - 1,
      FirstPage: 0,
      LastPage: doc.pageCount - 1,
    }[link.action];
    await goto(target);
    return;
  }
  await goto(link.page);
  if (link.destTop == null) return;
  const pos = await doc.destScroll(page, lastScale, record.rotation || 0, link.destTop);
  if (pos.axis === "y") {
    const px = pageWrapEl.offsetTop + pos.px;
    viewportEl.scrollTop = pos.fromEnd ? px - viewportEl.clientHeight : px;
  } else {
    const px = pageWrapEl.offsetLeft + pos.px;
    viewportEl.scrollLeft = pos.fromEnd ? px - viewportEl.clientWidth : px;
  }
}

// Return to the position saved by the most recent followLink().
async function goBack() {
  const prev = backStack.pop();
  if (!prev || !doc) return;
  await goto(prev.page);
  viewportEl.scrollTo(prev.scrollLeft, prev.scrollTop);
}

// Build the selectable text overlay and swap it in, but only if this is still
// the latest render. Failure is non-fatal — the page is readable without it.
// Pages whose text is glyph-index garbage (no Unicode mapping) get no layer at
// all — selecting them would copy nonsense and behave erratically — plus a
// notice explaining why.
async function renderTextLayer(seq, scale) {
  let res;
  try {
    res = await doc.renderText(page, scale, record.rotation || 0);
  } catch (err) {
    if (seq === renderSeq) console.error("text layer:", err);
    return;
  }
  if (seq !== renderSeq) return; // superseded while building; discard
  if (!res.copyable) {
    textLayerEl.replaceChildren(); // no selectable text on this page
    curText = null;
    hlDivs = [];
    setNoCopyNotice(true);
    return;
  }
  setNoCopyNotice(false);
  const built = res.container;
  built.id = "text-layer";
  built.style.setProperty("--scale-factor", scale);
  textLayerEl.replaceWith(built);
  textLayerEl = built;
  hlDivs = []; // the previous layer's spans are gone with it
  curText = { page, textDivs: res.textDivs };
  if (search && search.hl) await applySearchHighlights();
}

async function setCustom(factor) {
  record.scaleMode = CUSTOM;
  record.customFactor = Math.max(0.05, Math.min(factor, 12.0));
  await renderCurrent();
  save();
}

async function zoomIn() {
  if (doc) setCustom((await currentFactor()) * 1.25);
}
async function zoomOut() {
  if (doc) setCustom((await currentFactor()) * 0.8);
}
async function fitWidth() {
  if (!doc) return;
  record.scaleMode = FIT_WIDTH;
  await renderCurrent();
  save();
}
async function fitHeight() {
  if (!doc) return;
  record.scaleMode = FIT_HEIGHT;
  await renderCurrent();
  save();
}
async function customScaleDialog() {
  if (!doc) return;
  const cur = Math.round((await currentFactor()) * 1000) / 10;
  const ans = window.prompt("Scale (%):", cur);
  if (ans == null) return;
  const pct = parseFloat(ans);
  if (!isNaN(pct)) setCustom(Math.max(5, Math.min(pct, 1200)) / 100);
}

// ---------- rotation ----------
async function setRotation(deg) {
  record.rotation = ((deg % 360) + 360) % 360;
  await renderCurrent(); // fit modes recompute against the rotated dimensions
  save();
}
const rotateCW = () => doc && setRotation((record.rotation || 0) + 90);
const rotateCCW = () => doc && setRotation((record.rotation || 0) - 90);

// ---------- navigation ----------
async function goto(index) {
  if (!doc) return;
  index = Math.min(Math.max(index, 0), doc.pageCount - 1);
  if (index !== page) {
    page = index;
    await renderCurrent();
    save();
  }
  viewportEl.scrollTo(0, 0);
}
const nextPage = () => goto(page + 1);
const prevPage = () => goto(page - 1);
const firstPage = () => goto(0);
const lastPage = () => doc && goto(doc.pageCount - 1);

function onGKey() {
  if (gPending) {
    gPending = false;
    firstPage();
  } else {
    gPending = true;
    setTimeout(() => (gPending = false), 600);
  }
}

function gotoDialog() {
  if (!doc) return;
  const ans = window.prompt(`Page (1–${doc.pageCount}):`, page + 1);
  if (ans == null) return;
  const n = parseInt(ans, 10);
  if (!isNaN(n)) goto(n - 1);
}

// ---------- panning ----------
const panX = (dir) => viewportEl.scrollBy({ left: dir * PAN_STEP });
const panY = (dir) => viewportEl.scrollBy({ top: dir * PAN_STEP });

// ---------- status & help ----------
function setStatus(text) {
  statusEl.textContent = text;
}

// Show `text` in the status line for `ms` milliseconds, then restore it.
function flashStatus(text, ms = 1200) {
  setStatus(text);
  clearTimeout(uiMsgJob);
  uiMsgJob = setTimeout(updateStatus, ms);
}

function updateStatus() {
  if (!doc) {
    setStatus(`No document open        ${CHEATS}`);
    if (tbPageEl) tbPageEl.textContent = "– / –";
    return;
  }
  if (tbPageEl) tbPageEl.textContent = `${page + 1} / ${doc.pageCount}`;
  const pct = Math.round(lastScale * 100);
  let scaleText;
  if (record.scaleMode === FIT_WIDTH) scaleText = `Fit width (${pct}%)`;
  else if (record.scaleMode === FIT_HEIGHT) scaleText = `Fit height (${pct}%)`;
  else scaleText = `${pct}%`;
  const rot = record.rotation ? `    ·    ↻${record.rotation}°` : "";
  setStatus(
    `${record.name}    ·    Page ${page + 1} / ${doc.pageCount}` +
      `    ·    ${scaleText}${rot}        ${CHEATS}`
  );
}

// Banner shown while the current page has no copyable text layer.
function setNoCopyNotice(on) {
  noticeEl.classList.toggle("show", on);
}

function toggleHelp() {
  helpEl.classList.toggle("show");
}
function hideHelp() {
  helpEl.classList.remove("show");
}

// ---------- search (vim-style: /pattern, n, N) ----------
// The pattern is a literal, smartcase substring (search.js compileQuery). The
// whole document is searched, wrapping at either end like vim's wrapscan.
// Highlights are spans inserted into the text layer, so they inherit its
// scaling and rotation; pages without copyable text are skipped.

const searchPromptVisible = () => !searchLineEl.hidden;

function openSearchPrompt() {
  if (!doc) return;
  statusEl.hidden = true;
  searchLineEl.hidden = false;
  searchInputEl.value = "";
  searchInputEl.focus();
}

function closeSearchPrompt() {
  if (searchLineEl.hidden) return;
  searchLineEl.hidden = true;
  statusEl.hidden = false;
  searchInputEl.blur();
}

// Keys typed in the prompt stay in the prompt: stopPropagation keeps them away
// from the window-level onKeyDown (e.g. Esc would otherwise clear highlights).
function onSearchInputKey(e) {
  e.stopPropagation();
  if (e.key === "Enter") {
    e.preventDefault();
    const pattern = searchInputEl.value;
    closeSearchPrompt();
    runSearch(pattern);
  } else if (e.key === "Escape") {
    e.preventDefault();
    closeSearchPrompt();
  }
}

// Scan pages for a match, starting at page `from` and moving `dir` (+1 / -1),
// wrapping, over all pages at most once. Returns { page, ordinal, count } for
// the first match (dir +1) or last match (dir -1) on the first page that has
// one; null if no page matches; undefined if superseded (seq !== searchSeq).
async function scanPages(re, from, dir, seq) {
  const n = doc.pageCount;
  const t0 = performance.now();
  for (let step = 0; step < n; step++) {
    const p = (((from + dir * step) % n) + n) % n;
    if (step > 0 && performance.now() - t0 > 150) {
      setStatus(`Searching… page ${p + 1} / ${n}`);
    }
    let text;
    try {
      text = await doc.pageText(p);
    } catch (err) {
      console.error("search: page", p + 1, err);
      continue;
    }
    if (seq !== searchSeq) return undefined;
    if (!text.index) continue;
    const ms = findMatches(text.index, re);
    if (ms.length) return { page: p, ordinal: dir > 0 ? 0 : ms.length - 1, count: ms.length };
  }
  return null;
}

// Commit a pattern from the prompt: first match at or after the start of the
// current page.
async function runSearch(pattern) {
  if (!doc) return;
  const re = compileQuery(pattern);
  if (!re) return;
  const seq = ++searchSeq;
  clearHighlights();
  search = { re, pattern, page, ordinal: -1, hl: false };
  const from = page;
  const hit = await scanPages(re, from, 1, seq);
  if (hit === undefined) return;
  if (!hit) {
    document.body.classList.remove("searching");
    flashStatus(`Pattern not found: ${pattern}`, 2500);
    return;
  }
  await showMatch(hit, hit.page < from, 1, seq);
}

// n (d = +1) / N (d = -1): the next / previous match after the current one,
// crossing pages and wrapping. If the reader has moved to another page since
// the last match, start from the top (n) or bottom (N) of the current page.
async function searchStep(d) {
  if (!doc) return;
  if (!search) {
    flashStatus("No previous search — press / to search");
    return;
  }
  const s = search;
  const seq = ++searchSeq;
  let ms = [];
  try {
    const text = await doc.pageText(page);
    if (text.index) ms = findMatches(text.index, s.re);
  } catch (err) {
    console.error("search:", err);
  }
  if (seq !== searchSeq) return;
  const o = s.page === page && s.ordinal >= 0 ? s.ordinal + d : d > 0 ? 0 : ms.length - 1;
  if (o >= 0 && o < ms.length) {
    await showMatch({ page, ordinal: o, count: ms.length }, false, d, seq);
    return;
  }
  const n = doc.pageCount;
  const here = page;
  const hit = await scanPages(s.re, (((here + d) % n) + n) % n, d, seq);
  if (hit === undefined) return;
  if (!hit) {
    flashStatus(`Pattern not found: ${s.pattern}`, 2500);
    return;
  }
  await showMatch(hit, d > 0 ? hit.page <= here : hit.page >= here, d, seq);
}

// Make `hit` the current match: go to its page (whose render applies the
// highlights) or re-highlight this page, scroll the match into view, report it.
async function showMatch(hit, wrapped, dir, seq) {
  search.page = hit.page;
  search.ordinal = hit.ordinal;
  search.hl = true;
  document.body.classList.add("searching");
  if (hit.page !== page) await goto(hit.page);
  else await applySearchHighlights();
  if (seq !== searchSeq) return;
  scrollToCurrentMatch();
  const wrap = !wrapped
    ? ""
    : dir > 0
      ? "    ·    search hit BOTTOM, continuing at TOP"
      : "    ·    search hit TOP, continuing at BOTTOM";
  flashStatus(
    `/${search.pattern}    [${hit.ordinal + 1}/${hit.count} on page ${hit.page + 1}]${wrap}`,
    2500
  );
}

// Esc: hide the highlights but keep the pattern, so n/N resume (vim :nohlsearch).
function hideSearchHighlights() {
  if (search) search.hl = false;
  clearHighlights();
  document.body.classList.remove("searching");
}

// Restore every split span to its plain text.
function clearHighlights() {
  for (const [div, str] of hlDivs) div.textContent = str;
  hlDivs = [];
}

// Highlight every match on the page whose text layer is in the DOM, marking the
// current match with .current. Each affected span's text is split into plain
// text nodes and <span class="search-hl"> wrappers.
async function applySearchHighlights() {
  clearHighlights();
  if (!search || !search.hl || !curText) return;
  const layer = curText;
  let text;
  try {
    text = await doc.pageText(layer.page); // cached by the text-layer render
  } catch (_) {
    return;
  }
  if (curText !== layer || !search || !search.hl || !text.index) return;
  clearHighlights(); // a concurrent call may have highlighted meanwhile
  const strs = text.source.items.filter((it) => it.str !== undefined).map((it) => it.str);
  const byItem = new Map(); // item index -> [{ start, end, current }] ascending
  findMatches(text.index, search.re).forEach((m, mi) => {
    const current = layer.page === search.page && mi === search.ordinal;
    for (const r of matchToItemRanges(text.index, m)) {
      let list = byItem.get(r.item);
      if (!list) byItem.set(r.item, (list = []));
      list.push({ start: r.start, end: r.end, current });
    }
  });
  for (const [item, ranges] of byItem) {
    const div = layer.textDivs[item];
    const str = strs[item];
    if (!div || str === undefined) continue;
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const r of ranges) {
      if (r.start > pos) frag.append(str.slice(pos, r.start));
      const mark = document.createElement("span");
      mark.className = r.current ? "search-hl current" : "search-hl";
      mark.textContent = str.slice(r.start, r.end);
      frag.append(mark);
      pos = r.end;
    }
    if (pos < str.length) frag.append(str.slice(pos));
    div.replaceChildren(frag);
    hlDivs.push([div, str]);
  }
}

function scrollToCurrentMatch() {
  const el = textLayerEl.querySelector(".search-hl.current");
  if (el) el.scrollIntoView({ block: "center", inline: "nearest" });
}

// ---------- table of contents (outline) popup ----------
let tocItems = [];
let tocSel = 0;

function escapeHtml(s) {
  return (s || "").replace(/[&<>"]/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])
  );
}

const tocVisible = () => tocEl.classList.contains("show");
const hideToc = () => tocEl.classList.remove("show");

async function showToc() {
  if (!doc) return;
  tocItems = await doc.getToc();
  if (!tocItems.length) {
    tocEl.innerHTML =
      `<div class="toc-card"><h2>Table of Contents</h2>` +
      `<p class="dim">No table of contents in this PDF.</p></div>`;
    tocEl.classList.add("show");
    return;
  }
  // Start on the entry for the current page, if any.
  tocSel = tocItems.findIndex((it) => it.page === page);
  if (tocSel < 0) tocSel = 0;
  renderToc();
  tocEl.classList.add("show");
}

function renderToc() {
  const rows = tocItems
    .map((it, i) => {
      const pad = 8 + it.level * 18;
      const pg = it.page != null ? `<span class="toc-pg">${it.page + 1}</span>` : "";
      return (
        `<div class="toc-row${i === tocSel ? " sel" : ""}" data-i="${i}" ` +
        `style="padding-left:${pad}px">${escapeHtml(it.title)}${pg}</div>`
      );
    })
    .join("");
  tocEl.innerHTML = `<div class="toc-card"><h2>Table of Contents</h2><div class="toc-list">${rows}</div></div>`;
  tocEl.querySelectorAll(".toc-row").forEach((el) =>
    el.addEventListener("click", () => tocJump(parseInt(el.dataset.i, 10)))
  );
  const sel = tocEl.querySelector(".toc-row.sel");
  if (sel) sel.scrollIntoView({ block: "nearest" });
}

function tocMove(delta) {
  if (!tocItems.length) return;
  tocSel = Math.min(Math.max(tocSel + delta, 0), tocItems.length - 1);
  renderToc();
}

function tocJump(i) {
  const it = tocItems[i];
  hideToc();
  if (it && it.page != null) goto(it.page);
}

function toggleToc() {
  if (tocVisible()) hideToc();
  else showToc();
}

// ---------- recent files popup ----------
let recentItems = [];
let recentSel = 0;

const recentVisible = () => recentEl.classList.contains("show");
const hideRecent = () => recentEl.classList.remove("show");

function fmtSize(bytes) {
  if (!bytes) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function showRecent() {
  const all = await state.recentFiles(11);
  const curKey = record ? record.key : null;
  recentItems = all.filter((r) => r.key !== curKey).slice(0, 10);
  if (!recentItems.length) {
    recentEl.innerHTML =
      `<div class="toc-card"><h2>Recent Files</h2>` +
      `<p class="dim">No recent files yet. Press <kbd>o</kbd> to open a PDF.</p></div>`;
    recentEl.classList.add("show");
    return;
  }
  recentSel = 0;
  renderRecent();
  recentEl.classList.add("show");
}

function renderRecent() {
  const rows = recentItems
    .map((r, i) => {
      const meta = r.handle ? fmtSize(r.size) : "re-pick";
      return (
        `<div class="recent-row${i === recentSel ? " sel" : ""}" data-i="${i}">` +
        `<span class="recent-name">${escapeHtml(r.name)}</span>` +
        `<span class="recent-meta">${meta}</span></div>`
      );
    })
    .join("");
  recentEl.innerHTML =
    `<div class="toc-card"><h2>Recent Files</h2><div class="toc-list">${rows}</div></div>`;
  recentEl.querySelectorAll(".recent-row").forEach((el) =>
    el.addEventListener("click", () =>
      openRecentItem(recentItems[parseInt(el.dataset.i, 10)])
    )
  );
  const sel = recentEl.querySelector(".recent-row.sel");
  if (sel) sel.scrollIntoView({ block: "nearest" });
}

function recentMove(delta) {
  if (!recentItems.length) return;
  recentSel = Math.min(Math.max(recentSel + delta, 0), recentItems.length - 1);
  renderRecent();
}

// Reopen a remembered file. Needs the stored FileSystemFileHandle (and read
// permission, which may prompt); without one — e.g. opened via the basic file
// input — the browser won't re-read it, so fall back to the picker.
async function openRecentItem(rec) {
  hideRecent();
  if (!rec) return;
  const h = rec.handle;
  if (h && h.getFile) {
    try {
      if (h.queryPermission) {
        let perm = await h.queryPermission({ mode: "read" });
        if (perm !== "granted" && h.requestPermission) {
          perm = await h.requestPermission({ mode: "read" });
        }
        if (perm !== "granted") throw new Error("Read permission denied.");
      }
      const file = await h.getFile();
      await openFile(file, h);
      return;
    } catch (err) {
      alert(`Cannot reopen\n\n${rec.name}\n${err}`);
      return;
    }
  }
  alert(`"${rec.name}" can't be reopened automatically — open it from the picker.`);
  openPicker();
}

function toggleRecent() {
  if (recentVisible()) hideRecent();
  else showRecent();
}

// ---------- UI text scaling (chrome only) ----------
function applyUiScaleVar(s) {
  document.documentElement.style.setProperty("--ui-scale", s);
}
function applyUiScale(s) {
  uiScale = Math.max(0.6, Math.min(s, 3.0));
  applyUiScaleVar(uiScale);
  if (doc) {
    record.uiScale = uiScale;
    save();
  }
  setStatus(`UI text ${Math.round(uiScale * 100)}%`);
  clearTimeout(uiMsgJob);
  uiMsgJob = setTimeout(updateStatus, 1200);
}
const uiScaleUp = () => applyUiScale(uiScale * 1.1);
const uiScaleDown = () => applyUiScale(uiScale * 0.9);
const uiScaleReset = () => applyUiScale(1.0);

// ---------- page color theme (global) ----------
const PAGE_THEMES = ["white", "off-white", "dark"];
function applyPageTheme(theme) {
  // CSS keys "sepia" to the off-white look.
  document.body.dataset.pageTheme = theme === "off-white" ? "sepia" : theme;
}
function loadPageTheme() {
  try {
    return localStorage.getItem("pageTheme") || "white";
  } catch (_) {
    return "white";
  }
}
function cyclePageTheme() {
  const cur = loadPageTheme();
  const next = PAGE_THEMES[(PAGE_THEMES.indexOf(cur) + 1) % PAGE_THEMES.length] || "white";
  applyPageTheme(next);
  try {
    localStorage.setItem("pageTheme", next);
  } catch (_) {}
  setStatus(`Page color: ${next}`);
  clearTimeout(uiMsgJob);
  uiMsgJob = setTimeout(updateStatus, 1200);
}

// ---------- opening files ----------
async function openFile(file, handle) {
  let buf;
  try {
    buf = await file.arrayBuffer();
    const newDoc = await PdfDoc.open(buf);
    if (doc) doc.destroy();
    doc = newDoc;
  } catch (err) {
    alert(`Cannot open PDF\n\n${file.name}\n${err}`);
    return;
  }
  const key = state.fileKey(file.name, file.size);
  record =
    (await state.getFileState(key)) ||
    state.defaultRecord(key, file.name, file.size);
  record.name = file.name;
  record.size = file.size;
  if (handle) record.handle = handle;

  record.rotation = record.rotation || 0; // default for records saved pre-rotation
  uiScale = record.uiScale || 1.0;
  applyUiScaleVar(uiScale);
  page = Math.min(Math.max(record.page || 0, 0), doc.pageCount - 1);

  backStack = []; // saved positions belong to the previous document
  search = null; // so does the last search; also cancel any page scan
  searchSeq++;
  document.body.classList.remove("searching");
  closeSearchPrompt();
  hintEl.classList.add("hidden");
  document.title = `${file.name} — pdfreader`;
  await renderCurrent();
  showToolbar(); // briefly show controls, then auto-hide while reading
  save();
}

async function openFromHandle(handle) {
  const file = await handle.getFile();
  await openFile(file, handle);
}

async function openPicker() {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: "PDF", accept: { "application/pdf": [".pdf"] } }],
      });
      await openFromHandle(handle);
    } catch (_) {
      /* user cancelled */
    }
  } else {
    fileInput.click();
  }
}

function isPdf(file) {
  return (
    file &&
    (file.type === "application/pdf" ||
      file.name.toLowerCase().endsWith(".pdf"))
  );
}

function save() {
  if (!doc || !record) return;
  record.page = page;
  state.putFileState(record);
}

// ---------- OS file handler ("Open with pdfreader") ----------
function setupLaunchQueue() {
  if (!("launchQueue" in window)) return;
  // When the OS opens a PDF with this app, the file arrives here as a
  // FileSystemFileHandle.
  window.launchQueue.setConsumer(async (params) => {
    if (!params || !params.files || !params.files.length) return;
    try {
      const handle = params.files[0];
      const file = await handle.getFile();
      await openFile(file, handle);
    } catch (err) {
      console.error(err);
    }
  });
}

// ---------- keyboard ----------
function onKeyDown(e) {
  const k = e.key;
  const ctrl = e.ctrlKey || e.metaKey;

  // While the search prompt is open, its input handles every key itself.
  if (searchPromptVisible()) return;

  // While the recent-files popup is open, keys navigate it (and nothing else).
  if (recentVisible()) {
    if (k === "Escape" || k === "O") return done(e, hideRecent);
    if (k === "ArrowDown" || k === "j") return done(e, () => recentMove(1));
    if (k === "ArrowUp" || k === "k") return done(e, () => recentMove(-1));
    if (k === "Enter") return done(e, () => openRecentItem(recentItems[recentSel]));
    if (k === "Home") return done(e, () => { recentSel = 0; renderRecent(); });
    if (k === "End") return done(e, () => { recentSel = recentItems.length - 1; renderRecent(); });
    if (!ctrl) e.preventDefault(); // swallow other keys so the page doesn't react
    return;
  }

  // While the contents popup is open, keys navigate it (and nothing else).
  if (tocVisible()) {
    if (k === "Escape" || k === "c") return done(e, hideToc);
    if (k === "ArrowDown" || k === "j") return done(e, () => tocMove(1));
    if (k === "ArrowUp" || k === "k") return done(e, () => tocMove(-1));
    if (k === "Enter") return done(e, () => tocJump(tocSel));
    if (k === "Home") return done(e, () => { tocSel = 0; renderToc(); });
    if (k === "End") return done(e, () => { tocSel = tocItems.length - 1; renderToc(); });
    if (!ctrl) e.preventDefault(); // swallow other keys so the page doesn't react
    return;
  }

  // Alt+Left (browser-style Back) returns from a followed link. Checked before
  // the bare ArrowLeft case below, which would otherwise turn the page.
  if (e.altKey && k === "ArrowLeft") return done(e, goBack);

  if (ctrl) {
    if (k === "+" || k === "=") return done(e, uiScaleUp);
    if (k === "-") return done(e, uiScaleDown);
    if (k === "0") return done(e, uiScaleReset);
    if (k === "f" || k === "F") return done(e, nextPage); // override Find
    if (k === "b" || k === "B") return done(e, prevPage);
    if (k === "ArrowRight") return done(e, nextPage);
    if (k === "ArrowLeft") return done(e, prevPage);
    return; // leave other Ctrl combos to the browser
  }

  switch (k) {
    case "o": return done(e, openPicker);
    case "O": return done(e, toggleRecent); // Shift+O: Open Recent
    case ":": return done(e, gotoDialog);
    case "g": return done(e, onGKey);
    case "G": return done(e, lastPage);
    case " ":
    case "PageDown": return done(e, nextPage);
    case "PageUp": return done(e, prevPage);
    case "Home": return done(e, firstPage);
    case "End": return done(e, lastPage);
    case "+":
    case "=": return done(e, zoomIn);
    case "-": return done(e, zoomOut);
    case "W": return done(e, fitWidth);
    case "H": return done(e, fitHeight);
    case "f": return done(e, customScaleDialog);
    case "r": return done(e, rotateCW);
    case "R": return done(e, rotateCCW);
    case "t": return done(e, cyclePageTheme);
    case "c": return done(e, toggleToc);
    case "h": return done(e, () => panX(-1));
    case "l": return done(e, () => panX(1));
    case "j": return done(e, () => panY(1));
    case "k": return done(e, () => panY(-1));
    case "ArrowLeft": return done(e, prevPage);
    case "ArrowRight": return done(e, nextPage);
    case "ArrowUp": return done(e, () => panY(-1));
    case "ArrowDown": return done(e, () => panY(1));
    case "?": return done(e, toggleHelp);
    case "F1": return done(e, toggleHelp);
    case "q": return done(e, () => window.close());
    // Esc closes Help if it is open; otherwise it hides the search highlights.
    case "Escape": return done(e, () => (helpEl.classList.contains("show") ? hideHelp() : hideSearchHighlights()));
    case "/": return done(e, openSearchPrompt);
    case "n": return done(e, () => searchStep(1));
    case "N": return done(e, () => searchStep(-1));
    case "Backspace": return done(e, goBack);
  }
}

function done(e, fn) {
  e.preventDefault();
  fn();
}

// ---------- drag & drop ----------
function setupDnD() {
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    document.body.classList.add("dragging");
  });
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null) document.body.classList.remove("dragging");
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault(); // stop Chrome from opening the PDF itself
    document.body.classList.remove("dragging");
    let handle = null;
    let file = null;
    const items = e.dataTransfer.items;
    if (items && items[0]) {
      if (items[0].getAsFileSystemHandle) {
        const h = await items[0].getAsFileSystemHandle();
        if (h && h.kind === "file") {
          handle = h;
          file = await h.getFile();
        }
      }
      if (!file) file = items[0].getAsFile();
    } else if (e.dataTransfer.files[0]) {
      file = e.dataTransfer.files[0];
    }
    if (isPdf(file)) openFile(file, handle);
  });
}

// ---------- install prompt ----------
let deferredPrompt = null;
function setupInstall() {
  // Fires only when the browser deems the app installable (https/localhost, not
  // incognito, manifest + SW valid). Gives an in-app button so the user need not
  // hunt through Chrome's menus.
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installEl.classList.add("show");
  });
  installEl.addEventListener("click", async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;
    installEl.classList.remove("show");
  });
  window.addEventListener("appinstalled", () =>
    installEl.classList.remove("show")
  );
}

// ---------- touch toolbar ----------
// On-screen controls so the app is fully usable without a keyboard (e.g. iPad).
// Each button just calls the same function as its keyboard shortcut.
let toolbarHideJob = null;

function showToolbar(autoHide = true) {
  toolbarEl.classList.add("show");
  clearTimeout(toolbarHideJob);
  // Auto-hide only while reading; keep it up when no file is open so the Open
  // button stays reachable.
  if (autoHide && doc) toolbarHideJob = setTimeout(hideToolbar, 3500);
}

function hideToolbar() {
  clearTimeout(toolbarHideJob);
  toolbarEl.classList.remove("show");
  closeMore();
}

function toggleToolbar() {
  if (toolbarEl.classList.contains("show")) hideToolbar();
  else showToolbar();
}

function closeMore() {
  tbMoreEl.classList.remove("show");
  const moreBtn = toolbarEl.querySelector('[data-act="more"]');
  if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
}

const TOOLBAR_ACTIONS = {
  open: openPicker,
  recent: toggleRecent,
  prev: prevPage,
  next: nextPage,
  goto: gotoDialog,
  zoomout: zoomOut,
  zoomin: zoomIn,
  fitwidth: fitWidth,
  fitheight: fitHeight,
  rotate: rotateCW,
  toc: toggleToc,
  theme: cyclePageTheme,
  help: toggleHelp,
  search: openSearchPrompt,
  searchprev: () => searchStep(-1),
  searchnext: () => searchStep(1),
};

function setupToolbar() {
  toolbarEl.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "more") {
      const open = tbMoreEl.classList.toggle("show");
      btn.setAttribute("aria-expanded", open ? "true" : "false");
      showToolbar(); // keep the bar up while the menu is open
      return;
    }
    const fn = TOOLBAR_ACTIONS[act];
    if (fn) fn();
    closeMore();
    if (doc) showToolbar(); // refresh the auto-hide timer after acting
  });
}

// ---------- touch gestures ----------
function touchDist(a, b) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function setupTouch() {
  const TAP_MOVE = 10; // px: max movement to still count as a tap
  const TAP_TIME = 300; // ms: max duration for a tap
  const SWIPE_MIN = 60; // px: min horizontal travel for a swipe page-turn

  let startX = 0, startY = 0, startT = 0;
  let moved = false;
  let mode = null; // null | "drag" (1 finger) | "pinch" (2 fingers)
  let pinchStartDist = 0;
  let pinchStartFactor = 1;
  let pinchRatio = 1;

  // True when the page is wider than the viewport: horizontal drags must pan
  // (native scroll), so we don't steal them for page-turns.
  const hScrollable = () => viewportEl.scrollWidth > viewportEl.clientWidth + 1;

  viewportEl.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) {
      mode = "pinch";
      pinchStartDist = touchDist(e.touches[0], e.touches[1]);
      pinchRatio = 1;
      currentFactor().then((f) => (pinchStartFactor = f));
      e.preventDefault();
      return;
    }
    if (e.touches.length === 1) {
      mode = "drag";
      const t = e.touches[0];
      startX = t.clientX;
      startY = t.clientY;
      startT = e.timeStamp;
      moved = false;
    }
  }, { passive: false });

  viewportEl.addEventListener("touchmove", (e) => {
    if (mode === "pinch" && e.touches.length === 2) {
      e.preventDefault(); // own the gesture; don't let the browser zoom/scroll
      const d = touchDist(e.touches[0], e.touches[1]);
      if (pinchStartDist > 0) {
        pinchRatio = Math.max(0.2, Math.min(d / pinchStartDist, 8));
        // Cheap live preview; the real re-render commits on touchend. Scale the
        // wrap (canvas + text overlay together) so they stay aligned.
        pageWrapEl.style.transformOrigin = "center center";
        pageWrapEl.style.transform = `scale(${pinchRatio})`;
      }
      return;
    }
    if (mode === "drag" && e.touches.length === 1) {
      const t = e.touches[0];
      if (Math.abs(t.clientX - startX) > TAP_MOVE ||
          Math.abs(t.clientY - startY) > TAP_MOVE) {
        moved = true; // native scroll handles the actual panning
      }
    }
  }, { passive: false });

  viewportEl.addEventListener("touchend", (e) => {
    if (mode === "pinch") {
      const ratio = pinchRatio;
      pageWrapEl.style.transform = "";
      if (doc && Math.abs(ratio - 1) > 0.02) setCustom(pinchStartFactor * ratio);
      if (e.touches.length === 0) mode = null;
      return;
    }
    if (mode !== "drag") return;
    mode = null;
    const t = e.changedTouches[0];
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    const dt = e.timeStamp - startT;

    // Tap: little movement, quick. Edge zones turn pages (when not panning a
    // wide page); the center toggles the toolbar.
    if (!moved && dt < TAP_TIME) {
      // A tap on a link: leave the synthesized click alone so the <a> follows
      // the link, and don't also treat the tap as a page turn / toolbar toggle.
      if (e.target.closest && e.target.closest("#link-layer a")) return;
      const w = viewportEl.clientWidth;
      const x = t.clientX;
      e.preventDefault(); // suppress the synthesized click / ghost tap
      if (!hScrollable() && x < w * 0.25) prevPage();
      else if (!hScrollable() && x > w * 0.75) nextPage();
      else toggleToolbar();
      return;
    }
    // Horizontal swipe → page turn, unless the page is panning horizontally.
    if (!hScrollable() && Math.abs(dx) > SWIPE_MIN && Math.abs(dx) > Math.abs(dy)) {
      if (dx < 0) nextPage();
      else prevPage();
    }
  }, { passive: false });

  // iOS Safari pinch fallback — scoped to the viewport only, so the rest of the
  // page and non-iOS platforms are unaffected.
  viewportEl.addEventListener("gesturestart", (e) => e.preventDefault());
  viewportEl.addEventListener("gesturechange", (e) => e.preventDefault());
}

// ---------- init ----------
async function init() {
  applyUiScaleVar(1);
  applyPageTheme(loadPageTheme());
  helpEl.innerHTML = helpHTML();
  updateStatus();
  setupInstall();
  setupLaunchQueue();

  window.addEventListener("keydown", onKeyDown);
  searchInputEl.addEventListener("keydown", onSearchInputKey);
  searchInputEl.addEventListener("blur", closeSearchPrompt);
  setupDnD();
  setupToolbar();
  setupTouch();
  showToolbar(false); // visible at the empty state so Open is reachable
  fileInput.addEventListener("change", () => {
    const f = fileInput.files[0];
    if (f) openFile(f, null);
    fileInput.value = "";
  });
  // Re-fit whenever the viewport box actually changes size. This covers window
  // resizes and device rotation, but also the case that made pages open
  // "shortened": the viewport can report a transient smaller height right after
  // a file opens (layout not yet settled, or the mobile browser's address bar
  // still animating), so the one-shot measurement in effectiveScale() fits the
  // page too short. Observing the box means whatever height it finally settles
  // to, the page re-fits to it — no reliance on a resize event that never fires
  // for the open-timing case. Guarded by lastV* so redundant callbacks (the
  // observer fires once on observe, and after every render) don't re-render.
  const onViewportResize = () => {
    if (!doc) return;
    if (record.scaleMode !== FIT_WIDTH && record.scaleMode !== FIT_HEIGHT) return;
    if (viewportEl.clientWidth === lastVW && viewportEl.clientHeight === lastVH) return;
    clearTimeout(resizeJob);
    resizeJob = setTimeout(renderCurrent, 80);
  };
  if (window.ResizeObserver) {
    new ResizeObserver(onViewportResize).observe(viewportEl);
  } else {
    window.addEventListener("resize", onViewportResize);
  }
  helpEl.addEventListener("click", hideHelp);
  tocEl.addEventListener("click", (e) => {
    if (e.target === tocEl) hideToc(); // click the backdrop (not a row) to close
  });
  recentEl.addEventListener("click", (e) => {
    if (e.target === recentEl) hideRecent(); // backdrop click closes
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }
  // No auto-resume: the app starts at the open prompt. A file is opened only via
  // the OS file handler (setupLaunchQueue), the picker (o), or drag-drop.
}

init();
