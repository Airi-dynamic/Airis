import path from "node:path";
import { RESOURCE_DIRECTORIES, FRAMEWORK_RESOURCE_DIRECTORIES } from "../../config/resource-layout.mjs";
import { readFile } from "node:fs/promises";
import { digest } from "../../../compiler/storage/content-identity.mjs";
import { projectConfig, projectRootPath } from "../../project-config.mjs";
import {
  SOURCE_METADATA_DIRECTORY,
  sourceDocumentPath,
  sourceMetadataPath,
} from "../../../compiler/source/metadata/source-metadata.mjs";

export function sourceMaintenanceScope(root, broadInputs, input) {
  const file = path.resolve(input),
    relative = path.relative(root, file),
    metadataRoot = path.join(root, SOURCE_METADATA_DIRECTORY),
    inPath = (directory) => file === directory || file.startsWith(directory + path.sep),
    broad = broadInputs.some(inPath),
    metadata = inPath(metadataRoot),
    sourceInput =
      relative.startsWith("docs" + path.sep) && /(?:\.md|\/(?:collection|history)\.yaml)$/u.test(relative);
  if (!sourceInput && !broad && !metadata) return null;
  if (metadata) {
    if (!file.endsWith(".yaml")) return null;
    return path.relative(root, path.dirname(sourceDocumentPath(file, root)));
  }
  return broad || /\/(?:collection|history)\.yaml$/u.test(relative)
    ? "docs"
    : path.relative(root, path.dirname(file));
}

/** Sessionless safe maintenance; ambiguous work is left for the next conversation. */
export function sourceMaintenanceVitePlugin() {
  const root = projectRootPath,
    broadInputs = [
      path.join(root, "symbols.lock.json"),
      ...[...Object.values(RESOURCE_DIRECTORIES), ...Object.values(FRAMEWORK_RESOURCE_DIRECTORIES)].map(
        (directory) => path.join(root, directory),
      ),
      path.join(root, projectConfig.site.buildCacheDir, "symbols/receipts"),
      path.join(root, "srcs/playground/examples"),
    ],
    hashes = new Map(),
    pending = new Set();
  let running,
    timer,
    closed = false;
  const maintain = async (scope) => {
    // Keep the serve-only maintenance backend out of Astro's render closure.
    const backend = ["../../..", "compiler", "authoring", "maintenance", "source-maintenance.mjs"].join("/");
    const { maintainSources } = await import(backend);
    const report = await maintainSources({ root, scope, write: true, publishedOnly: true });
    for (const item of report.results) {
      hashes.set(path.join(root, item.document), item.hashes.markdown);
      if (item.hashes.metadata)
        hashes.set(sourceMetadataPath(path.join(root, item.document)), item.hashes.metadata);
    }
    return report;
  };
  return {
    name: "managed-source-maintenance",
    apply: "serve",
    async configureServer(server) {
      const report = await (running = maintain("docs"));
      running = null;
      if (report.tasks.length)
        server.config.logger.warn(
          `[sources] ${report.tasks.length} unresolved units; make sources ACTION=next`,
        );
      server.watcher.add([
        path.join(root, "docs"),
        path.join(root, SOURCE_METADATA_DIRECTORY),
        ...broadInputs,
      ]);
      const drain = async () => {
        if (closed) return;
        const scopes = pending.has("docs") ? ["docs"] : [...pending];
        pending.clear();
        try {
          for (const scope of scopes) await maintain(scope);
        } catch (error) {
          server.config.logger.error(`[sources] ${error.message}`);
        } finally {
          running = null;
          if (pending.size && !closed) timer = setTimeout(schedule, 100);
        }
      };
      const schedule = () => {
        if (!running && !closed) running = drain();
      };
      const onFile = async (_event, file) => {
        file = path.resolve(file);
        if (closed) return;
        const scope = sourceMaintenanceScope(root, broadInputs, file);
        if (!scope) return;
        await running?.catch(() => {});
        if (closed) return;
        const bytes = await readFile(file).catch(() => null);
        if (bytes && hashes.get(file) === digest(bytes)) return;
        pending.add(scope);
        clearTimeout(timer);
        timer = setTimeout(schedule, 100);
      };
      server.watcher.on("all", onFile);
      server.httpServer?.once("close", () => {
        closed = true;
        clearTimeout(timer);
        server.watcher.off("all", onFile);
      });
    },
  };
}
