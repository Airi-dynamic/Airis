/** A small display strip can cover an entire giant source page at full fit.
 * Bound the native DOM used for each capture, while retaining the original
 * stage size, device-pixel phase and final tile boundary. These are contiguous
 * pixel crops, never separately resized pictures of the source blocks. */
export function planNativeMinimapStrip({
  selected,
  profile,
  mapWidth,
  from,
  divisor,
  width,
  height,
  maxRows = 64,
  maxBytes = 1024 ** 2,
}) {
  const dpr = profile.dpr ?? 1,
    parts = [];
  // Integral CSS boundaries must also land on integral device pixels. DPR1.5,
  // for example, needs a two-CSS-pixel step to preserve the strip's raster phase.
  let step = 1;
  const extent = Math.ceil(height / dpr);
  while (step < extent && !Number.isInteger(step * dpr)) step++;
  const aligned = Number.isInteger(step * dpr);
  // An unusual DPR or a tiny strip may have no exact CSS step in this extent.
  // Retain the original origin-zero capture in that case, without widening it.
  const cssWidth = aligned ? Math.ceil(width / dpr / step) * step : Math.ceil(width / dpr);
  const rowsAt = (start, length) =>
    selected.filter(
      (row) =>
        row.top < from + (start + length) * divisor + 64 &&
        row.top + row.height > from + start * divisor - 64,
    );
  const cost = (rows) => rows.reduce((sum, row) => sum + Math.min(maxBytes, row.paintBytes ?? 0), 0);
  for (let y = 0; y < height;) {
    // A pixel can intersect more than one oversized atomic root. Those roots
    // cannot be separated by a smaller crop. Admit that unavoidable set, then
    // keep additional rows within the normal budget; otherwise every pixel of
    // their overlap would rebuild and screenshot the same native DOM again.
    const minimum = rowsAt(y, 1),
      rowLimit = Math.max(maxRows, minimum.length),
      byteLimit = Math.max(maxBytes, cost(minimum));
    const fits = (rows) => rows.length <= rowLimit && cost(rows) <= byteLimit;
    let length = height - y,
      rows = rowsAt(y, length);
    if (!fits(rows)) {
      let low = 1,
        high = length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(rowsAt(y, middle))) low = middle;
        else high = middle - 1;
      }
      length = low;
      rows = rowsAt(y, length);
    }
    // The complete native stage/from/divisor remain unchanged. Capture only this
    // part's aligned rows, then crop its small border during the final composition
    // instead of encoding another full strip and another cropped PNG per part.
    const cssFrom = aligned ? Math.floor(y / dpr / step) * step : 0;
    const cssTo = aligned ? Math.ceil((y + length) / dpr / step) * step : Math.ceil(height / dpr);
    parts.push({
      rows,
      y,
      length,
      cssFrom,
      cssTo,
      cssWidth,
      aligned,
      profile,
      mapWidth,
      from,
      divisor,
      width,
      height,
      bytes: cost(rows),
    });
    y += length;
  }
  return parts;
}

/** The single-camera producer remains the fallback for position-sensitive CSS
 * and surfaces which cannot fit a bounded sprite on the original viewport. */
export async function captureNativeMinimapPart({
  page,
  part,
  load,
  residency = { active: new Set() },
  metrics,
}) {
  const { rows, y, length, cssFrom, cssTo, cssWidth, profile, mapWidth, from, divisor, width, height } = part;
  const dpr = profile.dpr ?? 1,
    native = [];
  for (const row of rows) {
    const value = { key: row.atlasInstance, top: row.top, height: row.height };
    if (!residency.active.has(value.key)) {
      const loaded = await load(row);
      value.markup = loaded.markup;
      value.origin = loaded.origin;
      value.placement = row.placement;
    }
    native.push(value);
  }
  await page.evaluate(
    (...args) => window.minimapNativeAtlas.render(...args),
    native,
    profile,
    mapWidth,
    from,
    divisor,
    height,
  );
  residency.active = new Set(native.map((row) => row.key));
  const viewport = page.viewport(),
    sameViewport =
      !!viewport &&
      viewport.width === profile.viewportWidth &&
      viewport.height === profile.viewportHeight &&
      (viewport.deviceScaleFactor ?? 1) === (profile.dpr ?? 1);
  if (metrics) metrics.screenshotAttempts++;
  const { data } = await page._client().send("Page.captureScreenshot", {
    format: "png",
    optimizeForSpeed: true,
    fromSurface: true,
    captureBeyondViewport: !sameViewport || cssWidth > viewport.width || cssTo > viewport.height,
    clip: { x: 0, y: cssFrom, width: cssWidth, height: cssTo - cssFrom, scale: 1 },
  });
  if (metrics) metrics.singleCaptures++;
  const bytes = Buffer.from(data, "base64"),
    actualWidth = bytes.readUInt32BE(16),
    actualHeight = bytes.readUInt32BE(20),
    sourceTop = y - Math.round(cssFrom * dpr);
  const crop =
    sourceTop || actualWidth !== width || actualHeight !== length
      ? { sourceTop, sourceWidth: width, sourceHeight: length }
      : {};
  return { image: "data:image/png;base64," + data, top: y, ...crop };
}
