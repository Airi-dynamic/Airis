/** The camera already downsamples a finer native tier when presenting a far
 * view. Keep those densities independent of the document's total height: an
 * exact-fit tier otherwise repaints every block after any height change.
 * Each mip halves vertical density. The farthest retained tier has at most
 * twice the vertical samples needed at fit;
 * the existing camera presents it by downsampling, never by enlarging pixels.
 * Initial HTML image decoding and the overview camera consume the same final
 * tier, including its existing owner/halo coordinates and sprite crops. No
 * separate whole-document image is required for either consumer.
 * The finest tier covers the ordinary aspect-ratio camera as well. An exact
 * profile can then present pixels immediately instead of cloning the entire
 * camera band before becoming usable.
 * Short documents still need only their single bounded full-page picture;
 * its initial native sampling density remains the exact fit. */
export function nativeMinimapDivisors({ total, mapHeight, mapWidth, profile }) {
  const dpr = profile.dpr ?? 1,
    fit = total / (mapHeight * dpr);
  const first = Math.min(fit, profile.width / (mapWidth * dpr)),
    divisors = [first];
  while (divisors.at(-1) * 2 < fit) divisors.push(divisors.at(-1) * 2);
  return divisors;
}
