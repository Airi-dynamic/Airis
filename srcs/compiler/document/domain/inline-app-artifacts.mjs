import path from "node:path";
import { readFileSync, readdirSync, statSync, realpathSync, existsSync } from "node:fs";
import { parse as parseHtml } from "parse5";
import { parseInlineApp } from "../../../plugins/inline-app/inline-app-domain.mjs";
import { validAppPath } from "../../../src/shared/wire/inline-app-path.mjs";
import { inlineAppIdentity } from "../../../plugins/inline-app/inline-app-render.mjs";
import { canonical, digest } from "../../storage/content-identity.mjs";
import { createDocumentSyntax, readDocumentSyntax } from "../syntax/document-syntax.mjs";
import { captureCompileOptions, deriveCompileOptions } from "../../execution/compile-request.mjs";

// Inline applications belong to the site that registers them: the project root decides
// assets/inline-apps, never the framework checkout this module happens to live in.
function applicationRoot({ root, sourcePath }) {
  if (root) {
    const owned = path.join(root, "assets/inline-apps");
    if (!existsSync(owned)) throw Error("找不到站点应用目录 assets/inline-apps");
    return realpathSync(owned);
  }
  if (!sourcePath) throw Error("inline-app src 需要站点根目录或文档路径");
  let dir = path.dirname(path.resolve(sourcePath));
  for (;;) {
    const root = path.join(dir, "assets/inline-apps");
    if (existsSync(root)) return realpathSync(root);
    const parent = path.dirname(dir);
    if (dir === parent) throw Error("找不到仓内应用目录 assets/inline-apps");
    dir = parent;
  }
}

function captureDirectory(root, src) {
  const dir = path.resolve(root, path.dirname(src));
  if (realpathSync(dir) !== dir || !statSync(path.join(dir, "index.html")).isFile())
    throw Error("无效的 inline-app 入口：" + src);
  const files = Object.create(null);
  function read(relative) {
    for (const entry of readdirSync(path.join(dir, relative), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const name = path.posix.join(relative, entry.name);
      if (!validAppPath(name) || entry.isSymbolicLink()) throw Error("无效的应用交付文件：" + name);
      if (entry.isDirectory()) read(name);
      else if (entry.isFile()) files[name] = readFileSync(path.join(dir, name)).toString("base64");
      else throw Error("应用交付目录只接受普通文件：" + name);
    }
  }
  read("");
  return files;
}

export function captureInlineAppInputs(source, options = {}) {
  if (options.inlineAppInputs) return options.inlineAppInputs;
  const inputs = { models: [], directories: Object.create(null) };
  if (!/(?:`{3,}|~{3,})[ \t]*inline-app(?:\s|$)/mu.test(source)) return inputs;
  const syntax = options.syntaxInput ?? createDocumentSyntax(source, options);
  const nodes = [readDocumentSyntax(syntax, source)];
  while (nodes.length) {
    const node = nodes.pop();
    nodes.push(...(node.children ?? []).slice().reverse());
    if (node.type !== "code" || node.lang !== "inline-app") continue;
    const model = parseInlineApp(node.value, node.meta);
    inputs.models.push(model);
    if (model.src && !Object.hasOwn(inputs.directories, model.src))
      inputs.directories[model.src] = captureDirectory(applicationRoot(options), model.src);
  }
  return inputs;
}

export function captureDocumentInlineAppInputs(source, options = {}) {
  const captured = captureCompileOptions(options);
  return captured.inlineAppInputs
    ? captured
    : deriveCompileOptions(captured, {
        inlineAppInputs: captureInlineAppInputs(source, captured),
      });
}

// File documents may have opaque origins. Detect the module request at
// capture time, when the embedded document is still readable by its owner.
function loadsLocalModule(node) {
  if (node.tagName === "script") {
    const attr = (name) => node.attrs.find((item) => item.name === name)?.value.trim();
    const src = attr("src");
    if (src && attr("type")?.toLowerCase() === "module" && !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(src))
      return true;
  }
  return node.childNodes?.some(loadsLocalModule) ?? false;
}

export function prepareInlineAppArtifacts(input) {
  const references = Object.create(null),
    moduleEntries = Object.create(null),
    payloads = Object.create(null),
    roots = new Map();
  for (const model of input?.models ?? []) {
    const files = model.src
      ? input.directories[model.src]
      : { "index.html": Buffer.from(model.html).toString("base64") };
    let prefix = roots.get(files);
    if (!prefix) {
      const inventory = Object.entries(files).map(([name, encoded]) => [
        name,
        digest(Buffer.from(encoded, "base64")),
      ]);
      prefix = "inline-apps/" + digest(canonical(inventory)) + "/";
      const html = Buffer.from(files["index.html"], "base64").toString("utf8");
      if (loadsLocalModule(parseHtml(html))) moduleEntries[prefix + "index.html"] = true;
      for (const [name, data] of Object.entries(files)) payloads[prefix + name] = data;
      roots.set(files, prefix);
    }
    references[inlineAppIdentity(model)] = prefix + "index.html";
  }
  return { references, payloads, moduleEntries };
}
