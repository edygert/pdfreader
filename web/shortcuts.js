// Canonical shortcut list + one-line cheat sheet. Single source of truth, used
// to render the help overlay and the status-line cheats. The deprecated desktop
// app's help.py lists the same keys minus the PWA-only ones (links, search);
// there, ← → pan instead of turning pages.

export const SHORTCUTS = [
  ["Open file", ["o", "drag-drop"]],
  ["Recent files", ["Shift O"]],
  ["Go to page", [":"]],
  ["Table of contents", ["c"]],
  ["Search text (smartcase)", ["/"]],
  ["Next / previous match", ["n", "Shift n"]],
  ["Hide search highlights", ["Esc"]],
  ["Back (after following a link)", ["Backspace", "Alt ←"]],
  ["Next page", ["→", "Ctrl f", "Ctrl →", "Space", "PageDown"]],
  ["Previous page", ["←", "Ctrl b", "Ctrl ←", "PageUp"]],
  ["First page", ["gg", "Home"]],
  ["Last page", ["G", "End"]],
  ["Zoom in", ["+", "="]],
  ["Zoom out", ["-"]],
  ["Fit to width", ["Shift W"]],
  ["Fit to height", ["Shift H"]],
  ["Custom scale (enter %)", ["f"]],
  ["Rotate clockwise / counter", ["r", "Shift r"]],
  ["Page color: white / off-white / dark", ["t"]],
  ["UI text bigger / smaller / reset", ["Ctrl +", "Ctrl -", "Ctrl 0"]],
  ["Pan (when zoomed)", ["h j k l", "↑ ↓"]],
  ["Show this help", ["?", "F1"]],
  ["Close", ["q"]],
];

// Touch gestures (PWA only) — surfaced in the help overlay so iPad users know
// the keyboard-free controls.
export const TOUCH = [
  ["Show / hide toolbar", "Tap the center"],
  ["Follow a link", "Tap it"],
  ["Turn page", "Tap left / right edge, or swipe ◀ ▶"],
  ["Zoom", "Pinch in / out"],
  ["Pan", "Drag with one finger (when zoomed in)"],
  ["Search", "⋯ → Search; ▲ ▼ step through matches"],
  ["Everything else", "Use the on-screen toolbar"],
];

export const CHEATS =
  "o open · O recent · : goto · / search · Ctrl-f/b page · hjkl pan · " +
  "W/H fit · f scale · +/- zoom · r/R rotate · ? help · q quit";

export function helpHTML() {
  const rows = SHORTCUTS.map(
    ([label, keys]) =>
      `<tr><td class="keys">${keys
        .map((k) => `<kbd>${k}</kbd>`)
        .join(" ")}</td><td>${label}</td></tr>`
  ).join("");
  const touchRows = TOUCH.map(
    ([label, gesture]) =>
      `<tr><td class="keys">${gesture}</td><td>${label}</td></tr>`
  ).join("");
  return `<div class="help-card">
    <h2>Keyboard Shortcuts</h2>
    <table>${rows}</table>
    <h2>Touch</h2>
    <table>${touchRows}</table>
    <p class="dim">← → turn pages; ↑ ↓ / hjkl pan when the page is zoomed past the window.
    Click a link in the PDF to follow it; <kbd>Backspace</kbd> returns.
    Select text with the mouse; <kbd>Ctrl</kbd>/<kbd>Cmd</kbd> <kbd>C</kbd> copies it.
    <kbd>/</kbd> searches the whole document, wrapping at the ends; the match is
    case-insensitive unless the pattern contains an uppercase letter.
    Press <kbd>?</kbd> or <kbd>Esc</kbd> to close.</p>
  </div>`;
}
