import path from "node:path";
import { semanticSnapshotClosure, closureKey } from "../../storage/dependencies/algorithm-keys.mjs";
import { phasePackageKey } from "../../storage/dependencies/phase-package-key.mjs";

/** Every key follows its actual producer imports. Leaf export, complete
 * source assembly and rich outline rendering can change independently. */
export async function sourceProductKeys(root, snapshot, { runtime = process.version, lock } = {}) {
  lock ??= await snapshot.hash(path.join(root, "srcs/package-lock.json"));
  const producers = [
    [
      "nativeSource",
      [
        "logical/source/logical-native-source-program.mjs",
        "logical/source/logical-native-source-capture.mjs",
        "logical/source/logical-source-contributions.mjs",
        "logical/program/logical-native-program.mjs",
        "article/units/native-composition-unit-reader.mjs",
      ],
      "native-source-lowering/1",
    ],
    ["composition", ["logical/source/logical-source-writer.mjs"], "logical-composition-export/1"],
    [
      "closedSource",
      [
        "logical/source/closed-source-export.mjs",
        "article/catalog/closed-contribution-value.mjs",
        "source/composition/source-member-placement.mjs",
      ],
      "closed-contribution-export/1",
    ],
    ["sourceProduct", ["logical/composition/logical-source-composition.mjs"], "logical-source-product/1"],
    ["outline", ["renderer/render-outline.tsx"], "logical-outline-renderer/1"],
  ];
  const result = {};
  for (const [name, entries, recipe] of producers) {
    // The closed recipe includes native export, its serialized product and
    // actual member binding. Memo recovery and output retention belong to
    // source assembly instead of the immutable contribution's content key.
    const closure = await semanticSnapshotClosure(
      root,
      snapshot,
      entries.map((entry) => path.join(root, "srcs/compiler", entry)),
    );
    result[name] = closureKey(
      root,
      closure,
      recipe,
      await phasePackageKey(root, snapshot, closure, lock),
      runtime,
      process.versions.v8,
      process.versions.zlib,
    );
  }
  return result;
}
