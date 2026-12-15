/** Index retained native preparation rows in legacy delivery sidecars. This
 * changes only derived lookup tables, preserving answers and source contexts. */
import { fileURLToPath } from "node:url";
import { semanticModuleClosure } from "../../semantic/evidence/semantic-module-closure.mjs";
import { CompilerSession } from "../../storage/store.mjs";
import { canonical } from "../../storage/content-identity.mjs";
import { navigationResourceRefs, readerAttachmentRefs, validateRef } from "../../symbols/symbols-graph.mjs";
import { ReaderFeatureReader } from "../../../src/shared/reader/reader-features.mjs";
import { hierarchyPreparePositions } from "../../symbols/reader/symbols-reader-hierarchy-positions.mjs";
import { packReaderJsonResource } from "../../symbols/reader/symbols-reader-features.mjs";

export async function refreshReaderHierarchyNavigation(graph, root) {
  // These roots already have no work in the actual refresh producer below.
  // Authenticate the current root before deciding; a pathname/hash or a caller
  // hint never substitutes for reading its native typed payload.
  const current = await graph.read(root);
  navigationResourceRefs(current);
  if (current.kind !== "index") throw Error("reader navigation refresh requires an index");
  if (current.abi === "airi-navigation/5" || !current.readerFeatures) return { ref: root, value: current };
  const session = new CompilerSession(graph.store.root);
  const implementation = await semanticModuleClosure(
    ["srcs/compiler/navigation/records/reader-hierarchy-navigation-refresh.mjs"],
    {
      root: fileURLToPath(new URL("../../../../", import.meta.url)),
      packageLocks: ["srcs/package-lock.json"],
    },
  );
  let refreshedValue;
  const result = await session.node(
    "reader-hierarchy-navigation-refresh",
    1,
    {},
    [root.hash, implementation.identity],
    async () => {
      const features = new ReaderFeatureReader(graph);
      const read = async (ref) => {
        const value = await graph.read(ref);
        navigationResourceRefs(value);
        return value;
      };
      const entries = async (ref) => {
        const value = await read(ref);
        if (value.kind !== "table") throw Error("reader navigation refresh requires a table");
        if (value.entries) return value.entries;
        const rows = [];
        for (const child of Object.values(value.children)) rows.push(...(await entries(child)));
        return rows;
      };
      const table = (rows) => graph.table(rows, { resources: true });
      const pending = new Map();
      const scope = (root, index) => {
        if (pending.has(root.hash)) return pending.get(root.hash);
        const work = (async () => {
          if (await graph.lookup(root, "hierarchySelections")) return root;
          const context = await features.context(root, index),
            rows = await entries(root);
          const refs = new Map(rows),
            fileRows = await entries(await features.required(root, "files"));
          let changed = false;
          const updatedFiles = [];
          for (const [file, ref] of fileRows) {
            const fields = await entries(ref),
              identity = await features.json(await features.required(ref, "identity"));
            if (identity.context !== context.context) throw Error("legacy reader file context mismatch");
            const updated = [];
            for (const [key, resource] of fields) {
              let next = resource;
              if (
                ["callHierarchy", "typeHierarchy"].includes(key) &&
                !(await graph.lookup(resource, "positions"))
              ) {
                const meta = await features.json(await features.required(resource, "meta"));
                if (["result", "queried-empty"].includes(meta.status)) {
                  const prepared = [];
                  let after = 0;
                  do {
                    const page = await features.page(resource, { after, limit: 64 });
                    prepared.push(...page.items);
                    after = page.after;
                  } while (after !== null);
                  const positions = [];
                  for (const [offset, { answer }] of hierarchyPreparePositions(prepared, context.context)) {
                    if (answer.items.length) {
                      const hierarchy = await features.required(root, "hierarchy");
                      for (const id of answer.items) {
                        const node = await features.json(
                          await features.required(await features.required(hierarchy, id), "identity"),
                        );
                        if (
                          node.id !== id ||
                          (node.family ?? "callHierarchy") !== key ||
                          (node.queryOrigin !== undefined && node.queryOrigin !== file)
                        )
                          throw Error("legacy hierarchy preparation differs from its native origin");
                      }
                    }
                    positions.push([String(offset), await packReaderJsonResource(graph, answer)]);
                  }
                  next = await table([...(await entries(resource)), ["positions", await table(positions)]]);
                }
              }
              updated.push([key, next]);
              if (next.hash !== resource.hash) changed = true;
            }
            updatedFiles.push([
              file,
              updated.some(([, value], i) => value.hash !== fields[i][1].hash) ? await table(updated) : ref,
            ]);
          }
          if (changed) refs.set("files", await table(updatedFiles));
          if (!refs.has("hierarchySelections")) {
            const groups = new Map();
            for (const [id, ref] of await entries(await features.required(root, "hierarchy"))) {
              const node = await features.json(await features.required(ref, "identity"));
              if (
                node.id !== id ||
                !["callHierarchy", "typeHierarchy"].includes(node.family ?? "callHierarchy") ||
                typeof node.file !== "string" ||
                !Number.isSafeInteger(node.selection?.start) ||
                !Number.isSafeInteger(node.selection?.end) ||
                node.selection.start < 0 ||
                node.selection.end < node.selection.start
              )
                throw Error("invalid legacy hierarchy selection");
              const key = canonical([node.family ?? "callHierarchy", node.file, node.selection.start]);
              const ids = groups.get(key) ?? [];
              ids.push(id);
              groups.set(key, ids);
            }
            const selected = [];
            for (const [key, ids] of [...groups].sort(([a], [b]) => a.localeCompare(b)))
              selected.push([key, await packReaderJsonResource(graph, ids.sort())]);
            refs.set("hierarchySelections", await table(selected));
            changed = true;
          }
          return changed ? table([...refs]) : root;
        })();
        pending.set(root.hash, work);
        return work;
      };
      const refresh = async (ref) => {
        const value = await read(ref);
        if (value.kind !== "index") throw Error("reader navigation refresh requires an index");
        // Independent variant proofs bind exact child roots. Keep legacy
        // wrappers readable rather than rewriting their certified boundaries;
        // newly assembled children already carry preparation position tables.
        if (value.abi === "airi-navigation/5") return ref;
        if (!value.readerFeatures) return ref;
        const attachment = value.readerFeatures,
          registry = attachment.root;
        const scopeRows = await entries(await features.required(registry, "scopes"));
        const replacements = new Map(),
          scopes = [];
        for (const [context, old] of scopeRows) {
          const next = await scope(old, attachment.index);
          replacements.set(old.hash, next);
          scopes.push([context, next]);
        }
        if (scopeRows.every(([, old]) => replacements.get(old.hash).hash === old.hash)) return ref;
        const files = [];
        for (const [file, old] of await entries(await features.required(registry, "files"))) {
          const next = replacements.get(old.hash);
          if (!next) throw Error("legacy reader registry file has no authenticated context");
          files.push([file, next]);
        }
        const fields = new Map(await entries(registry));
        fields.set("scopes", await table(scopes));
        fields.set("files", await table(files));
        const wrapped = { ...value, readerFeatures: { ...attachment, root: await table([...fields]) } };
        return graph.put("index", wrapped, [
          value.files,
          value.symbols,
          value.guides,
          ...readerAttachmentRefs(wrapped),
        ]);
      };
      return { ref: await refresh(root) };
    },
    {
      verify: (value) => Boolean(value?.ref),
      restore: async (value) => {
        try {
          validateRef(value.ref);
          refreshedValue = await graph.read(value.ref);
          return true;
        } catch {
          refreshedValue = undefined;
          return false;
        }
      },
    },
  );
  // This value belongs to the completed final root, including cache restore.
  // The consumer need not read/decompress the same root again.
  refreshedValue ??= await graph.read(result.value.ref);
  return { ref: result.value.ref, value: refreshedValue };
}
