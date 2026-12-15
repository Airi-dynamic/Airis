import path from "node:path";
import { outputsValidEach } from "../../output/transaction.mjs";
import { readDslInventory } from "./dsl-source-inventory.mjs";
import { DslSourceInventory } from "./dsl-source-inventory-records.mjs";

export { DslSourceInventory } from "./dsl-source-inventory-records.mjs";

/** Receipt verification belongs to the host. Products fingerprint the record
 * reader separately, while every opening still authenticates the inventory. */
export async function openDslSourceInventory(root, { manifest: captured } = {}) {
  const manifest = captured ?? (await readDslInventory(root));
  if (!manifest) throw Error("DSL 原文库存尚未生成");
  const directory = path.join(root, manifest.directory),
    valid = await outputsValidEach(
      directory,
      [["sources.sqlite", manifest.outputs["sources.sqlite"]]],
      manifest.stats,
    );
  if (!valid[0]) throw Error("DSL 原文库存缺失或摘要不符，请重新生成");
  return new DslSourceInventory(directory, manifest);
}
