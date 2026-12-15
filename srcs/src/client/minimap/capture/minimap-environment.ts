import {
  MINIMAP_PUBLICATION_ATTRIBUTES,
  MASCOT_OPACITY_PROPERTY,
  DSL_AMBIENT_ATTRIBUTE,
} from "../../../shared/minimap/minimap-publication-inputs.mjs";
import {
  contextOutlineAttributes,
  contextOutlineWidthProperty,
} from "../../reader/outline/context-outline-layout";
const copied = new WeakMap<HTMLElement, { signature: string; names: string[] }>();
export const minimapPublicationBindings = () =>
  [document.documentElement, document.body].map((node) =>
    Object.fromEntries(MINIMAP_PUBLICATION_ATTRIBUTES.map((name) => [name, node.getAttribute(name)])),
  );
const runtimeClasses = /* @__PURE__ */ new Set([
  "is-booting",
  "boot-ready",
  "boot-failed",
  "is-restyling",
  "code-light",
  "code-dark",
  "has-region-scrollbars",
  "is-drag-scrolling",
  "has-dsl-detail",
  "tb-hidden",
  "mascot-off",
  "has-gg-focus",
  "primary-symbols-visible",
  "secondary-symbols-hidden",
]);
const metadataAttributes = /* @__PURE__ */ new Set([
  "data-theme",
  "data-native-minimap",
  "data-page-version",
  "data-theme-storage-key",
  "data-initial-visual-ready",
  "data-airi-symbols-ready",
  "aria-busy",
  DSL_AMBIENT_ATTRIBUTE,
]);
const defaultAttributes: Record<string, string> = {
  "data-page-kind": "document",
  "data-brand": "pink",
  "data-appearance": "instrument",
};
export const minimapAuthorClasses = (value: string) =>
  value
    .split(/\s+/)
    .filter((name) => name && !runtimeClasses.has(name))
    .sort()
    .join(" ");
/** Reader lifecycle flags have their own transactions. Other root attributes
 * can select author rules and must invalidate prepared geometry and pixels. */
export function minimapEnvironmentAttribute(name: string, includeContextOutline = true): boolean {
  return (
    !metadataAttributes.has(name) &&
    // Touch targets and compact spacing affect both flow and raster pixels.
    (!name.startsWith("data-reader-") || name === "data-reader-touch" || name === "data-reader-compact") &&
    !/^on/iu.test(name) &&
    (includeContextOutline || !contextOutlineAttributes.includes(name))
  );
}
export function minimapAuthorInlineStyle(cssText: string, includeContextOutline = true) {
  const style = document.createElement("span").style;
  style.cssText = cssText;
  style.removeProperty(MASCOT_OPACITY_PROPERTY);
  style.removeProperty("overflow-anchor");
  if (!includeContextOutline) style.removeProperty(contextOutlineWidthProperty);
  return style;
}
/** Keep the source selectors and inheritance in the mirror, including local
 * component controls. The outer camera overrides only its physical boxes. */
export function copyMinimapEnvironment(
  source: HTMLElement,
  target: HTMLElement,
  layout: Record<string, string>,
): void {
  const attributes = [...source.attributes].filter(
    ({ name }) =>
      name !== DSL_AMBIENT_ATTRIBUTE &&
      !/^on/iu.test(name) &&
      !["hidden", "inert", "contenteditable"].includes(name),
  );
  const signature = JSON.stringify([attributes.map((attr) => [attr.name, attr.value]), layout]);
  const previous = copied.get(target);
  if (previous?.signature === signature) return;
  const values = new Map(
    attributes
      .filter((attr) => attr.name !== "style")
      .map(({ name, value }) => [name === "id" ? "data-minimap-origin-id" : name, value]),
  );
  for (const name of previous?.names ?? []) if (!values.has(name)) target.removeAttribute(name);
  for (const [name, value] of values)
    if (target.getAttribute(name) !== value) target.setAttribute(name, value);
  // The document briefly disables scroll anchoring during fold transactions.
  // The mirror's independent camera has no native reading anchor to copy.
  const style = minimapAuthorInlineStyle(source.style.cssText);
  for (const [name, value] of Object.entries(layout)) style.setProperty(name, value);
  for (const name of [...target.style]) if (!style.getPropertyValue(name)) target.style.removeProperty(name);
  for (const name of [...style])
    if (
      target.style.getPropertyValue(name) !== style.getPropertyValue(name) ||
      target.style.getPropertyPriority(name) !== style.getPropertyPriority(name)
    )
      target.style.setProperty(name, style.getPropertyValue(name), style.getPropertyPriority(name));
  const names = [...values.keys()];
  copied.set(target, { signature, names });
}

/** The article can inherit chrome metrics from #app instead of the root. */
export function minimapReaderChrome(
  article = document.querySelector<HTMLElement>("article.content"),
): string {
  return article ? getComputedStyle(article).getPropertyValue("--topbar-h").trim() : "";
}

/** Inline inheritance also participates in profile selection and the build
 * cache key. The live DOM map tracks Context columns on their owning rows;
 * full-document captures still bind them as part of the environment. */
export function minimapAuthorEnvironment(includeContextOutline = true): string {
  const metric = (value: string) =>
    value
      .trim()
      .replace(
        /^([+-]?(?:\d*\.)?\d+)([a-z%]*)$/iu,
        (_, number, unit) => String(Number(number)) + unit.toLowerCase(),
      );
  const readerChrome = minimapReaderChrome();
  return JSON.stringify(
    [document.documentElement, document.body].map((source) => {
      const style = minimapAuthorInlineStyle(source.style.cssText, includeContextOutline);
      const controls = ["--font-scale", "--code-font-scale", "--dsl-font-scale"];
      const metrics = ["--topbar-h", "--rail-w", "--thumb-min"];
      for (const name of [...controls, ...metrics]) style.removeProperty(name);
      const computed = getComputedStyle(source);
      const identity: any[] = [
        source.id,
        source.lang,
        source.dir,
        [...style]
          .sort()
          .map((name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)]),
        metrics.map((name) => [name, metric(computed.getPropertyValue(name))]),
      ];
      // #app can override the root's fallback. Capture the article's actual
      // inheritance, including when the search toolbar occupies another row.
      if (source === document.documentElement) identity.push({ readerChrome });
      const classes = minimapAuthorClasses(source.className).split(" ").filter(Boolean);
      const attributes = [...source.attributes]
        .filter(
          ({ name, value }) =>
            !["id", "lang", "dir", "class", "style"].includes(name) &&
            minimapEnvironmentAttribute(name, includeContextOutline) &&
            defaultAttributes[name] !== value,
        )
        .map(({ name, value }) => [name, value])
        .sort(([a], [b]) => a.localeCompare(b));
      if (classes.length || attributes.length) identity.push({ classes, attributes });
      return identity;
    }),
  );
}
