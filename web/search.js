// Text search over a PDF page's extracted text (PDF.js getTextContent items).
// Pure functions, no DOM: app.js maps the item ranges returned here onto the
// text layer's spans (span i == text item i that has a `str`).

const WS = /\s/u;

// Compile a vim-style search pattern: literal substring, smartcase (case-
// insensitive unless the pattern contains an uppercase letter), whitespace runs
// collapsed to one space. Returns a global RegExp, or null for an empty pattern.
// The `i` flag uses simple case folding, so match indices stay indices into the
// searched string (a lowercased copy would not: "İ".toLowerCase() has length 2).
export function compileQuery(pattern) {
  const p = (pattern || "").replace(/\s+/gu, " ").trim();
  if (!p) return null;
  const caseSensitive = p !== p.toLowerCase();
  const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, caseSensitive ? "gu" : "giu");
}

// Build a searchable index of one page from its text items (only those with a
// `str`, in order — the same items PDF.js's TextLayer turns into spans).
// Returns { text, item, offset }: `text` is the page text with whitespace runs
// collapsed to one space (an item with hasEOL contributes a separator space);
// item[k] / offset[k] give the source item index and UTF-16 offset of text[k],
// with item -1 for a synthesized separator space.
export function buildPageIndex(items) {
  let total = 0;
  for (const it of items) total += it.str.length + 1;
  const item = new Int32Array(total);
  const offset = new Int32Array(total);
  const chars = [];
  let lastWasSpace = true; // suppress leading whitespace
  const push = (ch, i, o) => {
    item[chars.length] = i;
    offset[chars.length] = o;
    chars.push(ch);
  };
  items.forEach((it, i) => {
    const s = it.str;
    for (let o = 0; o < s.length; o++) {
      const ch = s[o];
      if (WS.test(ch)) {
        if (!lastWasSpace) push(" ", i, o);
        lastWasSpace = true;
      } else {
        push(ch, i, o);
        lastWasSpace = false;
      }
    }
    if (it.hasEOL && !lastWasSpace) {
      push(" ", -1, 0);
      lastWasSpace = true;
    }
  });
  return {
    text: chars.join(""),
    item: item.subarray(0, chars.length),
    offset: offset.subarray(0, chars.length),
  };
}

// All non-overlapping matches of `re` (from compileQuery) in a page index, as
// [{ start, end }] half-open ranges into index.text.
export function findMatches(index, re) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(index.text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// Map a match onto the source items: [{ item, start, end }] with half-open
// UTF-16 offsets into items[item].str, one entry per item the match touches.
// Synthesized separator spaces (item -1) are dropped.
export function matchToItemRanges(index, match) {
  const out = [];
  let cur = null;
  for (let k = match.start; k < match.end; k++) {
    const i = index.item[k];
    if (i < 0) continue;
    const o = index.offset[k];
    if (cur && cur.item === i) {
      cur.end = o + 1;
    } else {
      cur = { item: i, start: o, end: o + 1 };
      out.push(cur);
    }
  }
  return out;
}
