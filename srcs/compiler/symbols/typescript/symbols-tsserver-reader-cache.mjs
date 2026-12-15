/** File-local checkpoints for genuine tsserver reader requests. Configuration
 * commands always run: cached answers cannot configure a newly started server.
 * Paths are rebased only within the identical frozen project; dependencies and
 * toolchain remain part of the caller's sealed cache identity. */
import path from "node:path";
import { keyOf } from "../../storage/content-identity.mjs";
import { PositionQueryCache } from "../providers/symbols-query-cache.mjs";
import {
  tsResponseSourceBindings,
  tsResponseRebaser,
  tsSourceInventory,
} from "./symbols-tsserver-frozen-paths.mjs";

const pathKeys = new Set(["file", "fileName", "projectFileName", "filesToSearch"]);
function paths(value, directory, replacement, key) {
  if (Array.isArray(value)) return value.map((item) => paths(item, directory, replacement, key));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, paths(item, directory, replacement, name)]),
    );
  if (typeof value === "string" && pathKeys.has(key) && value.startsWith(directory + path.sep))
    return replacement + value.slice(directory.length);
  return value;
}

export class TsReaderQueryCache {
  constructor(root, identity, session, sources, beforeSave) {
    this.cache = new PositionQueryCache(root, keyOf("tsserver-reader-query-cache/1", identity));
    this.session = session;
    this.sources = sources;
    this.sourceInventory = tsSourceInventory(sources);
    this.beforeSave = beforeSave;
    this.files = new Map();
    this.counters = { actual: 0, reused: 0, configurations: 0 };
  }
  async file(name, hash) {
    if (!this.files.has(name)) this.files.set(name, this.cache.file(name, hash, this.cache.identity));
    return this.files.get(name);
  }
  async request(command, args, options) {
    const check = () => {
      if (options?.signal?.aborted) throw options.signal.reason ?? Error("reader cache request cancelled");
    };
    const preserve = (error, response) => {
      const failure = error instanceof Error ? error : new Error(String(error), { cause: error });
      failure.readerRawCapture = { command, arguments: args, response, directory: this.session.directory };
      return failure;
    };
    check();
    if (command === "configure") {
      const response = await this.session.request(command, args, options);
      try {
        check();
      } catch (error) {
        throw preserve(error, response);
      }
      this.counters.configurations++;
      return { response, reused: false, directory: this.session.directory };
    }
    const source = args.file && this.sources.get(path.resolve(args.file));
    if (args.file && !source) throw Error("reader query cache source is not frozen");
    const file = await this.file(source?.name ?? "@workspace", source?.hash ?? this.cache.identity);
    const key = keyOf(command, paths(args, this.session.directory, "@frozen-project"));
    const old = await this.cache.get(file, key);
    check();
    if (
      old?.command === command &&
      old.response?.command === command &&
      (old.response.success === true || old.response.message === "No content available.") &&
      typeof old.directory === "string" &&
      Array.isArray(old.sourceBindings) &&
      old.sourceInventory === this.sourceInventory
    ) {
      await this.beforeSave();
      check();
      this.counters.reused++;
      this.rebase ??= tsResponseRebaser(this.sources, this.session.directory);
      return {
        response: this.rebase(old.response, old),
        originalResponse: old.response,
        sourceBindings: old.sourceBindings,
        reused: true,
        directory: old.directory,
      };
    }
    // A timeout/error never becomes an empty cached result.
    const response = await this.session.request(command, args, options);
    try {
      check();
      await this.beforeSave();
      check();
      if (
        response?.command !== command ||
        !(response.success === true || response.message === "No content available.")
      )
        throw Error("unverifiable reader cache response");
      const sourceBindings = tsResponseSourceBindings(response, this.sources, this.session.directory);
      await this.cache.set(file, key, {
        command,
        response,
        directory: this.session.directory,
        sourceBindings,
        sourceInventory: this.sourceInventory,
      });
      this.counters.actual++;
      return { response, reused: false, directory: this.session.directory, sourceBindings };
    } catch (error) {
      throw preserve(error, response);
    }
  }
  async finishFile(name) {
    const pending = this.files.get(name);
    if (pending && (await pending).dirty) {
      await this.beforeSave();
      await this.cache.save(await pending);
    }
  }
  async dispose() {
    try {
      // Intermediate edits invalidate the capture even if bytes were restored.
      await this.beforeSave({ full: true });
      for (const pending of this.files.values()) await this.cache.save(await pending);
    } finally {
      this.files.clear();
    }
  }
}
