/** Removed pages keep a small pointer result for readers of historical HTML. */
import { composeOutputManifests } from "./output-manifest.mjs";
import { diffOutputManifests } from "./manifest-delta.mjs";
import path from "node:path";
const pointer = (name) => name.endsWith(".html.current.json");
export async function retirePagePointers(store, before, after, { otherOwns = () => false, pageMoves } = {}) {
  const delta = diffOutputManifests(before?.outputs ?? {}, after?.outputs ?? {});
  const tombstones = { ...before?.pageTombstones, ...after?.pageTombstones };
  for (const name of Object.keys(tombstones)) if (otherOwns(name)) delete tombstones[name];
  for (const name of Object.keys(delta.set))
    if (pointer(name) && after?.pageTombstones?.[name] !== delta.set[name]) delete tombstones[name];
  const retired = new Set(Object.keys(tombstones));
  for (const name of delta.removed) if (pointer(name) && !otherOwns(name)) retired.add(name);
  let gone;
  for (const name of retired) {
    // A config entry never creates an otherwise private historical URL. Only
    // an actual live HTML and its pointer in this output can be destinations.
    const prior = path.posix.basename(name, ".html.current.json") + ".md";
    const target = pageMoves?.[prior];
    if (typeof target === "string" && /^[^/\\]+\.md$/u.test(target)) {
      const html = target.slice(0, -3) + ".html";
      const file = path.posix.join(path.posix.dirname(name), html);
      if (after.outputs[file] && after.outputs[file + ".current.json"]) {
        const redirect = encodeURIComponent(html);
        tombstones[name] = await store.put(JSON.stringify({ version: 1, gone: true, redirect }));
        continue;
      }
    }
    gone ??= await store.put(JSON.stringify({ version: 1, gone: true }));
    tombstones[name] = gone;
  }
  return {
    ...after,
    pageTombstones: tombstones,
    outputs: composeOutputManifests(after?.outputs ?? {}, tombstones),
  };
}
