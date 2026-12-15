/** Mark immutable index storage edges without decoding every business value.
 * Persistent generations share most subtrees: a marked node seals all of its
 * descendants, so a second head only walks its changed structural paths. */
export function navigationBundleRetainer(get) {
  const trees = new Set(),
    generations = new Set(),
    projects = new Set();
  const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
  const tree = async (ref, layout = ref?.layout) => {
    if (!ref) return;
    if (!hex(ref.ref) || typeof layout !== "string") throw Error("Invalid retained navigation index");
    if (trees.has(ref.ref)) return;
    const node = JSON.parse(await get(ref.ref));
    if (node.v !== 2 || node.layout !== layout) throw Error("Unknown retained navigation index schema");
    if (node.kind === "branch") {
      if (!Array.isArray(node.children) || node.children.length < 2)
        throw Error("Invalid retained navigation branch");
      for (const child of node.children) await tree(child, layout);
    } else if (node.kind === "leaf") {
      if (!Array.isArray(node.rows) || !node.rows.length) throw Error("Invalid retained navigation leaf");
      for (const row of node.rows) {
        if (Object.hasOwn(row, "inline")) {
          if (typeof row.inline !== "string") throw Error("Invalid inline navigation state");
        } else {
          if (!hex(row.value) || !Number.isSafeInteger(row.size) || row.size < 1)
            throw Error("Invalid retained navigation value");
          if ((await get(row.value)).length !== row.size) throw Error("Changed retained navigation value");
        }
      }
    } else throw Error("Unknown retained navigation node kind");
    trees.add(ref.ref);
  };
  const generation = async (artifact) => {
    if (generations.has(artifact)) return;
    if (!hex(artifact)) throw Error("Invalid navigation generation artifact");
    const value = JSON.parse(await get(artifact));
    if (value.kind !== "navigation-bundle-state" || value.version !== 1)
      throw Error("Unknown retained navigation generation");
    for (const ref of [
      value.nativeInventory.tree,
      value.parents,
      value.owners,
      value.bundles,
      value.physical,
    ])
      await tree(ref);
    generations.add(artifact);
  };
  const project = async (saved) => {
    if (projects.has(saved.artifact)) return;
    if (!hex(saved.artifact)) throw Error("Invalid navigation project artifact");
    const value = JSON.parse(await get(saved.artifact));
    if (value.kind !== "navigation-bundle-project" || value.version !== 1)
      throw Error("Unknown retained navigation project");
    await generation(value.global);
    await tree(value.inventory.tree);
    for (const hash of Object.values(value.outputsShards)) {
      if (!hex(hash)) throw Error("Invalid retained navigation ownership shard");
      await get(hash);
    }
    projects.add(saved.artifact);
  };
  return { tree, generation, project };
}
