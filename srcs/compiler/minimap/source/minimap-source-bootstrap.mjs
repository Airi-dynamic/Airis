/** The site's immutable body is prepared separately. A sidecar arriving during
 * covered startup can install these slots; later geometry is adopted by the
 * live reader. Profile changes disable the associated media rules. */
export function installSourceGeometry(profiles) {
  const root = document.documentElement,
    css = getComputedStyle(root),
    article = document.querySelector(".content");
  if (
    !article ||
    document.querySelector("[data-reader-source-geometry]") ||
    ["--font-scale", "--code-font-scale", "--dsl-font-scale"].some(
      (name) => Math.abs((parseFloat(css.getPropertyValue(name)) || 1) - 1) > 0.0001,
    )
  )
    return;
  const children = (node) =>
    [...node.children].filter(
      (child) =>
        !["SCRIPT", "STYLE", "TEMPLATE"].includes(child.tagName) &&
        !child.classList.contains("ctx-stage-nav"),
    );
  const resolve = (id) => {
    if (!id.startsWith("flow:")) return document.getElementById(id);
    let node = article;
    for (const part of id.slice(5).split(".")) {
      node = children(node)[Number(part)];
      if (!node) return null;
      if (node.classList.contains("airi-code-frame"))
        node = children(node).find((child) => child.tagName === "PRE") ?? node;
    }
    return node;
  };
  const prepared = profiles.find(
    (value) => matchMedia(value.media).matches && value.theme === root.dataset.theme,
  );
  if (!prepared) return;
  const rules = [];
  for (const [id, height] of prepared.rows) {
    const node = resolve(id);
    if (!node) continue;
    const token = "runtime-" + rules.length;
    node.setAttribute("data-reader-flow-slot", token);
    rules.push(
      'html[data-reader-initial-flow="runtime"][data-theme="' +
        prepared.theme +
        '"] .content [data-reader-flow-slot="' +
        token +
        '"]{block-size:' +
        height +
        "px;content-visibility:auto}",
    );
  }
  if (!rules.length) return;
  const style = document.createElement("style");
  style.dataset.readerSourceGeometry = "";
  style.textContent = "@media " + prepared.media + "{" + rules.join("") + "}";
  document.head.append(style);
  root.dataset.readerInitialFlow = "runtime";
}
export function sourceGeometryRuntime(profiles) {
  const plans = profiles
    .filter(
      (prepared) =>
        prepared.initialSource !== false &&
        [prepared.profile.fontScale, prepared.profile.codeFontScale, prepared.profile.dslFontScale].every(
          (value) => value === 1,
        ),
    )
    .map((prepared) => ({
      theme: prepared.profile.theme,
      media:
        "(width:" +
        (prepared.profile.viewportCssWidth ?? prepared.profile.viewportWidth) +
        "px) and (height:" +
        (prepared.profile.viewportCssHeight ?? prepared.profile.viewportHeight) +
        "px) and (resolution:" +
        (prepared.profile.dpr ?? 1) +
        "dppx)",
      rows: prepared.rows
        .filter((row) => row.visible && row.slot && row.top >= 4 * prepared.profile.viewportHeight)
        .map((row) => [row.id, Math.max(0, row.height - row.slot.inset)]),
    }))
    .filter((plan) => plan.rows.length);
  if (!plans.length) return "";
  const wire = JSON.stringify(plans).replaceAll("<", "\\u003c");
  return (
    '<script type="application/json" id="reading-source-geometry">' +
    wire +
    "</script><script>(" +
    installSourceGeometry.toString() +
    ")(" +
    'JSON.parse(document.getElementById("reading-source-geometry").textContent));</script>'
  );
}
