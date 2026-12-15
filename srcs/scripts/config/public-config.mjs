import { loadPublicDefaults } from "../config-runtime.mjs";
// Renderer bundles are content-addressed beneath the build cache, so import.meta.url no longer
// points inside the repository after bundling. Resolve from the compiler process cwd, whose
// project marker is the same boundary used by every other configuration reader.
const defaults = loadPublicDefaults();
const groups = Object.keys(defaults);

/* 「0 表示关掉这项功能」的键。默认值为正数的键一律不许写 0（那几乎总是笔误或漏填），
   但这几项的 0 是有意义的取值：不提示恢复、不自动收起、不做跳转动画。
   集中声明而不是在下面的判断里逐个 key !== 写特例 —— 特例散落时，新增一个可关闭的
   开关就得同时改校验条件和文档，漏一处的表现是「配 0 被拒但注释说可以配 0」。 */
const OPTIONAL_ZERO = new Set([
  "reader.mascotOpacity",
  "reader.search.collapseIdleMs",
  "reader.search.scrollAnimationMs",
]);

/** Allowlist/schema is deliberately separate from deployment/credential config. */
export function resolvePublicConfig(config = {}) {
  const errors = [];
  const merge = (base, value, key) => {
    if (value === undefined) return structuredClone(base);
    if (Array.isArray(base)) {
      if (!Array.isArray(value) || !value.length) {
        errors.push(`${key}: expected nonempty array`);
        return structuredClone(base);
      }
      return value.map((entry, index) => merge(base[0], entry, `${key}[${index}]`));
    }
    if (base && typeof base === "object") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        errors.push(`${key}: expected object`);
        return structuredClone(base);
      }
      for (const field of Object.keys(value))
        if (!Object.hasOwn(base, field)) errors.push(`${key}.${field}: unknown setting`);
      return Object.fromEntries(
        Object.entries(base).map(([field, fallback]) => [
          field,
          merge(fallback, value[field], `${key}.${field}`),
        ]),
      );
    }
    if (typeof value !== typeof base || (typeof value === "number" && !Number.isFinite(value))) {
      errors.push(`${key}: expected finite ${typeof base}`);
      return base;
    }
    const interval = /^math\.(solve|plot)\.(from|to)$/.test(key);
    if (!interval && typeof base === "number" && base >= 0 && value < 0)
      errors.push(`${key}: must be nonnegative`);
    if (!interval && typeof base === "number" && base > 0 && value === 0 && !OPTIONAL_ZERO.has(key))
      errors.push(`${key}: must be positive`);
    if (typeof base === "string" && base.startsWith("#") && !/^#[0-9a-f]{6}$/i.test(value))
      errors.push(`${key}: expected #RRGGBB`);
    return value;
  };
  const result = Object.fromEntries(groups.map((key) => [key, merge(defaults[key], config[key], key)]));
  const bound = (key, value, min, max, integer = false) => {
    if (value < min || value > max || (integer && !Number.isInteger(value)))
      errors.push(`${key}: expected ${integer ? "integer " : ""}${min}..${max}`);
  };
  const { reader: r, appearance: a, terminal: t, math: m } = result;
  for (const [index, viewport] of r.minimap.prebuilt.viewports.entries()) {
    bound(`reader.minimap.prebuilt.viewports[${index}].width`, viewport.width, 721, 16384, true);
    bound(`reader.minimap.prebuilt.viewports[${index}].height`, viewport.height, 100, 16384, true);
    bound(`reader.minimap.prebuilt.viewports[${index}].dpr`, viewport.dpr, 1, 4);
  }
  bound("reader.mascotOpacity", r.mascotOpacity, r.mascotOpacityRange.min, r.mascotOpacityRange.max);
  bound("reader.mascotOpacityRange.min", r.mascotOpacityRange.min, 0, 100);
  bound("reader.mascotOpacityRange.max", r.mascotOpacityRange.max, 0, 100);
  for (const field of ["theme", "reticleSight"]) {
    const choices = field === "theme" ? ["light", "dark"] : ["cross", "dot"];
    if (!choices.includes(r[field])) errors.push(`reader.${field}: invalid choice`);
  }
  bound(
    "reader.reticleLinkOpacity",
    r.reticleLinkOpacity,
    r.reticleBehavior.opacityRange.min,
    r.reticleBehavior.opacityRange.max,
  );
  const cvBehavior = r.reticleBehavior;
  bound("reader.reticleBehavior.freeSize.widthPx", cvBehavior.freeSize.widthPx, 32, 160);
  bound("reader.reticleBehavior.freeSize.heightPx", cvBehavior.freeSize.heightPx, 24, 120);
  const autonomy = cvBehavior.autonomy,
    locomotion = cvBehavior.locomotion;
  bound("reader.reticleBehavior.autonomy.quietMs", autonomy.quietMs, 400, 3000);
  bound("reader.reticleBehavior.autonomy.replanMinMs", autonomy.replanMinMs, 120, 2000);
  bound("reader.reticleBehavior.autonomy.replanMaxMs", autonomy.replanMaxMs, 120, 3000);
  bound("reader.reticleBehavior.autonomy.clusterHoldMinMs", autonomy.clusterHoldMinMs, 1000, 12000);
  bound("reader.reticleBehavior.autonomy.clusterHoldMaxMs", autonomy.clusterHoldMaxMs, 1000, 15000);
  bound("reader.reticleBehavior.autonomy.queueMin", autonomy.queueMin, 1, 5, true);
  bound("reader.reticleBehavior.autonomy.queueMax", autonomy.queueMax, 2, 6, true);
  bound("reader.reticleBehavior.autonomy.candidateSampleCount", autonomy.candidateSampleCount, 4, 28, true);
  bound("reader.reticleBehavior.autonomy.sectorCount", autonomy.sectorCount, 4, 16, true);
  bound("reader.reticleBehavior.autonomy.memoryLimit", autonomy.memoryLimit, 4, 32, true);
  bound("reader.reticleBehavior.autonomy.revisitCooldownMs", autonomy.revisitCooldownMs, 1000, 60000);
  bound("reader.reticleBehavior.autonomy.captionMs", autonomy.captionMs, 200, 2000);
  bound("reader.reticleBehavior.autonomy.impulseChance", autonomy.impulseChance, 0.05, 1);
  bound("reader.reticleBehavior.autonomy.impulseCooldownMinMs", autonomy.impulseCooldownMinMs, 400, 10000);
  bound("reader.reticleBehavior.autonomy.impulseCooldownMaxMs", autonomy.impulseCooldownMaxMs, 400, 15000);
  const leash = autonomy.leash;
  bound("reader.reticleBehavior.autonomy.leash.minRadiusPx", leash.minRadiusPx, 64, 180);
  bound("reader.reticleBehavior.autonomy.leash.radiusVmin", leash.radiusVmin, 5, 30);
  bound("reader.reticleBehavior.autonomy.leash.maxRadiusPx", leash.maxRadiusPx, 96, 260);
  bound("reader.reticleBehavior.autonomy.leash.softStartRatio", leash.softStartRatio, 0.5, 0.9);
  if (autonomy.replanMinMs > autonomy.replanMaxMs)
    errors.push("reticle autonomy: replanMinMs must not exceed replanMaxMs");
  if (autonomy.clusterHoldMinMs > autonomy.clusterHoldMaxMs)
    errors.push("reticle autonomy: clusterHoldMinMs must not exceed clusterHoldMaxMs");
  if (autonomy.queueMin > autonomy.queueMax)
    errors.push("reticle autonomy: queueMin must not exceed queueMax");
  if (autonomy.impulseCooldownMinMs > autonomy.impulseCooldownMaxMs)
    errors.push("reticle autonomy: impulse cooldown min must not exceed max");
  if (leash.minRadiusPx > leash.maxRadiusPx)
    errors.push("reticle autonomy: leash minRadiusPx must not exceed maxRadiusPx");
  for (const key of ["driftSpeedMinPxPerSec", "driftSpeedMaxPxPerSec"])
    bound(`reader.reticleBehavior.locomotion.${key}`, locomotion[key], 1, 30);
  for (const key of ["cruiseSpeedMinPxPerSec", "cruiseSpeedMaxPxPerSec"])
    bound(`reader.reticleBehavior.locomotion.${key}`, locomotion[key], 10, 160);
  bound("reader.reticleBehavior.locomotion.burstSpeedMaxPxPerSec", locomotion.burstSpeedMaxPxPerSec, 40, 240);
  bound(
    "reader.reticleBehavior.locomotion.impulseSpeedMinPxPerSec",
    locomotion.impulseSpeedMinPxPerSec,
    1,
    120,
  );
  bound(
    "reader.reticleBehavior.locomotion.impulseSpeedMaxPxPerSec",
    locomotion.impulseSpeedMaxPxPerSec,
    1,
    180,
  );
  bound(
    "reader.reticleBehavior.locomotion.autonomousMaxAccelerationPxPerSec2",
    locomotion.autonomousMaxAccelerationPxPerSec2,
    200,
    2400,
  );
  bound(
    "reader.reticleBehavior.locomotion.autonomousMaxJerkPxPerSec3",
    locomotion.autonomousMaxJerkPxPerSec3,
    1000,
    24000,
  );
  for (const key of ["intentBlendMinMs", "intentBlendMaxMs"])
    bound(`reader.reticleBehavior.locomotion.${key}`, locomotion[key], 80, 1000);
  for (const key of ["wanderCorrelationMinMs", "wanderCorrelationMaxMs"])
    bound(`reader.reticleBehavior.locomotion.${key}`, locomotion[key], 200, 4000);
  bound("reader.reticleBehavior.locomotion.skinStretchMax", locomotion.skinStretchMax, 0, 0.15);
  bound("reader.reticleBehavior.locomotion.skinSkewMaxDeg", locomotion.skinSkewMaxDeg, 0, 6);
  bound(
    "reader.reticleBehavior.locomotion.followPositionDamping",
    locomotion.followPositionDamping,
    0.5,
    0.95,
  );
  for (const [minKey, maxKey, label] of [
    ["driftSpeedMinPxPerSec", "driftSpeedMaxPxPerSec", "drift speed"],
    ["cruiseSpeedMinPxPerSec", "cruiseSpeedMaxPxPerSec", "cruise speed"],
    ["impulseSpeedMinPxPerSec", "impulseSpeedMaxPxPerSec", "impulse speed"],
    ["intentBlendMinMs", "intentBlendMaxMs", "intent blend"],
    ["wanderCorrelationMinMs", "wanderCorrelationMaxMs", "wander correlation"],
  ])
    if (locomotion[minKey] > locomotion[maxKey])
      errors.push(`reticle locomotion: ${label} min must not exceed max`);
  if (locomotion.cruiseSpeedMaxPxPerSec > locomotion.burstSpeedMaxPxPerSec)
    errors.push("reticle locomotion: cruise speed must not exceed burst speed");
  bound("reader.reticleBehavior.lockTransitionMs", cvBehavior.lockTransitionMs, 1, 200);
  bound("appearance.cv.calloutOpacity", a.cv.calloutOpacity, 0, 1);
  bound("appearance.cv.ruler.maxTicks", a.cv.ruler.maxTicks, 2, 100, true);
  bound("appearance.cv.search.periodMs", a.cv.search.periodMs, 500, 5000);
  bound("appearance.cv.search.cycles", a.cv.search.cycles, 1, 3, true);
  bound("appearance.cv.search.fadeMs", a.cv.search.fadeMs, 1, 160);
  bound("appearance.cv.strokePx", a.cv.strokePx, 1, 3);
  bound("appearance.cv.arrowPx", a.cv.arrowPx, 4, 16);
  const ranges = (value, key) => {
    if (!value || typeof value !== "object") return;
    if ("min" in value && "max" in value && value.min > value.max)
      errors.push(key + ": min must not exceed max");
    if ("step" in value && "min" in value && "max" in value && value.step > value.max - value.min)
      errors.push(key + ".step: exceeds interval");
    for (const [k, v] of Object.entries(value)) ranges(v, key + "." + k);
  };
  ranges(r, "reader");
  for (const key of ["fontScale", "codeFontScale", "dslFontScale", "uiFontScale", "guideFontScale"])
    bound(`reader.${key}`, r[key], r.layout.fontScaleRange.min, r.layout.fontScaleRange.max);
  bound(
    "reader.reticleMotionSpeed",
    r.reticleMotionSpeed,
    r.reticleBehavior.speedRange.min,
    r.reticleBehavior.speedRange.max,
  );
  bound("reader.reticleBehavior.opacityRange.min", r.reticleBehavior.opacityRange.min, 0, 100);
  bound("reader.reticleBehavior.opacityRange.max", r.reticleBehavior.opacityRange.max, 0, 100);
  bound("reader.bookmarks.capacityMin", r.bookmarks.capacityMin, 1, r.bookmarks.capacityMax, true);
  bound("reader.bookmarks.capacityMax", r.bookmarks.capacityMax, 1, 100, true);
  bound(
    "reader.bookmarkCacheCapacity",
    r.bookmarkCacheCapacity,
    r.bookmarks.capacityMin,
    r.bookmarks.capacityMax,
    true,
  );
  bound("reader.search.focusStableFrames", r.search.focusStableFrames, 1, r.search.focusMaxFrames, true);
  bound("reader.search.networkConcurrency", r.search.networkConcurrency, 1, 8, true);
  bound("reader.search.requestTimeoutMs", r.search.requestTimeoutMs, 1000, 60000, true);
  bound("reader.search.memoryBytes", r.search.memoryBytes, 1048576, 268435456, true);
  bound("reader.search.persistentBytes", r.search.persistentBytes, 1048576, 1073741824, true);
  bound("reader.search.candidateBatch", r.search.candidateBatch, 16, 1024, true);
  bound("reader.search.candidatePackBytes", r.search.candidatePackBytes, 65536, 4194304, true);
  bound("reader.search.reorderMs", r.search.reorderMs, 1, 160, true);
  bound("reader.search.interactionIdleMs", r.search.interactionIdleMs, 100, 1000, true);
  bound("reader.search.warmMaxSeedBytes", r.search.warmMaxSeedBytes, 65536, 67108864, true);
  // 0 = 关掉自动收起；下界给足 5s，免得读者刚移开焦点搜索栏就在眼前塌掉。
  if (r.search.collapseIdleMs !== 0)
    bound("reader.search.collapseIdleMs", r.search.collapseIdleMs, 5000, 600000, true);
  // 0 = 跳转不做动画（瞬时落位）；上界 1s，再长读者就是在等滚动而不是在读结果。
  if (r.search.scrollAnimationMs !== 0)
    bound("reader.search.scrollAnimationMs", r.search.scrollAnimationMs, 80, 1000, true);
  bound("reader.search.resultWindow", r.search.resultWindow, 40, 200, true);
  bound("reader.search.resultStep", r.search.resultStep, 10, Math.floor(r.search.resultWindow / 2), true);
  bound("reader.search.prefetchDistancePx", r.search.prefetchDistancePx, 40, 800, true);
  for (const key of ["rangeCap", "focusMaxFrames"])
    bound(`reader.search.${key}`, r.search[key], 1, defaults.reader.search[key] * 4, true);
  bound("reader.layout.minCenterRatio", r.layout.minCenterRatio, 0, 1);
  bound("reader.scrollbar.pageStepFactor", r.scrollbar.pageStepFactor, 0, 1);
  if (a.cv.ruler.minorPx > a.cv.ruler.majorPx)
    errors.push("appearance.cv.ruler.minorPx: must not exceed majorPx");
  for (const [key, value] of Object.entries(a.surface)) bound(`appearance.surface.${key}`, value, 0, 16);
  for (const key of ["feedbackMs", "enterMs", "confirmMs", "exitMs"])
    bound(`appearance.motion.${key}`, a.motion[key], 1, key === "feedbackMs" ? 160 : 240);
  bound("appearance.motion.travelPx", a.motion.travelPx, 0, 3);
  for (const key of ["clockMs", "heartbeatMs"]) bound(`terminal.${key}`, t[key], 16, 10000, true);
  bound("terminal.candidateCount", t.candidateCount, 1, 32, true);
  if (!["auto", "low", "high"].includes(t.toys.defaultQuality))
    errors.push("terminal.toys.defaultQuality: invalid choice");
  bound("terminal.toys.instrumentFps", t.toys.instrumentFps, 1, 60, true);
  bound("terminal.toys.frameBudgetMs", t.toys.frameBudgetMs, 8, 100);
  bound("terminal.toys.slowFrameCount", t.toys.slowFrameCount, 3, 120, true);
  bound("terminal.toys.workerTimeoutMs", t.toys.workerTimeoutMs, 1000, 30000, true);
  bound("terminal.toys.maxStateBytes", t.toys.maxStateBytes, 1048576, 33554432, true);
  // Configurable budgets cannot remove browser safety ceilings.
  for (const [key, value] of Object.entries(t.limits))
    bound(`terminal.limits.${key}`, value, 1, defaults.terminal.limits[key] * 4, true);
  bound("math.precision", m.precision, 1, 15, true);
  bound("math.integration.steps", m.integration.steps, m.integration.minSteps, m.integration.maxSteps, true);
  bound("math.integration.minSteps", m.integration.minSteps, 1, m.integration.maxSteps, true);
  bound("math.integration.maxSteps", m.integration.maxSteps, 32, 200000, true);
  bound("math.solve.steps", m.solve.steps, 32, 100000, true);
  bound("math.solve.iterations", m.solve.iterations, 1, 256, true);
  bound("math.plot.width", m.plot.width, m.plot.minWidth, m.plot.maxWidth, true);
  bound("math.plot.height", m.plot.height, m.plot.minHeight, m.plot.maxHeight, true);
  bound("math.plot.minWidth", m.plot.minWidth, 1, m.plot.maxWidth, true);
  bound("math.plot.minHeight", m.plot.minHeight, 1, m.plot.maxHeight, true);
  bound("math.plot.maxWidth", m.plot.maxWidth, 1, 480, true);
  bound("math.plot.maxHeight", m.plot.maxHeight, 1, 128, true);
  if (m.solve.from >= m.solve.to || m.plot.from >= m.plot.to)
    errors.push("math: from must be smaller than to");
  if (m.plot.lowerQuantile < 0 || m.plot.upperQuantile > 1 || m.plot.lowerQuantile >= m.plot.upperQuantile)
    errors.push("math.plot: invalid quantiles");
  if (errors.length) throw new Error(errors.join("\n"));
  return result;
}

