/** Author operations run in the writable checkout, before immutable input capture. */
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { createHash } from "node:crypto";
import { parseDocument, isMap, isSeq, isScalar } from "yaml";
import { unified } from "unified";
import remarkParse from "remark-parse";
import { decodeString } from "micromark-util-decode-string";
import { ACTIVE_DSL_FENCES } from "../../plugins/sections/custom-block-validation.mjs";
import { formatSectionMirrors } from "../../scripts/markdown/format-section-mirrors.mjs";
import { documentIdentity } from "../../src/shared/wire/document-identity.mjs";
import { atomicWrite } from "../storage/store.mjs";
import {
  withSourceLocks,
  optionalText,
  jsonFile,
  maintenanceDirectory,
  authoringDirectory,
} from "./maintenance/source-maintenance-store.mjs";

const exec = promisify(execFile),
  parser = unified().use(remarkParse);
const hash = (text) => createHash("sha256").update(text).digest("hex");
const slash = (value) => value.split(path.sep).join("/");
const relative = (root, file) => slash(path.relative(root, file));
const inside = (root, file) => file.startsWith(root + path.sep);
async function markdownFiles(directory) {
  const result = [];
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await markdownFiles(file)));
    else if (entry.isFile() && entry.name.endsWith(".md")) result.push(file);
  }
  return result;
}
function bodyIdentity(text) {
  // The document title occupies only the opening preamble. Never inspect source fences.
  text = text.replace(/^(?:\s*<!--[\s\S]*?-->\s*)*/u, "");
  text = text.replace(/^> 版本范围：[^\r\n]*\r?\n\s*/u, "");
  const title =
    /^(?:#[^\r\n]*\r?\n)?```section title[^\r\n]*\r?\n[^\r\n]*\r?\n(?:context:[ \t]*NO_NEED_TO_EXPLAIN[ \t]*\r?\n)?```[ \t]*(?:\r?\n)?/u;
  text = title.test(text) ? text.replace(title, "") : text.replace(/^#[^\r\n]*(?:\r?\n)?/u, "");
  return hash(text.trim());
}
async function derivedJson(file, fallback, valid) {
  try {
    const value = await jsonFile(file, fallback);
    return valid(value) ? value : fallback;
  } catch (error) {
    if (error instanceof SyntaxError) return fallback;
    throw error;
  }
}
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
async function headDocuments(root) {
  try {
    return (
      await exec("git", ["ls-tree", "-rz", "--name-only", "HEAD", "--", "docs"], {
        cwd: root,
        maxBuffer: 16 * 2 ** 20,
      })
    ).stdout
      .split("\0")
      .filter((file) => file.endsWith(".md"));
  } catch {
    return [];
  }
}
function rewriteDestination(url, fromFile, toFile, renames, root, base) {
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(url)) return url;
  const split = url.search(/[?#]/u),
    suffix = split < 0 ? "" : url.slice(split),
    raw = split < 0 ? url : url.slice(0, split);
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return url;
  }
  let addressRoot = root,
    prefix = "",
    absolute = decoded.startsWith("/")
      ? path.join(root, decoded)
      : path.resolve(path.dirname(fromFile), decoded);
  const html = absolute.endsWith(".html"),
    key = (file) => (html ? file.slice(0, -5) + ".md" : file);
  if (decoded.startsWith("/") && !renames.has(key(absolute))) {
    const candidate = path.join(root, "docs", decoded);
    if (renames.has(key(candidate))) {
      absolute = candidate;
      addressRoot = path.join(root, "docs");
    } else if (base && decoded.startsWith(base.replace(/\/$/u, "") + "/")) {
      const candidate = path.join(root, "docs", decoded.slice(base.replace(/\/$/u, "").length));
      if (renames.has(key(candidate))) {
        absolute = candidate;
        addressRoot = path.join(root, "docs");
        prefix = base.replace(/\/$/u, "");
      }
    }
  }
  const target = key(absolute),
    moved = renames.get(target);
  if (!moved && path.dirname(fromFile) === path.dirname(toFile)) return url;
  const final = (moved ?? target).replace(/\.md$/u, html ? ".html" : ".md");
  const dest = decoded.startsWith("/")
    ? prefix + "/" + relative(addressRoot, final)
    : slash(path.relative(path.dirname(toFile), final));
  if (!dest || dest === decoded) return url;
  return (
    (raw.includes("%") || /[\s()#?]/u.test(dest)
      ? encodeURI(dest)
          .replaceAll("#", "%23")
          .replaceAll("?", "%3F")
          .replaceAll("(", "%28")
          .replaceAll(")", "%29")
      : dest) + suffix
  );
}
export function rewriteDocumentLinks(text, fromFile, toFile, renames, root, { base } = {}) {
  // Relative Markdown destinations require a link/image or definition opener.
  // Autolinks only accept absolute URIs, which this operation leaves intact.
  if (!text.includes("[")) return text;
  if (path.dirname(fromFile) === path.dirname(toFile)) {
    // A same-directory rename changes only links naming a moved document.
    // Decode the same Markdown escapes/entities and URI bytes as destinations
    // before ruling out a file; mixed or lowercase %-encoding remains eligible.
    // The original AST still decides which matching text is an actual link.
    const names = [...renames.keys()].flatMap((file) => {
      const name = path.basename(file);
      return [name, name.replace(/\.md$/u, ".html")];
    });
    const containsTarget = (value) => names.some((name) => value.includes(name));
    if (!containsTarget(text)) {
      let decoded = /[\\&]/u.test(text) ? decodeString(text) : text;
      if (decoded.includes("%"))
        decoded = decoded.replace(/(?:%[\da-f]{2})+/giu, (value) => {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        });
      if (!containsTarget(decoded)) return text;
    }
  }
  const changes = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      if (["link", "image", "definition"].includes(node.type) && node.url) {
        const url = rewriteDestination(node.url, fromFile, toFile, renames, root, base);
        if (url !== node.url) {
          const from = node.position.start.offset,
            to = node.position.end.offset,
            part = text.slice(from, to);
          // Destinations occupy the final (...) or definition tail, never the visible label.
          const start = node.type === "definition" ? part.indexOf("]:") + 2 : part.lastIndexOf("](") + 2;
          const at = part.indexOf(node.url, Math.max(0, start));
          if (at >= 0) changes.push({ from: from + at, to: from + at + node.url.length, text: url });
        }
      }
      if (node.type === "code" && ACTIVE_DSL_FENCES.has(node.lang) && node.lang !== "inline-app") {
        const offset = node.position.start.offset,
          part = text.slice(offset, node.position.end.offset);
        const bodyAt = part.indexOf("\n") + 1,
          bodyEnd = part.lastIndexOf("\n");
        const body = part.slice(bodyAt, bodyEnd),
          output = rewriteDocumentLinks(body, fromFile, toFile, renames, root, { base });
        if (output !== body) changes.push({ from: offset + bodyAt, to: offset + bodyEnd, text: output });
      }
      if (node.children) walk(node.children);
    }
  };
  walk(parser.parse(text).children);
  for (const change of changes.sort((a, b) => b.from - a.from))
    text = text.slice(0, change.from) + change.text + text.slice(change.to);
  return text;
}
function rewriteYaml(text, file, renames, root) {
  const doc = parseDocument(text, { uniqueKeys: true });
  if (doc.errors.length) throw doc.errors[0];
  let changed = false;
  const collection = path.dirname(file).includes(path.sep + "coverage")
    ? path.dirname(path.dirname(file))
    : path.dirname(file);
  const convert = (value) => {
    if (typeof value !== "string") return value;
    for (const [from, to] of renames) {
      const old = relative(root, from),
        next = relative(root, to);
      if (value === old) return next;
      if (value === old.replace(/^docs\//u, "")) return next.replace(/^docs\//u, "");
      if (
        (path.dirname(from) === collection ||
          (file === path.join(root, "project.yaml") && path.dirname(from) === path.join(root, "docs"))) &&
        value === path.basename(from)
      )
        return path.basename(to);
    }
    return value;
  };
  const fields = new Set(["entry", "entries", "match", "document", "documents", "source"]);
  function walk(node, field = "") {
    if (isMap(node))
      for (const pair of node.items) {
        if (field === "documents" && isScalar(pair.key)) {
          const next = convert(pair.key.value);
          if (next !== pair.key.value) {
            pair.key.value = next;
            changed = true;
          }
        }
        walk(pair.value, String(pair.key.value));
      }
    else if (isSeq(node)) {
      if (field === "match")
        for (const [from, to] of renames)
          if (
            path.dirname(from) === collection &&
            node.items.some(
              (item) =>
                isScalar(item) &&
                typeof item.value === "string" &&
                path.matchesGlob(path.basename(from), item.value),
            ) &&
            !node.items.some(
              (item) =>
                isScalar(item) &&
                typeof item.value === "string" &&
                path.matchesGlob(path.basename(to), item.value),
            )
          ) {
            node.add(doc.createNode(path.basename(to)));
            changed = true;
          }
      for (const item of node.items) walk(item, field);
    } else if (isScalar(node) && fields.has(field)) {
      const next = convert(node.value);
      if (next !== node.value) {
        node.value = next;
        changed = true;
      }
    }
  }
  walk(doc.contents);
  // A publication can run from a different checkout and skip intermediate
  // renames. Keep the confirmed destinations with the collection, flattening
  // a chain on each move and relinquishing names that become live again.
  if (path.basename(file) === "collection.yaml") {
    for (const [from, to] of renames) {
      if (path.dirname(from) !== collection) continue;
      const source = path.basename(from);
      const target = path.basename(to);
      const moves = doc.get("pageMoves");
      if (isMap(moves)) {
        moves.delete(target);
        for (const pair of moves.items)
          if (isScalar(pair.value) && pair.value.value === source) pair.value.value = target;
      }
      doc.setIn(["pageMoves", source], target);
      changed = true;
    }
  }
  return changed ? String(doc) : text;
}
async function recover(root, journal) {
  const record = await jsonFile(journal);
  if (!record || record.state === "committed") return;
  for (const entry of record.entries) {
    if (!inside(root, entry.file)) throw Error("authoring transaction outside repository");
    const current = await optionalText(entry.file);
    if (current !== entry.before && current !== entry.after)
      throw Error("维护遇到并发修改，保留文件，请处理后重试: " + relative(root, entry.file));
  }
  for (const entry of record.entries) {
    const current = await optionalText(entry.file);
    if (current === entry.after) continue;
    if (current !== entry.before) throw Error("维护期间文件再次改变: " + relative(root, entry.file));
    if (entry.after === null) await fs.rm(entry.file, { force: true });
    else await atomicWrite(entry.file, entry.after);
  }
  await fs.rm(journal, { force: true });
}
const authorStamp = async (file) => {
  const info = await fs.stat(file, { bigint: true });
  return [info.size, info.mtimeNs, info.ctimeNs, info.ino].join(":");
};

/** A changed path set can represent a rename with backlinks in any collection.
 * Only a complete, stable inventory permits scoped mirror maintenance. */
async function observeAuthoring(root, files, journal, selected) {
  if ((await optionalText(journal)) !== null) return null;
  const [cached, before] = await Promise.all([
    derivedJson(path.join(authoringDirectory(root), "authoring-mirrors-v2.json"), {}, object),
    derivedJson(
      path.join(authoringDirectory(root), "authoring-state.json"),
      { documents: {} },
      (value) => object(value) && object(value.documents),
    ),
  ]);
  if (Object.keys(before.documents).length !== files.length) return null;
  let unchanged = true;
  for (const file of files) {
    const known = cached[file];
    if (
      !known ||
      typeof known.body !== "string" ||
      typeof known.hash !== "string" ||
      before.documents[file] !== known.body
    )
      return null;
    if ((!selected || selected.has(file)) && unchanged && known.stamp !== (await authorStamp(file)))
      unchanged = false;
  }
  if (!unchanged) return { unchanged, selected };
  // Index declarations can change independently of Markdown. Observe them as
  // usual; a changed materialization returns to the existing write transaction.
  const symbolText = await optionalText(path.join(root, "symbols.lock.json"));
  if (symbolText === null) return { unchanged, selected };
  const value = await (
    await import("../index/index-declarations.mjs")
  ).materializeIndexDeclarations(root, JSON.parse(symbolText));
  return { unchanged: JSON.stringify(value, null, 2) + "\n" === symbolText, selected };
}

async function maintainAuthoringChanged({
  root,
  renames: explicit,
  dryRun,
  files,
  selected,
  journal,
  authoringLock,
}) {
  const source = path.join(root, "docs");
  return withSourceLocks(
    root,
    [...(selected ?? files), ...explicit.map((pair) => path.resolve(root, pair[0]))].filter(
      (file) => file !== authoringLock,
    ),
    async () => {
      if (!dryRun) await recover(root, journal);
      const entries = new Map(),
        texts = new Map(),
        unchanged = new Map(),
        observed = new Map();
      const cacheFile = path.join(authoringDirectory(root), "authoring-mirrors-v2.json"),
        cached = await derivedJson(cacheFile, {}, object);
      const stamp = authorStamp;
      const put = async (file, after) => {
        const entry = entries.get(file) ?? { file, before: await optionalText(file) };
        entries.set(file, { ...entry, after });
      };
      const read = async (file) => (entries.has(file) ? entries.get(file).after : optionalText(file));
      for (const file of files) {
        if (selected && !selected.has(file)) {
          // Keep the old stamp. The owning collection still has to observe its edit.
          unchanged.set(file, cached[file]);
          continue;
        }
        const witness = await stamp(file);
        if (
          !explicit.length &&
          cached[file]?.stamp === witness &&
          typeof cached[file]?.body === "string" &&
          typeof cached[file]?.hash === "string"
        )
          unchanged.set(file, cached[file]);
        else {
          texts.set(file, await fs.readFile(file, "utf8"));
          observed.set(file, witness === (await stamp(file)) ? witness : null);
        }
      }
      const moves = new Map(),
        diagnostics = [];
      for (const [oldName, newName] of explicit) {
        const from = path.resolve(root, oldName),
          to = path.resolve(root, newName);
        if (!inside(source, from) || !inside(source, to) || !from.endsWith(".md") || !to.endsWith(".md"))
          throw Error("改名必须指定 docs 内的 Markdown 路径");
        if (from === to) continue;
        if (path.dirname(from) !== path.dirname(to))
          throw Error("跨集合移动需先明确调整源码归属；改名入口只改变当前集合内的文件名");
        const configText = await read(path.join(path.dirname(from), "collection.yaml"));
        const config = configText ? parseDocument(configText).toJS() : {};
        if (config.pipeline !== "review") documentIdentity(to);
        const old = texts.get(from),
          next = texts.get(to);
        if (old !== undefined && next !== undefined) throw Error("目标文件已存在: " + newName);
        if (old === undefined && next === undefined) throw Error("旧、新文件均不存在");
        if (old !== undefined) {
          texts.set(to, old);
          texts.delete(from);
          await put(from, null);
          await put(to, old);
        }
        moves.set(from, to);
      }
      const before = await derivedJson(
        path.join(authoringDirectory(root), "authoring-state.json"),
        { documents: {} },
        (value) =>
          object(value) &&
          object(value.documents) &&
          Object.values(value.documents).every((item) => typeof item === "string"),
      );
      const knownDocuments = Object.keys(before.documents);
      const known = new Set(
        knownDocuments.length
          ? knownDocuments
          : (await headDocuments(root)).map((file) => path.join(root, file)),
      );
      const added = [...texts.keys()].filter((file) => !known.has(file) && !moves.has(file));
      const missing = new Map();
      for (const from of known) {
        if (texts.has(from) || unchanged.has(from) || moves.has(from)) continue;
        let signature = before.documents?.[from];
        if (!signature) {
          try {
            signature = bodyIdentity(
              (
                await exec("git", ["show", "HEAD:" + relative(root, from)], {
                  cwd: root,
                  maxBuffer: 64 * 2 ** 20,
                })
              ).stdout,
            );
          } catch {
            continue;
          }
        }
        missing.set(from, signature);
      }
      for (const [from, signature] of missing) {
        const candidates = added.filter(
          (file) =>
            path.dirname(file) === path.dirname(from) &&
            bodyIdentity(texts.get(file)) === signature &&
            !Array.from(moves.values()).includes(file),
        );
        const origins = [...missing].filter(
          ([file, body]) => path.dirname(file) === path.dirname(from) && body === signature,
        );
        if (candidates.length === 1 && origins.length === 1) moves.set(from, candidates[0]);
        else if (candidates.length > 0)
          diagnostics.push(
            relative(root, from) + ": 改名候选不唯一，请用 make author ACTION=rename FROM=... TO=...",
          );
      }
      for (const [from, to] of moves) {
        const lock = (file) =>
          path.join(root, "config/source-locks", relative(source, file).replace(/\.md$/u, ".yaml"));
        const old = await read(lock(from));
        if (old !== null) {
          if ((await read(lock(to))) !== null)
            throw Error("新路径已有来源锁，保留两份并停止迁移: " + relative(root, to));
          await put(lock(to), old);
          await put(lock(from), null);
        }
      }
      if (moves.size) {
        const projectYaml = await read(path.join(root, "project.yaml")),
          project = projectYaml ? parseDocument(projectYaml).toJS() : {};
        const base = project.site?.base ?? (project.s3?.bucket ? "/" + project.s3.bucket : undefined);
        for (const file of await markdownFiles(source))
          if (!texts.has(file) && !moves.has(file)) texts.set(file, await fs.readFile(file, "utf8"));
        const extra = [path.join(root, "README.md"), ...(await markdownFiles(path.join(root, "docs")))];
        for (const file of extra) {
          const text = await read(file);
          if (text !== null) texts.set(file, text);
        }
        for (const [file, text] of texts) {
          const old = [...moves].find(([, to]) => to === file)?.[0] ?? file;
          const output = rewriteDocumentLinks(text, old, file, moves, root, { base });
          if (output !== text) {
            texts.set(file, output);
            await put(file, output);
          }
        }
        const projectFile = path.join(root, "project.yaml"),
          projectText = await read(projectFile);
        if (projectText !== null) {
          const next = rewriteYaml(projectText, projectFile, moves, root);
          if (next !== projectText) await put(projectFile, next);
        }
        const walkYaml = async (directory) => {
          for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) await walkYaml(file);
            else if (entry.name.endsWith(".yaml")) {
              const old = await read(file),
                next = rewriteYaml(old, file, moves, root);
              if (old !== next) await put(file, next);
            }
          }
        };
        for (const directory of await fs.readdir(source, { withFileTypes: true }))
          if (directory.isDirectory()) {
            const dir = path.join(source, directory.name);
            await walkYaml(dir);
          }
        const lockFile = path.join(root, "symbols.lock.json"),
          lockText = await read(lockFile);
        if (lockText !== null) {
          const lock = JSON.parse(lockText);
          let changed = false;
          for (const [from, to] of moves) {
            const collection = relative(source, path.dirname(from)),
              documents = lock.collections?.[collection]?.documents,
              fromName = path.basename(from),
              toName = path.basename(to),
              prior = documents?.[fromName];
            if (!prior) continue;
            const target = documents[toName];
            // Maintenance can already have materialized the same binding after a manual rename.
            if (target && !isDeepStrictEqual(target, prior))
              throw Error("目标已有不同的符号绑定，保留两份并停止迁移: " + relative(root, to));
            documents[toName] ??= prior;
            delete documents[fromName];
            changed = true;
          }
          if (changed) await put(lockFile, JSON.stringify(lock, null, 2) + "\n");
        }
      }
      const symbolFile = path.join(root, "symbols.lock.json"),
        symbolText = await read(symbolFile);
      if (symbolText !== null && !moves.size) {
        const value = await (
          await import("../index/index-declarations.mjs")
        ).materializeIndexDeclarations(root, JSON.parse(symbolText));
        const materialized = JSON.stringify(value, null, 2) + "\n";
        if (materialized !== symbolText) await put(symbolFile, materialized);
      }
      const nextCache = Object.fromEntries(unchanged);
      const identities = Object.fromEntries([...unchanged].map(([file, value]) => [file, value.body]));
      for (const [file, text] of texts) {
        if (!inside(source, file) || moves.has(file)) continue;
        const configFile = path.join(path.dirname(file), "collection.yaml"),
          configText = await read(configFile);
        const config = configText ? parseDocument(configText).toJS() : {};
        // Preserve observations for all documents, including review reports and names awaiting correction.
        let ordinary = config.pipeline !== "review";
        if (ordinary) {
          try {
            documentIdentity(file);
          } catch {
            ordinary = false;
          }
        }
        const signature = hash(text);
        let after = text;
        if (ordinary && cached[file]?.hash !== signature) {
          try {
            after = formatSectionMirrors(text, { filename: file }).output;
          } catch (error) {
            // An unfinished, unselected document must not become a new build gate.
            diagnostics.push(relative(root, file) + ": 标题镜像待正文语法修复后维护：" + error.message);
          }
        }
        if (after !== text) await put(file, after);
        identities[file] =
          cached[file]?.hash === signature && cached[file]?.body ? cached[file].body : bodyIdentity(after);
        nextCache[file] = { hash: hash(after), body: identities[file], stamp: observed.get(file) ?? null };
      }
      const changed = [...entries.values()].filter((entry) => entry.before !== entry.after);
      if (!dryRun && changed.length) {
        for (const entry of changed)
          if ((await optionalText(entry.file)) !== entry.before)
            throw Error("维护遇到并发修改: " + relative(root, entry.file));
        await atomicWrite(journal, JSON.stringify({ state: "prepared", entries: changed }));
        await recover(root, journal);
      }
      if (!dryRun) {
        for (const [file, value] of Object.entries(nextCache))
          if (entries.has(file) && entries.get(file).before !== entries.get(file).after)
            value.stamp = await stamp(file);
        await atomicWrite(cacheFile, JSON.stringify(nextCache));
        await atomicWrite(
          path.join(authoringDirectory(root), "authoring-state.json"),
          JSON.stringify({ documents: identities }),
        );
      }
      return {
        renames: [...moves].map(([from, to]) => [relative(root, from), relative(root, to)]),
        changed: changed.map((entry) => ({
          file: entry.file,
          hash: entry.after === null ? null : hash(entry.after),
        })),
        diagnostics,
      };
    },
  );
}

/** Resource preparation materializes authored recipes and missing exact bindings
 * without rewriting prose or replacing existing bindings. Share authoring locks. */
export async function maintainIndexDeclarations({ root = process.cwd() } = {}) {
  root = path.resolve(root);
  const journal = path.join(maintenanceDirectory(root), "transactions", "authoring.json");
  return withSourceLocks(root, [path.join(root, "docs/.authoring.md")], async () => {
    await recover(root, journal);
    const file = path.join(root, "symbols.lock.json");
    const before = await fs.readFile(file, "utf8"),
      lock = JSON.parse(before);
    const value = await (
      await import("../index/index-declarations.mjs")
    ).materializeIndexDeclarations(root, structuredClone(lock));
    const after = JSON.stringify(value, null, 2) + "\n";
    if (after !== before) await atomicWrite(file, after);
    return { changed: after !== before };
  });
}

export async function maintainAuthoring({
  root = process.cwd(),
  renames = [],
  dryRun = false,
  collections,
  documents,
} = {}) {
  root = path.resolve(root);
  const source = path.join(root, "docs"),
    journal = path.join(maintenanceDirectory(root), "transactions", "authoring.json"),
    authoringLock = path.join(source, ".authoring.md");
  const files = await markdownFiles(source);
  return withSourceLocks(root, [authoringLock], async () => {
    let selected;
    if (!dryRun && !renames.length) {
      const scope = documents?.length
        ? new Set(files.filter((file) => documents.includes(relative(source, file))))
        : collections?.length
          ? new Set(files.filter((file) => collections.includes(relative(source, path.dirname(file)))))
          : undefined;
      const observed = await observeAuthoring(root, files, journal, scope);
      if (observed?.unchanged) return { renames: [], changed: [], diagnostics: [] };
      selected = observed?.selected;
    }
    return maintainAuthoringChanged({ root, renames, dryRun, files, selected, journal, authoringLock });
  });
}
