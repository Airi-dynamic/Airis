import path from "node:path";
import { mkdir } from "node:fs/promises";
import { loadCacheSettings } from "../../scripts/config-runtime.mjs";
import { atomicWrite, keyOf } from "../../compiler/storage/store.mjs";

/** CLI and watch share a successful baseline by material parameters, not by
 * argument spelling, port or whether a preview was requested. */
export function playgroundBaseline(root, args) {
  const option = (name, fallback) => {
    const at = args.indexOf(name);
    return at < 0 ? fallback : args[at + 1];
  };
  const kind = option("--kind"),
    parameters = {
      kind,
      sourceSet: option("--source-set", null),
      minimap: option("--map", kind === "framework" ? "1" : "0") === "1",
      sections: Number(option("--sections", "0")),
      depth: Number(option("--depth", "0")),
      paragraphs: Number(option("--paragraphs", "0")),
      raw: args.includes("--raw"),
    },
    scope = keyOf("playground-development/2", parameters),
    cache = path.resolve(root, loadCacheSettings(root).buildCacheDir),
    directory = path.join(cache, "playground/development", scope);
  return {
    parameters,
    scope,
    directory,
    pointer: path.join(directory, "current.json"),
    frameworkOutput:
      parameters.minimap && !parameters.sections && !parameters.depth && !parameters.paragraphs
        ? path.join(cache, "playground/framework/html")
        : path.join(cache, "playground/framework/variants", scope, "html"),
  };
}

export async function savePlaygroundBaseline(baseline, artifact) {
  await mkdir(baseline.directory, { recursive: true });
  await atomicWrite(baseline.pointer, JSON.stringify({ scope: baseline.scope, artifact }) + "\n");
}

/** The counts come from the frozen catalogue embedded in the delivered page.
 * A fresh inventory can already refer to a different version of the drafts. */
export function printInspectionLinks(url, artifact) {
  const counts = artifact?.inspectionCounts;
  if (!counts) {
    console.log("按类型检查可在页面地址后加 ?inspection-type=类型名，按分工加 ?inspection-lane=1（1–16）。");
    return;
  }
  const link = new URL(url);
  console.log("直接打开指定类型，按分工查看可在下列地址后加 &inspection-lane=1（1–16）。");
  for (const [type, count] of Object.entries(counts)) {
    if (!count) continue;
    link.searchParams.set("inspection-type", type);
    console.log(`  ${type} · ${count} 块  ${link.href}`);
  }
}
