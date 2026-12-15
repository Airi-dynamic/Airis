// Self-contained so the browser manifest worker can use the identical decoder.
export function unpackReadingRendering(rendering) {
  if (rendering?.encoding !== "tuples-v1") return rendering;
  const reference = (digest) => ({ digest, file: "reading-map/" + digest + ".bin" });
  const seed = ([height, marginBefore, marginAfter, tiles, width, fontSignature]) => ({
    height,
    marginBefore,
    marginAfter,
    tiles: tiles.map(([digest, top, height]) => ({ ...reference(digest), top, height })),
    ...(width === null ? {} : { width }),
    ...(fontSignature === null ? {} : { fontSignature }),
  });
  return {
    ...rendering,
    encoding: undefined,
    units: rendering.units.map(
      ([
        anchor,
        digest,
        container,
        endAnchor,
        folds,
        foldIds,
        bindings,
        light,
        dark,
        slot,
        resourceDigest,
      ]) => ({
        id: anchor + "@" + (resourceDigest ?? digest),
        anchor,
        ...(container ? { container } : {}),
        ...(endAnchor ? { endAnchor } : {}),
        folds,
        fragment: {
          ...reference(digest),
          foldIds,
          bindings,
          ...(slot == null ? {} : { slot }),
          ...(resourceDigest ? { resourceDigest } : {}),
        },
        seeds: { light: seed(light), dark: seed(dark) },
      }),
    ),
  };
}
