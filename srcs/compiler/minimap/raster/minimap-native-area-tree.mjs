import { keyOf } from "../../storage/content-identity.mjs";
import {
  nativePyramidPrefix,
  nativeAreaPyramidRecipe,
  nativePyramidRawBytes,
} from "./minimap-native-area-pyramid.mjs";

function sample(prefix, t, channel) {
  const row = Math.max(0, Math.min(prefix.height - 1, Math.floor(t))),
    at = row * prefix.stride + channel;
  return prefix.prefix[at] + (t - row) * (prefix.prefix[at + prefix.stride] - prefix.prefix[at]);
}
function integrate(prefix, from, to, divisor) {
  const values = new Float64Array(prefix.stride);
  for (let x = 0; x < values.length; x++)
    values[x] = (sample(prefix, to, x) - sample(prefix, from, x)) * divisor;
  return values;
}
function encode(values) {
  const bytes = Buffer.alloc(values.length * 8);
  for (let i = 0; i < values.length; i++) bytes.writeDoubleLE(values[i], i * 8);
  return bytes;
}
function decode(bytes, width) {
  if (!bytes || bytes.length !== width * 4 * 8) throw Error("Invalid native area summary");
  const values = new Float64Array(width * 4);
  for (let i = 0; i < values.length; i++) values[i] = bytes.readDoubleLE(i * 8);
  return values;
}

/** Content-anchored, unquantized column integrals. A complete subtree can be
 * added without decoding any of its fine images. Fractional boundary pieces
 * still read their original prefix. Neither RGB nor alpha is rounded until
 * the final output pixel; rounded MIP images never enter this tree. */
