import { captureNativeFontSettlement } from "../../figures/measurement/native-font-environment";

/** Wait for fonts used by layout, not FontFaceSet.ready's document-load barrier.
 * An unrelated pending script (including a cold Monaco download) can hold the
 * document load event indefinitely even when every required font has loaded. */
export async function waitForLayoutFonts(
  root: ParentNode | ParentNode[] = document,
  timeoutMs = 10000,
  signal?: AbortSignal,
  dependencies?: { include: Iterable<ParentNode> },
): Promise<ReturnType<typeof captureNativeFontSettlement> | undefined> {
  signal?.throwIfAborted();
  const roots = [...(Array.isArray(root) ? root : [root]), ...(dependencies?.include ?? [])];
  const first = roots[0];
  if (!first) return;
  const representative = first instanceof HTMLElement ? first : document.body;
  if (!representative || !document.fonts) return;
  let timer: ReturnType<typeof setTimeout>;
  let abort: (() => void) | undefined;
  const cancelled = signal
    ? new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      })
    : null;
  try {
    representative.getBoundingClientRect();
    if (document.fonts.status === "loaded") {
      if (!dependencies) return;
      // Native layout has already requested the mounted fragment's glyphs.
      // With no outstanding font load, settled faces are a sufficient superset
      // of its dependencies. Do not walk every token and pseudo-element again
      // as each ready component enters the reading window. Unused, unloaded
      // subsets stay outside the proof; a later unrelated load cannot retire it.
      return captureNativeFontSettlement(
        new Set([...document.fonts].filter((face) => face.status === "loaded" || face.status === "error")),
      );
    }
    // Ask the browser to resolve the fragment's actual family/style/glyph
    // combinations. Waiting on every loading face couples this window to
    // unrelated sidebars, source viewers and hidden map preparation.
    const requests = new Map<string, Set<string>>(),
      fonts = new Map<Element, string | null>(),
      contents = new Set<Element>();
    let complete = true,
      generated = false;
    const settlement = (required: Set<FontFace>) => {
      if (!complete) return captureNativeFontSettlement();
      // Native markers/counters need not expose their glyph string. Layout
      // has already asked the browser for their fonts; preserve those actual
      // pending/fallback dependencies without guessing or loading characters.
      if (generated)
        for (const face of document.fonts)
          if (face.status === "loading" || face.status === "error") required.add(face);
      return captureNativeFontSettlement(required);
    };
    const request = (style: CSSStyleDeclaration, text: string) => {
      const font =
        style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      let glyphs = requests.get(font);
      if (!glyphs) requests.set(font, (glyphs = new Set()));
      for (const glyph of text) glyphs.add(glyph);
    };
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const text = walker.currentNode.textContent,
          parent = walker.currentNode.parentElement;
        if (!parent || !text?.trim() || parent.closest("script,style")) continue;
        let font = fonts.get(parent);
        if (font === undefined) {
          const style = getComputedStyle(parent);
          if (style.display === "contents") contents.add(parent);
          font =
            parent.getClientRects().length || contents.has(parent)
              ? style.font || `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
              : null;
          fonts.set(parent, font);
        }
        if (!font) continue;
        if (contents.has(parent)) {
          const range = document.createRange();
          range.selectNode(walker.currentNode);
          if (!range.getClientRects().length) continue;
        }
        let glyphs = requests.get(font);
        if (!glyphs) requests.set(font, (glyphs = new Set()));
        for (const glyph of text) glyphs.add(glyph);
      }
      if (dependencies) {
        const elements = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let element: Element | null =
          root instanceof Element ? root : (elements.nextNode() as Element | null);
        for (; element; element = elements.nextNode() as Element | null) {
          if (element.closest("script,style")) continue;
          const visible = element.getClientRects().length > 0,
            ownStyle = getComputedStyle(element);
          if (!visible && ownStyle.display !== "contents") continue;
          const pseudos = ["::before", "::after"];
          if (visible && ownStyle.display === "list-item") {
            if (ownStyle.listStyleType !== "none") {
              const marker = getComputedStyle(element, "::marker").content;
              if (marker === "normal") generated = true;
              else pseudos.push("::marker");
            }
          }
          for (const pseudo of pseudos) {
            const style = getComputedStyle(element, pseudo),
              content = style.content.replace(/\s*\/\s*""\s*$/u, ""),
              attribute = /^attr\(\s*([-\w]+)\s*\)$/u.exec(content);
            if (["none", "normal", '""', "''"].includes(content)) continue;
            if (!visible) {
              generated = true;
              continue;
            }
            if (attribute) {
              const text = element.getAttribute(attribute[1]);
              if (text) request(style, text);
              continue;
            }
            if (!/^(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')$/u.test(content)) {
              generated = true;
              continue;
            }
            const text = content
              .slice(1, -1)
              .replace(
                /\\(?:([a-f\d]{1,6})\s?|(\r\n|[\n\r\f])|([\s\S]))/giu,
                (_value, hex, newline, literal) =>
                  hex ? String.fromCodePoint(parseInt(hex, 16) || 0xfffd) : newline ? "" : literal,
              );
            if (text) request(style, text);
          }
        }
      }
    }
    if (!requests.size) return dependencies ? settlement(new Set()) : undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Layout font loading timed out")), timeoutMs);
    });
    const settled = await Promise.race([
      Promise.allSettled(
        [...requests].map(([font, glyphs]) => document.fonts.load(font, [...glyphs].join(""))),
      ),
      deadline,
      ...(cancelled ? [cancelled] : []),
    ]);
    signal?.throwIfAborted();
    // Failed faces select the real fallback; native measurement observes it
    // after this scoped batch, without waiting for the document load event.
    representative.getBoundingClientRect();
    if (dependencies) {
      const required = new Set<FontFace>();
      for (const result of settled)
        if (result.status === "fulfilled") for (const face of result.value) required.add(face);
        else complete = false;
      return settlement(required);
    }
  } finally {
    clearTimeout(timer!);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

/** Observe font/scale changes once per layout owner, never per diagram. */
export function observeLayoutTypography(
  change: (transaction?: boolean, fontEvent?: boolean) => void,
  signal: AbortSignal,
): void {
  const read = () =>
    ["--font-scale", "--dsl-font-scale", "--code-font-scale", "--section-indent-size"]
      .map((name) => document.documentElement.style.getPropertyValue(name))
      .join("/") +
    "/" +
    document.documentElement.dataset.theme +
    "/" +
    document.documentElement.dataset.sectionHierarchy;
  let key = read(),
    frame = 0,
    pendingFonts = false;
  const changed = (fontEvent = false) => {
    pendingFonts ||= fontEvent;
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        const fonts = pendingFonts;
        pendingFonts = false;
        if (!signal.aborted) change(false, fonts);
      });
  };
  const observer = new MutationObserver(() => {
    const next = read();
    if (next !== key) {
      key = next;
      changed();
    }
  });
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["style", "data-theme", "data-section-hierarchy"],
  });
  // Explicit reader controls commit source geometry before restoring the text
  // anchor. Owners must join that transaction, instead of doing another reflow
  // one or two animation frames after the reader and minimap have presented it.
  addEventListener(
    "airi:typography-style-change",
    () => {
      const next = read();
      if (next === key) return;
      key = next;
      cancelAnimationFrame(frame);
      frame = 0;
      const fonts = pendingFonts;
      pendingFonts = false;
      change(true, fonts);
    },
    { signal },
  );
  for (const event of ["loadingdone", "loadingerror"])
    document.fonts?.addEventListener(event, () => changed(true), { signal });
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    },
    { once: true },
  );
}
