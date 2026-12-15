/** Release-time inspection of the delivered roots, including dependency files.
 * This is never invoked by interactive browser queries. */
export async function deliveredPositionFailures(reader, index, { budget = 200000 } = {}) {
  if (!Number.isSafeInteger(budget) || budget < 1) throw Error("invalid position failure audit budget");
  const failures = [],
    roots = new Set();
  let work = 0;
  const tick = () => {
    if (++work > budget) throw Error("position failure audit budget exhausted");
  };
  const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const methods = new Set([
    "hover",
    "definition",
    "declaration",
    "typeDefinition",
    "implementation",
    "references",
  ]);
  async function visit(ref, variant = "default") {
    tick();
    if (roots.has(ref.hash)) throw Error("duplicate/cyclic position failure index");
    roots.add(ref.hash);
    const root = await reader.read(ref);
    if (root.kind !== "index") throw Error("position failure audit expected an index");
    if (root.variants) {
      if (root.abi !== "airi-navigation/5") throw Error("unexpected position failure variants");
      for (const [name, child] of Object.entries(root.variants)) await visit(child, name);
      return;
    }
    const seen = new Set(),
      pending = [root.files];
    while (pending.length) {
      const table = pending.pop();
      tick();
      if (!table || seen.has(table.hash)) throw Error("duplicate/cyclic position failure file table");
      seen.add(table.hash);
      const node = await reader.read(table);
      if (node.kind !== "table") throw Error("position failure audit expected a file table");
      if (!node.entries) {
        pending.push(...Object.values(node.children ?? {}));
        continue;
      }
      for (const [name, fileRef] of node.entries) {
        tick();
        const file = await reader.read(fileRef);
        if (file.kind !== "file" || file.path !== name)
          throw Error("position failure file identity mismatch");
        const records = file.semanticScope?.queryFailures ?? [];
        if (!Array.isArray(records)) throw Error("invalid delivered position failures");
        for (const failure of records) {
          tick();
          const feature = failure.method?.replace(/^textDocument\//, "");
          if (
            failure.status !== "failed" ||
            failure.file !== name ||
            !sha(failure.context) ||
            !sha(failure.captureDigest) ||
            !methods.has(feature) ||
            failure.method !== "textDocument/" + feature ||
            !Number.isInteger(failure.code) ||
            typeof failure.reason !== "string" ||
            !failure.reason.trim() ||
            !Number.isSafeInteger(failure.start) ||
            !Number.isSafeInteger(failure.end) ||
            failure.start < 0 ||
            failure.end <= failure.start ||
            failure.end > file.bytes
          )
            throw Error("invalid delivered position failure evidence");
          failures.push({
            project: root.project,
            request: root.request,
            snapshot: root.snapshot,
            index: ref.hash,
            file: name,
            sourceHash: file.hash,
            language: file.language,
            context: failure.context,
            contexts: [variant],
            start: failure.start,
            end: failure.end,
            feature,
            reason: "failed-position-query",
            detail: failure.reason,
            code: failure.code,
            captureDigest: failure.captureDigest,
          });
        }
      }
    }
  }
  await visit(index);
  return failures;
}
