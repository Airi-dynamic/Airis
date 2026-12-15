export const MINIMAP_BLOCK_HEIGHT = 256;
export const MINIMAP_BUDGET = Object.freeze({
  encoded: 256 * 1024 * 1024,
  decode: 8 * 1024 * 1024,
  raster: 8 * 1024 * 1024,
});

export function validatePixelLevel(level) {
  if (
    !Number.isSafeInteger(level.pixels) ||
    level.pixels < 1 ||
    !Array.isArray(level.blocks) ||
    !level.blocks.length ||
    !Number.isFinite(level.total) ||
    level.total <= 0 ||
    !Number.isInteger(level.width) ||
    level.width < 1 ||
    level.width > 2048
  )
    throw Error("Invalid minimap level geometry");
  let y = 0;
  for (const block of level.blocks) {
    if (
      block.y !== y ||
      !Number.isInteger(block.height) ||
      block.height < 1 ||
      block.height > MINIMAP_BLOCK_HEIGHT ||
      block.rawBytes !== level.width * block.height * 4 ||
      !Number.isSafeInteger(block.offset) ||
      block.offset < 0 ||
      !Number.isSafeInteger(block.length) ||
      block.length < 5
    )
      throw Error("Minimap coverage gap or invalid block");
    y += block.height;
  }
  if (y !== level.pixels) throw Error("Incomplete minimap level");
  return level;
}

/** The readiness gate validates every scale, not only the visible window. */
export function validatePixelProfile(profile) {
  if (
    !profile?.key ||
    profile.complete !== true ||
    !Number.isFinite(profile.total) ||
    profile.total <= 0 ||
    !Array.isArray(profile.levels) ||
    !profile.levels.length
  )
    throw Error("Incomplete minimap inventory");
  let previous;
  for (const level of profile.levels) {
    validatePixelLevel(level);
    if (
      level.total !== profile.total ||
      !Array.isArray(level.packs) ||
      !level.packs.length ||
      (previous && (level.width !== previous.width || level.pixels !== Math.ceil(previous.pixels / 2)))
    )
      throw Error("Mixed minimap inventory geometry");
    for (const block of level.blocks) {
      const pack = level.packs[block.pack];
      if (
        !Number.isSafeInteger(block.pack) ||
        !pack?.digest ||
        !Number.isSafeInteger(pack.bytes) ||
        block.offset + block.length > pack.bytes
      )
        throw Error("Invalid minimap pack address");
    }
    previous = level;
  }
  if (previous.pixels > MINIMAP_BLOCK_HEIGHT) throw Error("Missing minimap overview levels");
  return profile;
}

/** Binary lookup, independent of total document length. */
export function visiblePixelBlocks(level, from, to) {
  const ratio = level.pixels / level.total;
  const start = Math.max(0, Math.floor(from * ratio));
  const end = Math.min(level.pixels, Math.ceil(to * ratio));
  let low = 0,
    high = level.blocks.length;
  while (low < high) {
    const mid = (low + high) >>> 1,
      b = level.blocks[mid];
    if (b.y + b.height <= start) low = mid + 1;
    else high = mid;
  }
  const output = [];
  for (let i = low; i < level.blocks.length && level.blocks[i].y < end; i++) output.push(level.blocks[i]);
  return output;
}

export function selectPixelLevel(levels, total, span, outputHeight) {
  const needed = outputHeight / Math.max(1, span);
  let selected = levels[0];
  for (const level of levels) {
    if (level.pixels / total + 1e-9 < needed) break;
    selected = level;
  }
  return selected;
}
