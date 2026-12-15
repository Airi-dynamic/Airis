/** Shared Shiki palettes for the documentation site. */
// Modern workbench surfaces inherit the VS Code Plus TextMate palettes.
// One reader appearance, two VS Code palettes; no legacy token payload.
export const shikiThemes = {
  "instrument-light": "light-plus",
  "instrument-dark": "dark-plus",
};
export const shikiDefaultColor = false;

// Shiki otherwise defaults to a 500 ms wall-clock cutoff per line and silently
// returns partial tokens. A slow core, GC or competing worker must not change
// document colors or lexical state. Cancellation must fail a build explicitly,
// never turn incomplete highlighting into a successful cached artifact.
export const shikiTokenization = Object.freeze({ tokenizeTimeLimit: 0, tokenizeMaxLineLength: 0 });
