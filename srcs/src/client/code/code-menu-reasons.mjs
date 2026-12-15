// Cold code and Monaco's shadow-root menu share the same visible chrome.
const cardWidth = (win) => Math.min(280, win.innerWidth * 0.38);
export function codeMenuLeft(menu, x) {
  const win = menu.ownerDocument.defaultView;
  return Math.max(8, Math.min(x, win.innerWidth - menu.offsetWidth - cardWidth(win) - 8));
}

export function installCodeMenuStyle(root) {
  if (root.querySelector("style[data-airi-code-menu]")) return;
  const style = (root.ownerDocument ?? root).createElement("style");
  style.dataset.airiCodeMenu = "";
  style.textContent = `
    .airi-code-menu-chrome {
      --airi-menu-available: #67e798;
      --airi-menu-unavailable: #f56b86;
      --airi-menu-pending: var(--text-dim, #82909e);
      --airi-menu-row-height: max(24px, calc(24px * var(--code-menu-font-scale, 1)));
      width: min(calc(330px * var(--code-menu-font-scale, 1)), calc(100vw - min(280px, 38vw) - 16px));
      min-width: 0 !important;
      box-sizing: border-box;
      border-radius: 0 !important;
    }
    .airi-cold-code-menu {
      position: fixed;
      z-index: 2147483000;
      max-height: calc(100vh - 16px);
      overflow-x: hidden;
      overflow-y: auto;
      padding: 0;
      border: 1px solid var(--border-light, #3c414a);
      background: var(--bg-surface, #1c2027);
      color: var(--text, #d5d9dc);
      box-shadow: 0 8px 20px #0003;
      font: calc(12px * var(--code-menu-font-scale, 1))/1 system-ui;
      text-align: left;
      pointer-events: auto;
    }
    .airi-cold-code-menu .airi-code-menu-row {
      display: flex;
      align-items: center;
      min-height: var(--airi-menu-row-height);
      width: 100%;
      border: 0;
      padding: 0 clamp(10px, 4vw, 30px);
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .airi-cold-code-menu .airi-code-menu-row:not([aria-disabled="true"]):is(:hover,:focus-visible) {
      background: var(--accent-soft, #4a2433);
    }
    .airi-cold-code-menu .airi-code-menu-row[aria-disabled="true"],
    .monaco-menu.airi-code-menu-chrome .airi-code-menu-row[aria-disabled="true"] {
      color: var(--text-secondary, #a3aeb7);
      cursor: default;
    }
    .airi-code-menu-chrome .airi-code-menu-row {
      border-radius: 0 !important;
    }
    .monaco-menu.airi-code-menu-chrome {
      font-size: calc(13px * var(--code-menu-font-scale, 1));
    }
    .monaco-menu.airi-code-menu-chrome .monaco-action-bar.vertical {
      padding-block: 0;
    }
    .monaco-menu.airi-code-menu-chrome .monaco-action-bar.vertical .airi-code-menu-row {
      min-height: var(--airi-menu-row-height);
      height: auto;
    }
    .monaco-menu.airi-code-menu-chrome .monaco-action-bar.vertical .airi-code-menu-label {
      padding-inline: clamp(10px, 4vw, 26px);
    }
    .monaco-menu.airi-code-menu-chrome .monaco-action-bar.vertical .keybinding {
      flex: 0 0 auto;
      padding-inline: clamp(6px, 2vw, 26px);
      white-space: nowrap;
    }
    .airi-cold-code-menu > .airi-code-menu-row,
    .monaco-menu.airi-code-menu-chrome .action-item:has(> .airi-code-menu-row) {
      position: relative;
      --airi-menu-edge: var(--airi-menu-available);
    }
    .airi-cold-code-menu > .airi-code-menu-row[aria-disabled="true"],
    .monaco-menu.airi-code-menu-chrome .action-item:has(> .airi-code-menu-row[aria-disabled="true"]) {
      --airi-menu-edge: var(--airi-menu-unavailable);
    }
    .airi-cold-code-menu > .airi-code-menu-row[data-availability="pending"],
    .monaco-menu.airi-code-menu-chrome .action-item:has(> .airi-code-menu-row[data-availability="pending"]) {
      --airi-menu-edge: var(--airi-menu-pending);
    }
    .airi-cold-code-menu > .airi-code-menu-row::after,
    .monaco-menu.airi-code-menu-chrome .action-item:has(> .airi-code-menu-row)::after {
      content: "";
      position: absolute;
      inset-block: 0;
      inset-inline-end: 0;
      z-index: 1;
      width: 24px;
      background: linear-gradient(
        to left,
        color-mix(in srgb, var(--airi-menu-edge) 32%, transparent),
        color-mix(in srgb, var(--airi-menu-edge) 15%, transparent) 28%,
        color-mix(in srgb, var(--airi-menu-edge) 5%, transparent) 60%,
        transparent
      );
      pointer-events: none;
    }
    .airi-code-menu-chrome .airi-code-menu-label {
      flex: 1 1 auto;
      min-width: 0;
      padding-block: .25em;
      line-height: 1.2;
      overflow-wrap: anywhere;
      white-space: normal;
    }
    .airi-menu-label-original {
      opacity: .48;
      font-size: .88em;
      font-weight: 400;
      margin-inline-start: .65em;
    }
    .airi-cold-code-menu .keybinding {
      flex: 0 0 auto;
      padding-inline-start: 12px;
      opacity: .7;
    }
    .airi-cold-code-menu .airi-code-menu-separator {
      border-block-end: 1px solid var(--border-light, #3c414a);
    }
    .monaco-menu.airi-code-menu-chrome .action-menu-item[role="presentation"]:has(> .action-label.separator:not(.text)) {
      height: 1px;
      margin: 0;
    }
    .monaco-menu.airi-code-menu-chrome .monaco-action-bar.vertical .action-label.separator:not(.text) {
      margin: 0 !important;
      padding: 0;
    }
    /* The next row carries its edge color through the separator’s single pixel. */
    .airi-cold-code-menu > .airi-code-menu-separator + .airi-code-menu-row::after,
    .monaco-menu.airi-code-menu-chrome .action-item:has(> [role="presentation"] > .separator:not(.text))
      + .action-item:has(> .airi-code-menu-row)::after {
      inset-block-start: -1px;
    }
    .airi-cold-code-menu .airi-code-menu-status {
      padding: 4px 12px;
      color: var(--text-secondary, #a3aeb7);
      line-height: 1.4;
    }
    .airi-cold-code-menu .airi-code-menu-status:not([data-error]) {
      /* Keep the live region inside the menu's scroll area. */
      position: absolute;
      inset-block-start: 0;
      inset-inline-start: 0;
      width: 1px;
      height: 1px;
      padding: 0;
      overflow: hidden;
      clip-path: inset(50%);
    }
    .airi-code-menu-reason {
      position: fixed;
      z-index: 1;
      box-sizing: border-box;
      pointer-events: none;
      color: var(--text, #d5d9dc);
      font: calc(12px * var(--code-menu-font-scale, 1))/1.5 system-ui;
      overflow-wrap: anywhere;
      padding: 8px 11px;
      border: 1px solid color-mix(in srgb, var(--border-light, #3c414a) 56%, #f56b86);
      background: color-mix(in srgb, var(--bg-surface, #1c2027) 84%, #f56b86);
      clip-path: inset(0 100% 0 0);
      opacity: 0;
      visibility: hidden;
      transition: clip-path 180ms ease, opacity 180ms ease, visibility 0s linear 180ms;
    }
    .airi-code-menu-reason[data-open] {
      clip-path: inset(0);
      opacity: 1;
      visibility: visible;
      transition-delay: 0s;
    }
    @media (prefers-reduced-motion: reduce) {
      .airi-code-menu-reason { transition: none; }
    }
  `;
  (root.head ?? root).append(style);
}

