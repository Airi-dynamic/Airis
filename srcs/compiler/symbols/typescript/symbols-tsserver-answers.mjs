/** Async position answers for the scoped collector. ASTs supply candidates only. */
import path from "node:path";
import { TsServerSourceCoordinates } from "./symbols-tsserver.mjs";
import { tsResponseSourceBindings, tsResponseRebaser } from "./symbols-tsserver-frozen-paths.mjs";

const commands = {
  getDefinitionAtPosition: "definition",
  getTypeDefinitionAtPosition: "typeDefinition",
  getImplementationAtPosition: "implementation",
  getReferencesAtPosition: "references",
};
const parts = (value) => (typeof value === "string" ? [{ text: value, kind: "text" }] : (value ?? []));

export class TsServerAnswers {
  constructor(session, sources, { onRaw, cache, signal, beforeSave } = {}) {
    this.session = session;
    this.sources = sources;
    this.onRaw = onRaw;
    this.cache = cache;
    this.signal = signal;
    this.beforeSave = beforeSave;
    this.cachedFiles = new Map();
    this.coordinates = new Map();
    for (const [name, item] of sources)
      this.coordinates.set(path.resolve(name), new TsServerSourceCoordinates(item.source.text));
  }
  async response(command, fileName, offset) {
    if (this.signal?.aborted) throw this.signal.reason ?? Error("tsserver collection cancelled");
    const file = path.resolve(fileName),
      coordinates = this.coordinates.get(file);
    if (!coordinates) throw Error(`tsserver query source is not frozen: ${file}`);
    const request = { file, ...coordinates.position(offset) };
    const item = this.sources.get(file);
    let cachedFile, cached;
    if (this.cache) {
      if (!this.cachedFiles.has(item.name))
        this.cachedFiles.set(item.name, this.cache.file(item.name, item.hash, this.cache.identity));
      cachedFile = await this.cachedFiles.get(item.name);
      cached = await this.cache.get(cachedFile, offset);
    }
    const old = cached?.queries?.[command];
    const reused = Array.isArray(old?.sourceBindings) ? old : undefined;
    let response,
      sourceBindings = reused?.sourceBindings;
    if (reused) response = reused.response;
    else {
      try {
        response = await this.session.request(command, request, { signal: this.signal });
      } catch (error) {
        if (error.response)
          await this.onRaw?.({
            command,
            arguments: request,
            offset,
            response: error.response,
            directory: this.session.directory,
            reused: false,
            toolchain: this.session.toolchain,
          });
        throw error;
      }
      if (cachedFile || this.onRaw)
        sourceBindings = tsResponseSourceBindings(response, this.sources, this.session.directory);
      if (cachedFile)
        await this.cache.set(cachedFile, offset, {
          ...cached,
          queries: {
            ...cached?.queries,
            [command]: {
              directory: this.session.directory,
              response,
              sourceBindings,
            },
          },
        });
    }
    await this.onRaw?.({
      command,
      arguments: request,
      offset,
      response,
      directory: reused?.directory ?? this.session.directory,
      requestDirectory: this.session.directory,
      sourceBindings,
      reused: Boolean(reused),
      toolchain: this.session.toolchain,
    });
    if (!response.success) return undefined;
    if (!reused) return response.body;
    this.rebase ??= tsResponseRebaser(this.sources, this.session.directory);
    return this.rebase(response, reused).body;
  }
  async getQuickInfoAtPosition(fileName, offset) {
    const info = await this.response("quickinfo", fileName, offset);
    if (!info) return undefined;
    if (typeof info.displayString !== "string") throw Error("invalid tsserver quickinfo response");
    return {
      kind: info.kind,
      kindModifiers: info.kindModifiers,
      textSpan: this.coordinates.get(path.resolve(fileName)).textSpan(info),
      displayParts: parts(info.displayString),
      documentation: parts(info.documentation),
      tags: (info.tags ?? []).map((tag) => ({ ...tag, text: parts(tag.text) })),
    };
  }
  async relation(method, fileName, offset) {
    const raw = await this.response(commands[method], fileName, offset);
    if (!raw) return [];
    const targets = method === "getReferencesAtPosition" ? raw.refs : raw;
    if (!Array.isArray(targets)) throw Error(`invalid tsserver ${commands[method]} response`);
    return targets.map((target) => {
      if (typeof target.file !== "string" || !path.isAbsolute(target.file))
        throw Error("invalid tsserver target file");
      const fileName = path.resolve(target.file),
        coordinates = this.coordinates.get(fileName);
      // Preserve an actual external target for the scope policy to classify.
      // Do not invent an offset or load unauthenticated source from disk.
      return {
        ...target,
        fileName,
        ...(coordinates ? { textSpan: coordinates.textSpan(target) } : { unfrozenSource: true }),
      };
    });
  }
  getDefinitionAtPosition(fileName, offset) {
    return this.relation("getDefinitionAtPosition", fileName, offset);
  }
  getTypeDefinitionAtPosition(fileName, offset) {
    return this.relation("getTypeDefinitionAtPosition", fileName, offset);
  }
  getImplementationAtPosition(fileName, offset) {
    return this.relation("getImplementationAtPosition", fileName, offset);
  }
  getReferencesAtPosition(fileName, offset) {
    return this.relation("getReferencesAtPosition", fileName, offset);
  }
  async dispose() {
    try {
      // A rejected collection must not poison the resume cache. Validate even
      // on the error path; unchanged-input failures can retain safe checkpoints.
      await this.beforeSave?.({ full: true });
      for (const file of this.cachedFiles.values()) await this.cache?.save(await file);
    } finally {
      await this.session.dispose();
      this.coordinates.clear();
      this.cachedFiles.clear();
    }
  }
  async finishFile(name) {
    const file = this.cachedFiles.get(name);
    if (file && (await file).dirty) {
      await this.beforeSave?.();
      await this.cache.save(await file);
    }
  }
}