export function publicConfigCss(config) {
  const { appearance: a, reader: r } = config;
  // Resolve aliases at build time. Editor tokens never consume CV/motion knobs.
  const palette = (mode) => {
    const p = a[mode];
    const aliases = {
      "inline-code-text": p.inlineCode,
      link: p.link,
      accent: p.operation,
      "source-accent": p.source,
      "structure-secondary": p.structure,
      "ctx-upstream": p.operation,
      "ctx-overview": p.overview,
      "ctx-downstream": p.success,
      "ctx-success": p.success,
      "ctx-retry": p.warning,
      "ctx-failure": p.failure,
    };
    return (
      ':root[data-page-kind="document"][data-appearance="instrument"][data-theme="' +
      mode +
      '"]{' +
      Object.entries(aliases)
        .map(([k, v]) => "--" + k + ":" + v)
        .join(";") +
      "}"
    );
  };
  const scope = (selectors, vars) => ':root[data-page-kind="document"] :is(' + selectors + "){" + vars + "}";
  const base =
    ':root[data-page-kind="document"]{--font-scale:' +
    r.fontScale +
    ";--code-font-scale:" +
    r.codeFontScale +
    ";--dsl-font-scale:" +
    r.dslFontScale +
    ";--ui-font-scale:" +
    r.uiFontScale +
    ";--guide-font-scale:" +
    r.guideFontScale +
    ";--topbar-h:" +
    r.metrics.topbarH +
    "px;--rail-w:" +
    r.metrics.railW +
    "px;--thumb-min:" +
    r.metrics.thumbMinH +
    "px}";
  const cv = scope(
    ".reticle,.reticle-links,.reticle-edge-indicator",
    "--cv-accent:" +
      a.cv.accent +
      ";--cv-keyline:" +
      a.cv.keyline +
      ";--cv-stroke:" +
      a.cv.strokePx +
      "px;--cv-callout-opacity:" +
      a.cv.calloutOpacity +
      ";--cv-search-period:" +
      a.cv.search.periodMs +
      "ms;--cv-search-cycles:" +
      a.cv.search.cycles +
      ";--cv-search-fade:" +
      a.cv.search.fadeMs +
      "ms",
  );
  // Ordinary feedback and enter/exit share one document-wide source; reduced
  // motion zeroes durations here so every consumer stops together.
  const motion =
    ':root[data-page-kind="document"]{--motion-feedback:' +
    a.motion.feedbackMs +
    "ms;--motion-enter:" +
    a.motion.enterMs +
    "ms;--motion-confirm:" +
    a.motion.confirmMs +
    "ms;--motion-exit:" +
    a.motion.exitMs +
    "ms;--motion-travel:" +
    a.motion.travelPx +
    'px}@media (prefers-reduced-motion: reduce){:root[data-page-kind="document"]{--motion-feedback:0ms;--motion-enter:0ms;--motion-confirm:0ms;--motion-exit:0ms;--motion-travel:0px}}';
  const headings = scope(
    ".content h1,.content h2,.content h3,.content h4,.content h5,.content h6",
    "--heading-primary-tint:" +
      a.surface.headingPrimaryPercent +
      "%;--heading-secondary-tint:" +
      a.surface.headingSecondaryPercent +
      "%;--heading-minor-tint:" +
      a.surface.headingMinorPercent +
      "%",
  );
  const semantics = scope(
    ".own-unique,.own-owned,.own-shared,.own-object,.own-raw,.own-borrow,.own-ref,.own-manual,.own-weak,.gg-card,.dg-node,.ch-step,.xt-hot",
    "--semantic-tint:" + a.surface.semanticPercent + "%",
  );
  return (
    base +
    ':root[data-page-kind="document"]{--mascot-opacity:' +
    r.mascotOpacity / 100 +
    "}" +
    palette("light") +
    palette("dark") +
    cv +
    motion +
    headings +
    semantics
  );
}
