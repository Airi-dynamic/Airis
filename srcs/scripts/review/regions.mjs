import { excerpt } from "./source.mjs";

export function applyRegions(manifest, sources, blocks, regions = []) {
  if (!Array.isArray(regions)) throw new Error("regions 必须为列表");
  const changed = { before: new Set(), after: new Set() },
    rules = { before: new Map(), after: new Map() };
  for (const file of manifest.files)
    for (const side of ["before", "after"]) {
      const p = side === "before" ? file.oldPath : file.newPath;
      for (const n of file.required[side]) changed[side].add(`${p}:${n}`);
    }
  for (const region of regions) {
    if (
      !region ||
      Object.keys(region).some((k) => !["before", "after", "role", "state"].includes(k)) ||
      !["core", "peripheral"].includes(region.role) ||
      !["expanded", "collapsed", "omit"].includes(
        region.state ?? (region.role === "core" ? "expanded" : "collapsed"),
      )
    )
      throw new Error("region 使用 before/after、role: core|peripheral、state: expanded|collapsed|omit");
    if (!region.before && !region.after) throw new Error("region 缺少源码范围");
    for (const side of ["before", "after"]) {
      if (!region[side]) continue;
      for (const spec of Array.isArray(region[side]) ? region[side] : [region[side]]) {
        const ref = excerpt(sources, side, spec),
          state = region.state ?? (region.role === "core" ? "expanded" : "collapsed");
        for (let n = ref.start; n < ref.start + ref.lines.length; n++) {
          if (
            !blocks.some(
              (b) =>
                b[side].path === ref.path && n >= b[side].start && n < b[side].start + b[side].lines.length,
            )
          )
            throw new Error(`region 不在摘抄内: ${side}:${ref.path}:L${n}`);
          const key = `${ref.path}:${n}`;
          if (rules[side].has(key)) throw new Error(`region 重叠: ${side}:${ref.path}:L${n}`);
          if (changed[side].has(key) && state !== "expanded")
            throw new Error(`变更行必须展开，不得省略或折叠: ${side}:${ref.path}:L${n}`);
          rules[side].set(key, { role: region.role, state });
        }
      }
    }
  }
  for (const block of blocks)
    for (const row of block.rows) {
      const states = [];
      for (const [side, key] of [
        ["before", "old"],
        ["after", "new"],
      ]) {
        if (row[key] === null) continue;
        const ref = block[side],
          identity = `${ref.path}:${ref.start + row[key]}`;
        const change = changed[side].has(identity),
          rule = rules[side].get(identity);
        row[`${side}Role`] = change ? "change" : (rule?.role ?? "peripheral");
        row[`${side}State`] = change ? "expanded" : (rule?.state ?? "collapsed");
        states.push(row[`${side}State`]);
      }
      // A paired cell cannot vanish underneath a visible counterpart.
      if (states.includes("omit") && states.some((s) => s !== "omit"))
        throw new Error("同一对齐行两侧必须同时 omit；请拆分配对或调整 region");
      row.display = states.includes("expanded")
        ? "expanded"
        : states.every((s) => s === "omit")
          ? "omit"
          : "collapsed";
    }
}
