/** The lazy Monaco runtime installs its immutable base styles before editor initialization. */
export function monacoStyleDescriptor(styles) {
  if (styles == null) return null;
  if (!/^[a-f0-9]{64}$/.test(styles.hash ?? "") || typeof styles.text !== "string")
    throw Error("Invalid Monaco stylesheet resource");
  return {
    hash: styles.hash,
    id: "airi-monaco-styles-" + styles.hash,
    css: styles.text.replaceAll("<", "\\3c "),
  };
}
export function installMonacoStyles(document, styles) {
  const descriptor = monacoStyleDescriptor(styles);
  if (!descriptor) return null;
  const existing = document.getElementById(descriptor.id);
  if (existing) {
    if (
      existing.tagName?.toLowerCase() !== "style" ||
      existing.dataset.airiMonaco !== descriptor.hash ||
      existing.textContent !== descriptor.css
    )
      throw Error("Monaco stylesheet identity conflict");
    return existing;
  }
  const style = document.createElement("style");
  style.id = descriptor.id;
  style.dataset.airiMonaco = descriptor.hash;
  style.textContent = descriptor.css;
  const previousFaces = new Set(document.fonts);
  document.head.append(style);
  // FontFaceSet exposes the CSS-connected faces synchronously with the style.
  // Keep the actual objects on their existing stylesheet owner: the classic
  // editor runtime and the reader need not share a module instance.
  Object.defineProperty(style, "airiMonacoFontFaces", {
    value: new Set([...document.fonts].filter((face) => !previousFaces.has(face))),
  });
  return style;
}

/** Fonts belonging to the already isolated editor stylesheet, not a family blacklist. */
export function monacoFontFaces(document) {
  const faces = new Set();
  for (const style of document.querySelectorAll("style[data-airi-monaco]"))
    for (const face of style.airiMonacoFontFaces ?? []) faces.add(face);
  return faces;
}
