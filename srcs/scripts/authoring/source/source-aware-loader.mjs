import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { digest } from "../../../compiler/storage/store.mjs";
import { projectRootPath } from "../../project-config.mjs";
import {
  expandSourceMetadata,
  parseSourceMetadata,
  sourceDocumentPath,
  sourceMetadataPath,
  SOURCE_METADATA_DIRECTORY,
  assertSourceLockLayout,
} from "../../../compiler/source/metadata/source-metadata.mjs";

const watchers = new WeakMap();
/** Feed generated source metadata into Astro's digest before glob's unchanged-entry shortcut. */
export function sourceAwareLoader(loader, { root = projectRootPath } = {}) {
  return {
    ...loader,
    name: "sources-" + loader.name,
    async load(context) {
      await assertSourceLockLayout(root);
      const salts = new Map(),
        documents = new Set();
      let registry;
      if (context.watcher) {
        registry = watchers.get(context.watcher);
        if (!registry) {
          registry = new Set();
          watchers.set(context.watcher, registry);
          context.watcher.on("all", (_event, changed) => {
            changed = path.resolve(changed);
            if (changed === path.join(root, "symbols.lock.json")) {
              for (const file of registry) context.watcher.emit("change", file);
            } else if (
              changed.startsWith(path.join(root, SOURCE_METADATA_DIRECTORY) + path.sep) &&
              changed.endsWith(".yaml")
            ) {
              const file = sourceDocumentPath(changed, root);
              if (registry.has(file)) context.watcher.emit("change", file);
            }
          });
        }
      }
      const entryTypes = new Map(
        [...context.entryTypes].map(([extension, entry]) => [
          extension,
          {
            ...entry,
            async getEntryInfo(input) {
              const file = fileURLToPath(input.fileUrl);
              if (file.endsWith(".md")) {
                documents.add(file);
                registry?.add(file);
                const metadataFile = sourceMetadataPath(file);
                const sidecar = await readFile(metadataFile).catch((error) => {
                  if (error.code === "ENOENT") return null;
                  throw error;
                });
                const lock = sidecar ? await readFile(path.join(root, "symbols.lock.json")) : null;
                const key = context.generateDigest(input.contents),
                  values = salts.get(key) ?? new Map();
                values.set(file, sidecar ? digest(sidecar) + ":" + digest(lock) : "none");
                salts.set(key, values);
                if (sidecar && /^source:\s*\S+/mu.test(input.contents)) {
                  const metadata = parseSourceMetadata(sidecar.toString("utf8"), { root });
                  input = {
                    ...input,
                    contents: expandSourceMetadata(input.contents, metadata).markdown,
                  };
                  if (
                    digest(await readFile(metadataFile)) !== digest(sidecar) ||
                    digest(await readFile(path.join(root, "symbols.lock.json"))) !== digest(lock)
                  )
                    throw Error("source inputs changed during Astro capture");
                }
              }
              return entry.getEntryInfo(input);
            },
          },
        ]),
      );
      await loader.load({
        ...context,
        entryTypes,
        generateDigest(value) {
          const key = context.generateDigest(value),
            values = salts.get(key);
          return values ? context.generateDigest([key, ...[...values.values()].sort()].join(":")) : key;
        },
      });
      // Directory watching includes future generated metadata creation/removal.
      for (const directory of new Set([...documents].map((file) => path.dirname(file))))
        context.watcher?.add(directory);
      context.watcher?.add(path.join(root, SOURCE_METADATA_DIRECTORY));
    },
  };
}
