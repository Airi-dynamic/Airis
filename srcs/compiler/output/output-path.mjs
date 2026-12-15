import path from "node:path";

// A receipt names about 10^5 outputs and every build resolves each of them.
// An empty, "." or ".." segment, a backslash or a leading "/" is unsafe.
const unsafeOutput = /^$|^\/|\\|(?:^|\/)\.{0,2}(?:\/|$)/u;
const outputRoots = new Map();
export function outputPath(root, relative) {
  if (typeof relative !== "string" || unsafeOutput.test(relative)) throw Error(`unsafe output: ${relative}`);
  // For such a relative path, path.join(root, relative) is exactly the
  // normalized root, one separator, and the relative path.
  let base = outputRoots.get(root);
  if (base === undefined) {
    if (outputRoots.size >= 64) outputRoots.clear();
    base = path.join(root, "/");
    outputRoots.set(root, base);
  }
  return base + relative;
}
