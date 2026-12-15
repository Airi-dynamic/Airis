/**
 * Apply a targeted perf fix to `vfile-location`'s line scanner before `astro build` runs.
 *
 * `vfile-location@5`'s `next()` scans for `\r` on *every* line, even when the
 * document contains no carriage return at all. On an LF-only file that scan
 * walks the rest of the string each time → O(n²). Astro's `rehype-raw` path
 * calls `toPoint(file.length)` once per page, so this cost is paid per file:
 * on this corpus it adds ~30s to every build.
 *
 * The fix caches `value.indexOf('\r') !== -1` once per `location()` call and
 * skips the per-line `\r` scan when the document has no CR. Behaviour is
 * unchanged (the fast path is only taken when `\r` is provably absent).
 *
 * Idempotent: patches `node_modules` in place and is a no-op if already applied
 * (or if the upstream file no longer matches the expected shape).
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.resolve(here, "../../node_modules/vfile-location/lib/index.js");
const MARKER = "AIRI-DOC PATCH";

const EDITS = [
  {
    from: `  const indices = []\n\n  return {toOffset, toPoint}`,
    to: `  const indices = []\n\n  // ${MARKER}: the original \`next()\` did \`value.indexOf('\\r', from)\` on\n  // every line. On a document with no carriage return (the common case), that\n  // scans the entire remaining string for each line → O(n²). Cache whether any\n  // \`\\r\` exists once, and skip the \`\\r\` scan when there is none.\n  const hasCarriageReturn = value.indexOf('\\r') !== -1\n\n  return {toOffset, toPoint}`,
  },
  {
    from: `          const eol = next(value, indices[index - 1])`,
    to: `          const eol = next(value, indices[index - 1], hasCarriageReturn)`,
  },
  {
    from: `        const eol = next(value, from)`,
    to: `        const eol = next(value, from, hasCarriageReturn)`,
  },
  {
    from: `function next(value, from) {\n  const cr = value.indexOf('\\r', from)\n  const lf = value.indexOf('\\n', from)\n  if (lf === -1) return cr\n  if (cr === -1 || cr + 1 === lf) return lf\n  return cr < lf ? cr : lf\n}`,
    to: `function next(value, from, hasCarriageReturn) {\n  const lf = value.indexOf('\\n', from)\n  if (!hasCarriageReturn) return lf\n  const cr = value.indexOf('\\r', from)\n  if (lf === -1) return cr\n  if (cr === -1 || cr + 1 === lf) return lf\n  return cr < lf ? cr : lf\n}`,
  },
];

export async function patchVfileLocation(root) {
  const file = root ? path.join(root, "srcs/node_modules/vfile-location/lib/index.js") : target;
  let source;
  try {
    source = await readFile(file, "utf8");
  } catch (error) {
    console.warn(`[patch-vfile-location] skip: cannot read ${file} (${error.code})`);
    return false;
  }

  if (source.includes(MARKER)) return false; // already patched

  let missing = false;
  for (const { from } of EDITS) {
    if (!source.includes(from)) {
      missing = true;
      break;
    }
  }
  if (missing) {
    console.warn(
      `[patch-vfile-location] skip: ${file} does not match the expected vfile-location@5 shape; leaving it unpatched (build still works, just slower).`,
    );
    return false;
  }

  for (const { from, to } of EDITS) source = source.replace(from, to);
  await writeFile(file, source, "utf8");
  console.log(`[patch-vfile-location] patched ${file}`);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  patchVfileLocation();
}
