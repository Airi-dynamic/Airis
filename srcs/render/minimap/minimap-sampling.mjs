/** Area sampling in premultiplied alpha. Transparent RGB must not stain text
 * edges when document-flow pixels are composed over a separate fixed layer. */
export function averagePixelRows(first, second, target, offset = 0) {
  for (let x = 0; x < first.length; x += 4) {
    const a = first[x + 3],
      b = second[x + 3],
      weight = a + b;
    target[offset + x + 3] = (weight + 1) >>> 1;
    for (let c = 0; c < 3; c++)
      target[offset + x + c] = weight ? Math.round((first[x + c] * a + second[x + c] * b) / weight) : 0;
  }
}