export function createCodeMenuReasons(menu, owner = menu) {
  const doc = menu.ownerDocument,
    win = doc.defaultView,
    panel = doc.createElement("div");
  panel.className = "airi-code-menu-reason";
  panel.setAttribute("role", "tooltip");
  panel.dataset.searchIgnore = "";
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  let rows = new Map(),
    active;
  function layout() {
    if (!active) return;
    const bounds = menu.getBoundingClientRect(),
      row = active.getBoundingClientRect();
    if (row.bottom <= bounds.top || row.top >= bounds.bottom) {
      show();
      return;
    }
    panel.style.left = bounds.right + "px";
    panel.style.width = cardWidth(win) + "px";
    panel.style.top = Math.max(4, Math.min(row.top, win.innerHeight - panel.offsetHeight - 4)) + "px";
  }
  function show(row) {
    const reason = rows.get(row);
    active = reason ? row : undefined;
    if (!active) {
      panel.removeAttribute("data-open");
      return;
    }
    panel.textContent = reason;
    layout();
    if (active) panel.dataset.open = "";
  }
  const rowAt = (node) => node?.closest?.(".airi-code-menu-row");
  menu.addEventListener(
    "pointerover",
    (event) => {
      const row = rowAt(event.target);
      if (row !== rowAt(event.relatedTarget)) show(row);
    },
    options,
  );
  menu.addEventListener(
    "pointerout",
    (event) => {
      if (active && rowAt(event.target) === active && rowAt(event.relatedTarget) !== active)
        show(rowAt(event.relatedTarget));
    },
    options,
  );
  menu.addEventListener("scroll", layout, { ...options, capture: true });
  win.addEventListener("resize", layout, options);
  owner.append(panel);
  return {
    update(entries) {
      rows = new Map();
      for (const { button, reason, pending } of entries) {
        button.classList.add("airi-code-menu-row");
        button.dataset.availability = pending ? "pending" : reason ? "unavailable" : "available";
        if (reason) {
          button.setAttribute("aria-description", reason);
          rows.set(button, reason);
        } else button.removeAttribute("aria-description");
      }
      show([...rows.keys()].find((row) => row.matches(":hover")));
    },
    dispose() {
      lifetime.abort();
      panel.remove();
    },
  };
}
