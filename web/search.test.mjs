// Unit tests for search.js. Run: node --test web/search.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { compileQuery, buildPageIndex, findMatches, matchToItemRanges } from "./search.js";

const items = (...strs) =>
  strs.map((s) => (typeof s === "string" ? { str: s, hasEOL: false } : s));

const find = (pattern, its) => findMatches(buildPageIndex(its), compileQuery(pattern));

test("empty or whitespace-only pattern compiles to null", () => {
  assert.equal(compileQuery(""), null);
  assert.equal(compileQuery("   "), null);
  assert.equal(compileQuery(undefined), null);
});

test("smartcase: lowercase pattern ignores case", () => {
  assert.equal(find("foo", items("Foo FOO foo")).length, 3);
});

test("smartcase: pattern with uppercase is case-sensitive", () => {
  assert.deepEqual(find("Foo", items("foo Foo FOO")), [{ start: 4, end: 7 }]);
});

test("RegExp metacharacters match literally", () => {
  assert.equal(find("a.b", items("axb a.b")).length, 1);
  assert.equal(find("(x)", items("x (x)")).length, 1);
  assert.equal(find("a-b/c", items("a-b/c")).length, 1);
  assert.equal(find("[1]*", items("[1]* [1]]")).length, 1);
});

test("whitespace collapses, including across a hasEOL item", () => {
  const its = items({ str: "hello", hasEOL: true }, { str: "world", hasEOL: false });
  const idx = buildPageIndex(its);
  assert.equal(idx.text, "hello world");
  assert.equal(find("hello world", its).length, 1);
  assert.equal(find("a b", items("a   \t b")).length, 1);
  assert.equal(find("a   b", items("a b")).length, 1);
});

test("a match spanning two items maps to two item ranges", () => {
  const its = items({ str: "foo ba", hasEOL: false }, { str: "r baz", hasEOL: false });
  const idx = buildPageIndex(its);
  const [m] = findMatches(idx, compileQuery("bar"));
  assert.deepEqual(matchToItemRanges(idx, m), [
    { item: 0, start: 4, end: 6 },
    { item: 1, start: 0, end: 1 },
  ]);
});

test("separator space from hasEOL is not mapped to any item", () => {
  const its = items({ str: "ab", hasEOL: true }, { str: "cd", hasEOL: false });
  const idx = buildPageIndex(its);
  const [m] = findMatches(idx, compileQuery("b c"));
  assert.deepEqual(matchToItemRanges(idx, m), [
    { item: 0, start: 1, end: 2 },
    { item: 1, start: 0, end: 1 },
  ]);
});

test("collapsed whitespace inside one item stays one contiguous range", () => {
  const its = items("x a   b y");
  const idx = buildPageIndex(its);
  const [m] = findMatches(idx, compileQuery("a b"));
  assert.deepEqual(matchToItemRanges(idx, m), [{ item: 0, start: 2, end: 7 }]);
});

test("case-insensitive match indices index the original text", () => {
  assert.deepEqual(find("école", items("xÉCOLE")), [{ start: 1, end: 6 }]);
});
