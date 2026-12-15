export type SidebarNativeContext = { css: string; html: [string, string][]; body: [string, string][] };
export type SidebarNativeInput = { markup: string; sourceWidth: number };

const sheets = new WeakMap<{ css: string }, CSSStyleSheet | null>();
export function sharedMinimapNativeStyles(context: { css: string }, markup: string) {
  // Adopted sheets follow every DOM stylesheet. Local row sheets need the
  // original reader-before-local cascade, and relative @scope/import ownership
  // must retain a real style owner. Unknown escaped at-rules stay conservative.
  if (
    /<(?:style|link)\b/iu.test(markup) ||
    !context.css ||
    /@(?:import\b|scope\b|[-a-z]*\\)/iu.test(context.css) ||
    !("adoptedStyleSheets" in ShadowRoot.prototype)
  )
    return null;
  if (!sheets.has(context)) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(context.css);
      sheets.set(context, sheet);
    } catch {
      sheets.set(context, null);
    }
  }
  return sheets.get(context) ?? null;
}

/** Every row receives the singleton ancestor tree. Sharing a body would make
 * sibling/:has selectors and inherited typography depend on batch membership. */
export function mountSidebarNativeRow(context: SidebarNativeContext, input: SidebarNativeInput) {
  const stage = document.createElement("div");
  stage.style.cssText =
    "position:fixed;left:0;top:0;height:2048px;z-index:2147483647;contain:layout style;pointer-events:none";
  stage.style.width = input.sourceWidth + "px";
  const shadow = stage.attachShadow({ mode: "open" }),
    style = document.createElement("style"),
    sheet = sharedMinimapNativeStyles(context, input.markup);
  style.textContent = sheet ? "/* shared native reader CSS */" : context.css;
  if (sheet) shadow.adoptedStyleSheets = [sheet];
  const root = document.createElement("html"),
    body = document.createElement("body");
  for (const [name, value] of context.html) root.setAttribute(name, value);
  for (const [name, value] of context.body) body.setAttribute(name, value);
  const template = document.createElement("template");
  template.innerHTML = input.markup;
  const live = template.content.firstElementChild as HTMLElement | null;
  if (!live) throw Error("Missing native sidebar row");
  body.append(live);
  root.append(body);
  shadow.append(style, root);
  document.body.append(stage);
  return { live, dispose: () => stage.remove() };
}
