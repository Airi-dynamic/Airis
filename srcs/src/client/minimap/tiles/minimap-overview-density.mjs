/** A far strip may only downsample. Missing density stays native until a
 * suitable delivered level is available; a coarse first tier is not a match. */
export function selectOverviewLevel(profile, camera, dpr = 1) {
  const width = profile?.profile?.width ?? profile?.width;
  if (!width || !profile?.overviews?.length) return null;
  const horizontal = (camera.width * dpr) / width,
    vertical = camera.scale * dpr;
  return (
    [...profile.overviews]
      .reverse()
      .find((level) => 1 / level.divisor + 1e-9 >= vertical && 1 / level.xDivisor + 1e-9 >= horizontal) ??
    null
  );
}
