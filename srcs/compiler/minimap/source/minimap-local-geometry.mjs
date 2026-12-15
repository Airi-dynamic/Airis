/** Measure native local BCR edges plus actual window scroll. Unknown flow
 * keeps its original BCR result; no coordinates are rounded or quantized. */
export function measureLocalNativeGeometry(
  article,
  roots,
  { policy, styles = [], frozen = [], mutationBefore = [], onObservation = () => {} } = {},
) {
  const saved = { left: scrollX, top: scrollY },
    origin = article.getBoundingClientRect(),
    band = 32768;
  const before = roots.map((root) => {
    const rect = root.getBoundingClientRect();
    return { root, id: root.id || root.dataset.minimapFlowId, rect, coordinates: {} };
  });
  const fallback = (reason = "unsafe-flow") => {
    onObservation({
      local: 0,
      fallback: before.length,
      total: before.length,
      giantRoots: before.filter((row) => row.rect.height > band).length,
      reason,
    });
    return before.map(({ id, rect }) => ({ id, top: rect.top - origin.top, height: rect.height }));
  };
  if (
    !policy?.safe ||
    document.scrollingElement !== document.documentElement ||
    (typeof visualViewport !== "undefined" &&
      (visualViewport.scale !== 1 || visualViewport.offsetTop !== 0 || visualViewport.offsetLeft !== 0))
  )
    return fallback(policy?.safe ? "unsupported-scroll-root" : (policy?.reason ?? "unproved-host"));
  const fixed = new Set(frozen),
    known = new Map(styles),
    insideFixed = (node) => {
      for (let p = node.parentElement; p && p !== article; p = p.parentElement) if (fixed.has(p)) return true;
      return false;
    };
  try {
    const old = new Set(mutationBefore);
    if (policy.mutations)
      for (const [node] of styles) if (old.has(node) || node.matches(policy.mutations)) known.delete(node);
  } catch {
    return fallback();
  }
  const observe = (node) => {
    let css = known.get(node);
    if (css) return css;
    const value = getComputedStyle(node);
    css = {};
    for (const key of [
      "position",
      "transform",
      "translate",
      "rotate",
      "scale",
      "perspective",
      "filter",
      "backdropFilter",
      "zoom",
      "writingMode",
      "overflowX",
      "overflowY",
      "contentVisibility",
      "animationName",
      "transitionDuration",
      "transitionProperty",
      "scrollSnapType",
    ])
      css[key] = value[key];
    known.set(node, css);
    return css;
  };
  const relevant = (node) => node === article || article.contains(node) || node.contains(article);
  const moving = (css) =>
    css.animationName !== "none" ||
    (css.transitionDuration.split(",").some((value) => parseFloat(value) > 0) &&
      css.transitionProperty
        .split(",")
        .some(
          (value) =>
            !/^(?:color|background(?:-.+)?|border(?:-.+)?-color|box-shadow|text-shadow|opacity|z-index|outline(?:-.+)?)$/u.test(
              value.trim(),
            ),
        ));
  try {
    for (const selector of policy.dynamic ?? [])
      for (const node of document.querySelectorAll(selector))
        if (relevant(node) && !insideFixed(node)) return fallback();
    for (const { selector, pseudo } of policy.visibility ?? [])
      for (const node of document.querySelectorAll(selector))
        if (relevant(node) && !insideFixed(node) && !fixed.has(node)) {
          const css = pseudo ? getComputedStyle(node, pseudo) : observe(node);
          if (css.contentVisibility === "auto") return fallback();
        }
    for (const { selector, pseudo } of policy.temporal ?? [])
      for (const node of document.querySelectorAll(selector))
        if (relevant(node) && !insideFixed(node) && !(pseudo && fixed.has(node))) {
          const css = pseudo ? getComputedStyle(node, pseudo) : observe(node);
          if (moving(css)) return fallback();
        }
  } catch {
    return fallback();
  }
  // Hidden intrinsic roots must really have taken effect (an author !important
  // may otherwise leave an auto subtree that changes layout while scrolling).
  for (const root of fixed) if (getComputedStyle(root).contentVisibility !== "hidden") return fallback();
  // A root's own scrollport moves its descendants, never its border box.
  // Ancestor scrollports remain ineligible unless their subtree is frozen.
  // Keep that distinction per query: another root can also be an ancestor.
  const paths = new Map();
  const eligible = (node, border = false) => {
    if (!border && paths.has(node)) return paths.get(node);
    const css = observe(node);
    const own =
      !["fixed", "sticky"].includes(css.position) &&
      ["none", ""].includes(css.transform) &&
      ["none", ""].includes(css.translate ?? "none") &&
      ["none", ""].includes(css.rotate ?? "none") &&
      ["none", ""].includes(css.scale ?? "none") &&
      ["none", ""].includes(css.perspective) &&
      ["none", ""].includes(css.filter) &&
      ["none", ""].includes(css.backdropFilter ?? "none") &&
      ["1", "normal", ""].includes(String(css.zoom)) &&
      css.writingMode === "horizontal-tb" &&
      !moving(css) &&
      (fixed.has(node) || css.contentVisibility === "visible") &&
      (border ||
        node === document.scrollingElement ||
        fixed.has(node) ||
        (!["auto", "scroll", "hidden", "overlay"].includes(css.overflowX) &&
          !["auto", "scroll", "hidden", "overlay"].includes(css.overflowY))) &&
      (!css.scrollSnapType || css.scrollSnapType === "none");
    const value = own && (!node.parentElement || eligible(node.parentElement));
    if (!border) paths.set(node, value);
    return value;
  };
  // One unfixed auto subtree or active temporal layout can move later siblings,
  // so local measurements must not activate it even for otherwise safe rows.
  for (const row of before) {
    for (let node = row.root; node; node = node.parentElement) {
      const css = observe(node);
      if ((css.contentVisibility === "auto" && !fixed.has(node)) || moving(css)) return fallback();
    }
  }
  const local = before.filter((row) => row.rect.height > 0 && eligible(row.root, true));
  if (!local.length || !eligible(article)) return fallback();
  const anchor = { root: article, rect: origin, coordinates: {} },
    groups = new Map();
  for (const row of [anchor, ...local])
    for (const edge of row === anchor ? ["top"] : ["top", "bottom"]) {
      const bucket = Math.round((row.rect[edge] + saved.top) / band);
      if (!groups.has(bucket)) groups.set(bucket, []);
      groups.get(bucket).push({ row, edge });
    }
  let stable = true;
  try {
    for (const [bucket, requests] of [...groups].sort(([a], [b]) => a - b)) {
      scrollTo({ left: saved.left, top: Math.max(0, bucket * band), behavior: "instant" });
      const actual = scrollY,
        rects = new Map();
      if (article.getBoundingClientRect().width !== origin.width) {
        stable = false;
        break;
      }
      for (const { row, edge } of requests) {
        let rect = rects.get(row.root);
        if (!rect) {
          rect = row.root.getBoundingClientRect();
          rects.set(row.root, rect);
        }
        const value = rect[edge];
        if (!Number.isFinite(value) || Math.abs(value) > band) row.invalid = true;
        else row.coordinates[edge] = value + actual;
      }
    }
  } finally {
    scrollTo({ ...saved, behavior: "instant" });
    const restored = article.getBoundingClientRect();
    stable &&=
      scrollX === saved.left &&
      scrollY === saved.top &&
      restored.top === origin.top &&
      restored.width === origin.width;
  }
  if (!stable || anchor.invalid || !Number.isFinite(anchor.coordinates.top))
    return fallback("unstable-scroll-measurement");
  let acceptedCount = 0;
  const accepted = new Set(local),
    result = before.map((row) => {
      const { top, bottom } = row.coordinates;
      return accepted.has(row) &&
        !row.invalid &&
        Number.isFinite(top) &&
        Number.isFinite(bottom) &&
        bottom >= top
        ? (acceptedCount++, { id: row.id, top: top - anchor.coordinates.top, height: bottom - top })
        : { id: row.id, top: row.rect.top - origin.top, height: row.rect.height };
    });
  onObservation({
    local: acceptedCount,
    fallback: before.length - acceptedCount,
    total: before.length,
    giantRoots: before.filter((row) => row.rect.height > band).length,
    reason: null,
  });
  return result;
}