export async function createNativeAreaTree({
  session,
  pieces,
  width,
  sourceDivisor,
  pixels,
  signal,
  onProgress = () => {},
}) {
  const recipe = keyOf(
    "native-area-tree/1",
    await nativeAreaPyramidRecipe(),
    sample.toString(),
    integrate.toString(),
    encode.toString(),
    decode.toString(),
    createNativeAreaTree.toString(),
  );
  const cache = new Map();
  const prefixOf = (decoded) =>
    pixels.prefix?.(decoded) ?? nativePyramidPrefix(decoded.data, decoded.width, decoded.height);
  let retained = 0;
  const cached = async (digest, kind) => {
    signal?.throwIfAborted();
    const prior = cache.get(digest);
    if (prior) {
      cache.delete(digest);
      cache.set(digest, prior);
      return prior.value;
    }
    const bytes = await session.store.get(digest);
    if (!bytes) throw Error("Missing native area tree object " + digest);
    const value = kind === "sum" ? decode(bytes, width) : JSON.parse(bytes.toString("utf8"));
    const charge = kind === "sum" ? value.byteLength : bytes.length * 2;
    cache.set(digest, { value, bytes: charge });
    retained += charge;
    while (retained > 2 * 1024 ** 2 && cache.size > 1) {
      const first = cache.keys().next().value;
      retained -= cache.get(first).bytes;
      cache.delete(first);
    }
    return value;
  };
  const produce = async (kind, input, compute) => {
    const node = await session.node(
      "minimap-area-tree-" + kind,
      1,
      input,
      [recipe],
      async () => {
        const { values, ...shape } = await compute();
        const sum = await session.store.put(encode(values));
        const body = await session.store.put(JSON.stringify({ version: 1, width, ...shape, sum }));
        return { body, sum, span: shape.span, count: shape.count };
      },
      {
        signal,
        restore: async (value) =>
          (await session.store.has(value.body)) && (await session.store.has(value.sum)),
      },
    );
    return node.value;
  };
  const levels = [];
  const flush = async (level) => {
    const children = levels[level];
    if (!children?.length) return;
    levels[level] = [];
    const parent = await produce("branch", children, async () => {
      const values = new Float64Array(width * 4);
      let span = 0,
        count = 0;
      for (const child of children) {
        const sum = await cached(child.sum, "sum");
        for (let x = 0; x < values.length; x++) values[x] += sum[x];
        span += child.span;
        count += child.count;
      }
      return { children, values, span, count };
    });
    await push(level + 1, parent);
  };
  const push = async (level, ref) => {
    const pending = (levels[level] ??= []);
    pending.push(ref);
    // Digest-selected cuts rejoin after a local insertion; a finite maximum
    // also handles periodic content without an unbounded pending group.
    if (pending.length >= 32 || (pending.length >= 8 && (parseInt(ref.body.slice(0, 2), 16) & 7) === 0))
      await flush(level);
  };
  let completed = 0;
  for (const piece of pieces) {
    signal?.throwIfAborted();
    const source = {
      digest: piece.raster,
      imageTop: piece.imageTop - piece.from,
      imageSpan: piece.imageSpan,
    };
    const span = piece.to - piece.from;
    const leaf = await produce("leaf", { source, span, width, sourceDivisor }, async () => {
      const decoded = await pixels.load(source.digest);
      if (
        decoded.width !== width ||
        Math.abs(decoded.height * sourceDivisor - source.imageSpan) > 1e-7 * Math.max(1, source.imageSpan)
      )
        throw Error("Native summary source geometry differs from pixels");
      const prefix = prefixOf(decoded);
      return {
        source,
        span,
        count: 1,
        values: integrate(
          prefix,
          -source.imageTop / sourceDivisor,
          (span - source.imageTop) / sourceDivisor,
          sourceDivisor,
        ),
      };
    });
    await push(0, leaf);
    onProgress({ phase: "native-area-summary", completed: ++completed, total: pieces.length });
  }
  let root;
  for (let level = 0; level < levels.length; level++) {
    const pending = levels[level];
    if (!pending?.length) continue;
    const higher = levels.slice(level + 1).some((rows) => rows?.length);
    if (pending.length === 1 && !higher) {
      root = pending[0];
      break;
    }
    await flush(level);
  }
  if (!root) throw Error("Empty native area tree");
  const shape = async (ref) => {
    const node = await cached(ref.body, "node");
    if (
      node.version !== 1 ||
      node.width !== width ||
      node.span !== ref.span ||
      node.sum !== ref.sum ||
      node.count !== ref.count
    )
      throw Error("Native area tree reference mismatch");
    return node;
  };
  const boundary = async (last) => {
    let ref = root,
      offset = 0;
    for (;;) {
      const node = await shape(ref);
      if (!node.children) return { ...node.source, imageTop: offset + node.source.imageTop };
      if (last) {
        for (let i = 0; i < node.children.length - 1; i++) offset += node.children[i].span;
        ref = node.children.at(-1);
      } else ref = node.children[0];
    }
  };
  const first = await boundary(false),
    last = await boundary(true);
  const sourcePart = (source, from, to, origin) => ({
    digest: source.digest,
    from: from - origin,
    to: to - origin,
    imageTop: source.imageTop - origin,
    imageSpan: source.imageSpan,
  });
  const visit = async (ref, offset, from, to, origin, result) => {
    if (to <= offset || from >= offset + ref.span) return;
    if (from <= offset && to >= offset + ref.span) {
      result.push({ sum: ref.sum });
      return;
    }
    const node = await shape(ref);
    if (node.children)
      for (const child of node.children) {
        await visit(child, offset, from, to, origin, result);
        offset += child.span;
      }
    else
      result.push(
        sourcePart(
          { ...node.source, imageTop: offset + node.source.imageTop },
          Math.max(from, offset),
          Math.min(to, offset + ref.span),
          origin,
        ),
      );
  };
  return {
    recipe,
    async plan({ from, divisor, height }) {
      const rows = [];
      for (let y = 0; y < height; y++) {
        const start = from + (y - 1) * divisor,
          end = start + divisor,
          row = [];
        if (start < 0) row.push(sourcePart(first, start, Math.min(0, end), start));
        await visit(root, 0, Math.max(0, start), Math.min(root.span, end), start, row);
        if (end > root.span) row.push(sourcePart(last, Math.max(root.span, start), end, start));
        rows.push(row);
      }
      return rows;
    },
    async reduce({ plan, divisor, height }) {
      if (width * height * 4 > nativePyramidRawBytes || plan.length !== height)
        throw Error("Invalid native area tree output");
      const output = Buffer.alloc(width * height * 4);
      const source = {};
      for (let y = 0; y < height; y++) {
        signal?.throwIfAborted();
        const sums = new Float64Array(width * 4);
        for (const part of plan[y]) {
          let values;
          if (part.sum) values = await cached(part.sum, "sum");
          else {
            if (part.digest !== source.digest) {
              delete source.prefix;
              const image = await pixels.load(part.digest);
              if (
                image.width !== width ||
                Math.abs(image.height * sourceDivisor - part.imageSpan) > 1e-7 * Math.max(1, part.imageSpan)
              )
                throw Error("Native area boundary geometry differs from pixels");
              source.prefix = prefixOf(image);
              source.digest = part.digest;
            }
            values = integrate(
              source.prefix,
              (part.from - part.imageTop) / sourceDivisor,
              (part.to - part.imageTop) / sourceDivisor,
              sourceDivisor,
            );
          }
          for (let x = 0; x < sums.length; x++) sums[x] += values[x];
        }
        for (let x = 0; x < sums.length; x += 4) {
          const alpha = sums[x + 3],
            at = y * width * 4 + x;
          if (alpha > 0)
            for (let channel = 0; channel < 3; channel++)
              output[at + channel] = Math.max(0, Math.min(255, Math.round(sums[x + channel] / alpha)));
          output[at + 3] = Math.max(0, Math.min(255, Math.round(alpha / divisor)));
        }
      }
      return output;
    },
    clear() {
      cache.clear();
      retained = 0;
    },
  };
}
