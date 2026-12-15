import type { CompiledReadingUnit } from "./compiled-reading-view";

export type ReadingShardPlacement = { scope: string; ordinal: number } | { key: string };
type NativeNode = CompiledReadingUnit["nodes"][number];
export type LocalReadingNode = NativeNode & { shard?: ReadingShardPlacement };
export type SharedReadingNode = Omit<LocalReadingNode, "shell"> & {
  anchor: string | null;
  flowKey?: string;
  members?: [string, string][];
};
export type LocalReadingUnit = Omit<CompiledReadingUnit, "version" | "nodes"> & {
  version: 2;
  nodes: LocalReadingNode[];
  shared: { key: string; shell?: true; reserve?: true; recipe?: true }[];
};
export type DeliveredReadingShared = Omit<NativeNode, "offset"> & {
  from: number;
  members?: [string, string][];
};
export type ReadingLeafClosure = {
  version: 1;
  shared: DeliveredReadingShared[];
  members: [string, string][];
};

/** Physical delivery binds placement once. The semantic local recipes keep
 * their identity; reading a leaf supplies every shell needed by its rows. */
export function readingLeafShared(closure: ReadingLeafClosure): Map<string, SharedReadingNode> {
  return new Map(
    closure.shared.map(({ from, ...entry }) => [entry.node.key, { ...entry, offset: from, anchor: null }]),
  );
}

/** Bind immutable native content to this page's current placement. All named
 * ancestors were supplied in one batch; placement never discovers more nodes. */
export function placeCompiledReadingUnit(
  unit: LocalReadingUnit,
  rowFrom: number,
  shared: ReadonlyMap<string, SharedReadingNode>,
  scopes: ReadonlyMap<string, number>,
  shards: ReadonlyMap<string, number>,
  flows: ReadonlyMap<string, number>,
): CompiledReadingUnit {
  const local = new Map(unit.nodes.map((entry) => [entry.node.key, entry])),
    declared = new Set(unit.shared.map(({ key }) => key)),
    positions = new Map(unit.nodes.map((entry) => [entry.node.key, rowFrom + entry.offset]));
  const position = (key: string, active = new Set<string>()): number => {
    const known = positions.get(key);
    if (known !== undefined) return known;
    const entry = declared.has(key) && shared.get(key);
    if (!entry || active.has(key)) throw Error("编译阅读外壳缺少完整放置路径");
    active.add(key);
    const origin = entry.flowKey
      ? flows.get(entry.flowKey)
      : entry.anchor === null
        ? 0
        : position(entry.anchor, active);
    if (origin === undefined) throw Error("编译阅读外壳缺少当前正文放置");
    const from = origin + entry.offset;
    positions.set(key, from);
    return from;
  };
  const placeNode = (entry: LocalReadingNode, offset = entry.offset): NativeNode => {
    const { shard, ...native } = entry;
    if (!shard) return { ...native, offset };
    const base = "scope" in shard ? scopes.get(shard.scope) : shards.get(shard.key);
    if (base === undefined) throw Error("编译阅读片段缺少当前分片放置");
    return {
      ...native,
      offset,
      node: { ...native.node, shard: base + ("scope" in shard ? shard.ordinal : 0) },
    };
  };
  const nodes = unit.nodes.map((entry) => placeNode(entry)),
    ranges = [...unit.ranges],
    shells = [...unit.shells],
    members = new Map(unit.members);
  for (const reference of unit.shared) {
    const entry = shared.get(reference.key);
    if (!entry || entry.node.key !== reference.key) throw Error("编译阅读外壳与目录不一致");
    const from = position(reference.key) - rowFrom,
      to = from + entry.node.span!.count;
    if (!local.has(reference.key)) {
      const { anchor: _anchor, flowKey: _flowKey, members: resources, recipe, ...native } = entry;
      nodes.push(
        placeNode(
          {
            ...native,
            ...(reference.recipe && recipe ? { recipe } : {}),
            ...(reference.shell ? { shell: true } : {}),
          },
          from,
        ),
      );
      for (const [digest, address] of resources ?? []) members.set(digest, address);
    }
    if (!reference.shell) ranges.push({ from, to });
    if (reference.reserve) shells.push({ key: reference.key, from, to });
  }
  return {
    version: 1,
    ordinary: unit.ordinary,
    extent: unit.extent,
    nodes,
    ranges,
    shells,
    members: [...members],
    ...(unit.contents ? { contents: unit.contents } : {}),
  };
}
