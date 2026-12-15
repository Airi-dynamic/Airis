import { utf8Positions, parserPackageDigest } from "../../document/input/parser-inputs.mjs";
/** Frozen Vue 2 SFC roles. No component is mounted and no browser code runs. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import compiler from "vue-template-compiler";
import { parse as parseScript } from "@babel/parser";
import postcss from "postcss";
import less from "less";
import { digest, keyOf } from "../../storage/content-identity.mjs";

const modules = fileURLToPath(new URL("../../../node_modules/", import.meta.url));
const guideFile = fileURLToPath(new URL("../guides/vue.json", import.meta.url));
const dynamicInstanceRoots = new Set([
  "$route",
  "$router",
  "$store",
  "$refs",
  "$emit",
  "$nextTick",
  "$message",
  "$confirm",
  "$notify",
  "$loading",
  "$clusters",
  "$slots",
  "$attrs",
  "$listeners",
]);

export async function vueParserDigests() {
  return {
    vueCompiler: await parserPackageDigest(path.join(modules, "vue-template-compiler")),
    babel: await parserPackageDigest(path.join(modules, "@babel/parser")),
    postcss: await parserPackageDigest(path.join(modules, "postcss")),
    less: await parserPackageDigest(path.join(modules, "less")),
  };
}

function propertyName(node) {
  if (!node || node.computed) return null;
  if (node.key?.type === "Identifier") return node.key.name;
  if (node.key?.type === "StringLiteral") return node.key.value;
  return null;
}

function toKebab(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])(?=[A-Z])/g, "$1-")
    .toLowerCase();
}

function simpleRoot(expression) {
  const match = /^\s*!?\s*([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\s*$/.exec(expression);
  return match?.[1] ?? null;
}

function sourceAttributeValue(content, item) {
  const raw = content.slice(item.start, item.end);
  const equals = raw.indexOf("=");
  if (equals < 0) return null;
  let offset = equals + 1;
  while (/\s/.test(raw[offset] ?? "")) offset++;
  const quote = raw[offset] === '"' || raw[offset] === "'" ? raw[offset++] : null;
  const end = quote ? raw.indexOf(quote, offset) : raw.length;
  if (end < offset) return null;
  return { start: item.start + offset, end: item.start + end, raw: raw.slice(offset, end) };
}

export async function indexVue(workspace, names, configuration, _snapshot) {
  const parser = configuration.parser;
  if (
    parser?.vueVersion !== "2.6.10" ||
    parser?.compilerVersion !== "2.6.10" ||
    parser?.babelVersion !== "7.29.7" ||
    JSON.parse(await readFile(path.join(modules, "vue/package.json"))).version !== "2.6.10" ||
    JSON.parse(await readFile(path.join(modules, "vue-template-compiler/package.json"))).version !==
      "2.6.10" ||
    JSON.parse(await readFile(path.join(modules, "@babel/parser/package.json"))).version !== "7.29.7" ||
    JSON.stringify(await vueParserDigests()) !== JSON.stringify(parser.digests)
  )
    throw Error("Vue/Babel/embedded-style parsers differ from frozen configuration");
  const guideBytes = await readFile(guideFile);
  if (digest(guideBytes) !== parser.guidesSha256)
    throw Error("Vue guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "vue" ||
    corpus.syntaxVersion !== "Vue 2.6.10 historical SFC subset" ||
    Object.keys(corpus.guides).sort().join() !==
      "binding,component,external,for,if,model,on,script,style,template"
  )
    throw Error("unsupported Vue guide corpus");
  const guides = Object.fromEntries(
    Object.entries(corpus.guides).map(([key, card]) => {
      if (!card.titleZh || card.bodyZh.length < 80 || !card.sources?.length)
        throw Error(`incomplete Vue card: ${key}`);
      return [key, { id: keyOf(corpus.syntaxVersion, key, card), language: "vue", ...card }];
    }),
  );
  const aliasConfig = JSON.parse(await readFile(path.join(workspace, "opstool/web/jsconfig.json")));
  if (JSON.stringify(aliasConfig.compilerOptions?.paths?.["@/*"]) !== JSON.stringify(["src/*"]))
    throw Error("Vue @ alias differs from frozen jsconfig mapping");

  const files = {},
    compiled = [],
    symbols = [],
    occurrences = [],
    dynamic = [],
    unresolved = [];
  const parsed = new Map();
  for (const name of names) {
    const raw = await readFile(path.join(workspace, name)),
      source = raw.toString("utf8");
    if (!Buffer.from(source).equals(raw)) throw Error(`Vue SFC is not UTF-8: ${name}`);
    const sfc = compiler.parseComponent(source, { pad: false, deindent: false });
    if (!sfc.template || !sfc.script || sfc.customBlocks?.length || sfc.template.src || sfc.script.src)
      throw Error(`Vue SFC block structure needs review: ${name}`);
    // Vue 2's compiler trims the template before assigning AST ranges.
    const templateText = sfc.template.content.trim();
    const templateOffset =
      sfc.template.start + sfc.template.content.length - sfc.template.content.trimStart().length;
    const rendered = compiler.compile(templateText, { outputSourceRange: true });
    if (rendered.errors.length || !rendered.ast)
      throw Error(`Vue template compiler diagnostic: ${name}:${JSON.stringify(rendered.errors.slice(0, 2))}`);
    let script;
    try {
      script = parseScript(sfc.script.content, {
        sourceType: "module",
        plugins: ["objectRestSpread", "dynamicImport"],
      });
    } catch (error) {
      throw Error(`Vue script syntax diagnostic: ${name}:${error.message}`, { cause: error });
    }
    for (const style of sfc.styles) {
      if (style.src || ![undefined, "css", "less"].includes(style.lang))
        throw Error(`Vue style block needs reviewed semantics: ${name}`);
      try {
        if (style.lang === "less")
          await less.parse(style.content, { filename: name, javascriptEnabled: false });
        else postcss.parse(style.content, { from: name });
      } catch (error) {
        throw Error(`Vue embedded style diagnostic: ${name}:${error.message}`, { cause: error });
      }
    }
    const exportNode = script.program.body.find((node) => node.type === "ExportDefaultDeclaration");
    if (!exportNode || exportNode.declaration.type !== "ObjectExpression")
      throw Error(`Vue default component declaration needs review: ${name}`);
    const byteAt = utf8Positions(source);
    const begin = sfc.script.start + exportNode.start;
    if (source.slice(begin, begin + 6) !== "export")
      throw Error(`Vue export source position mismatch: ${name}`);
    const id = keyOf("vue-component/1", name);
    symbols.push({
      id,
      name: path.posix.basename(name, ".vue"),
      kind: "vue-component",
      language: "vue",
      status: "static",
      definitions: [{ file: name, start: byteAt[begin], end: byteAt[begin + 6] }],
    });
    parsed.set(name, {
      source,
      sfc,
      ast: rendered.ast,
      script,
      exportNode,
      id,
      byteAt,
      templateText,
      templateOffset,
    });
    files[name] = { text: source, hash: digest(raw), language: "vue" };
    compiled.push(name);
  }

  for (const [name, item] of parsed) {
    const { source, sfc, ast, script, exportNode, byteAt, templateText, templateOffset } = item;
    const at = (start, end, target, role = "guide") => {
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 0 ||
        start >= end ||
        end > source.length
      )
        throw Error(`Vue source span invalid: ${name}`);
      occurrences.push({
        file: name,
        start: byteAt[start],
        end: byteAt[end],
        [role === "guide" ? "guide" : "symbol"]: target,
        role,
      });
    };
    const issue = (start, reason) => dynamic.push({ file: name, start: byteAt[start], reason });
    const blockTag = (block, type, guide) => {
      const start = source.lastIndexOf(`<${type}`, block.start);
      if (start < 0 || !new RegExp(`^<${type}(?:\\s[^>]*)?>$`).test(source.slice(start, block.start)))
        throw Error(`Vue ${type} opening tag cannot be source-mapped: ${name}`);
      at(start, start + type.length + 1, guides[guide].id);
    };
    blockTag(sfc.template, "template", "template");
    blockTag(sfc.script, "script", "script");
    const imports = new Map();
    for (const node of script.program.body)
      if (node.type === "ImportDeclaration") {
        const spec = node.source.value;
        let target = null;
        if (spec.startsWith("@/")) target = path.posix.join("opstool/web/src", spec.slice(2));
        else if (spec.startsWith("./") || spec.startsWith("../"))
          target = path.posix.normalize(path.posix.join(path.posix.dirname(name), spec));
        if (target) {
          const candidate = target.endsWith(".vue") ? target : target + ".vue";
          if (parsed.has(candidate)) target = candidate;
          else target = null;
        }
        for (const imported of node.specifiers) imports.set(imported.local.name, target);
        if (!target)
          issue(
            sfc.script.start + node.start,
            `Vue import ${spec} is a JS module or external package; its binding requires a separate frozen backend`,
          );
      }
    const fields = new Map(),
      components = new Map();
    const define = (key, node, kind) => {
      if (!key || fields.has(key)) throw Error(`duplicate or computed Vue instance field: ${name}:${key}`);
      const begin = sfc.script.start + node.start,
        end = sfc.script.start + node.end;
      const id = keyOf("vue-field/1", name, key);
      symbols.push({
        id,
        name: key,
        kind: `vue-${kind}`,
        language: "vue",
        status: "static",
        definitions: [{ file: name, start: byteAt[begin], end: byteAt[end] }],
      });
      at(begin, end, id, "definition");
      fields.set(key, id);
    };
    for (const property of exportNode.declaration.properties) {
      const group = propertyName(property);
      if (!group) throw Error(`computed Vue component option needs review: ${name}`);
      if (["props", "computed", "methods", "filters"].includes(group)) {
        if (property.value?.type === "ObjectExpression") {
          for (const child of property.value.properties) {
            const key = propertyName(child);
            if (!key) throw Error(`computed Vue ${group} member needs review: ${name}`);
            define(key, child.key, group);
          }
        } else if (group === "props" && property.value?.type === "ArrayExpression") {
          for (const child of property.value.elements) {
            if (child?.type !== "StringLiteral") throw Error(`Vue prop declaration needs review: ${name}`);
            define(child.value, child, "props");
          }
        } else throw Error(`Vue ${group} structure needs review: ${name}`);
      } else if (group === "data") {
        const body = property.body?.body ?? property.value?.body?.body;
        const returns = body?.filter((part) => part.type === "ReturnStatement") ?? [];
        if (returns.length !== 1 || returns[0].argument?.type !== "ObjectExpression")
          throw Error(`Vue data() return structure needs review: ${name}`);
        for (const child of returns[0].argument.properties) {
          const key = propertyName(child);
          if (!key) throw Error(`computed Vue data field needs review: ${name}`);
          define(key, child.key, "data");
        }
      } else if (group === "components") {
        if (property.value?.type !== "ObjectExpression")
          throw Error(`Vue components map needs review: ${name}`);
        for (const child of property.value.properties) {
          const key = propertyName(child),
            imported = child.value?.name;
          if (!key || !imported) throw Error(`Vue component registry entry needs review: ${name}`);
          const target = imports.get(imported);
          if (target && parsed.has(target)) components.set(toKebab(key), parsed.get(target).id);
          else
            issue(
              sfc.script.start + child.start,
              `Vue component ${key} comes from a dynamic or non-SFC module, not a verified local Vue source`,
            );
        }
      } else if (!["name", "created", "mounted", "watch"].includes(group))
        throw Error(`unaudited Vue component option: ${name}:${group}`);
    }

    const bindExpression = (expression, begin, scope, context) => {
      if (/^\s*(?:true|false|null|undefined|\d+(?:\.\d+)?)\s*$/.test(expression)) return;
      const root = simpleRoot(expression);
      if (!root) {
        issue(begin, `Vue ${context} uses an expression beyond the verified simple-binding subset`);
        return;
      }
      const offset = expression.indexOf(root),
        start = begin + offset;
      if (scope.has(root)) return;
      if (fields.has(root)) at(start, start + root.length, fields.get(root), "reference");
      else if (dynamicInstanceRoots.has(root) || root.startsWith("$"))
        issue(start, `Vue ${context} reads framework, plugin or instance-injected ${root}`);
      else
        unresolved.push({
          file: name,
          start: byteAt[start],
          reason: `Vue ${context} has no verified local instance field: ${root}`,
        });
    };
    const visitTemplate = (node, inherited = new Set()) => {
      if (!node) return;
      if (node.type === 2) {
        for (const match of node.text.matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) {
          const begin = templateOffset + node.start + match.index + 2 + match[0].slice(2).indexOf(match[1]);
          bindExpression(match[1], begin, inherited, "interpolation");
        }
        return;
      }
      if (node.type !== 1) return;
      const tagAt = templateOffset + node.start;
      if (source.slice(tagAt, tagAt + node.tag.length + 1) !== `<${node.tag}`)
        throw Error(`Vue template tag source position mismatch: ${name}:${node.tag}`);
      const localComponent = components.get(toKebab(node.tag));
      if (localComponent) at(tagAt + 1, tagAt + node.tag.length + 1, localComponent, "reference");
      else if (node.tag.startsWith("el-") || node.tag.startsWith("router-")) {
        at(tagAt + 1, tagAt + node.tag.length + 1, guides.external.id);
        issue(tagAt, `Vue ${node.tag} implementation belongs to a versioned external component library`);
      } else at(tagAt + 1, tagAt + node.tag.length + 1, guides.template.id);
      const scope = new Set(inherited);
      for (const attr of Object.values(node.rawAttrsMap ?? {})) {
        const attrAt = templateOffset + attr.start;
        let guide = null;
        if (
          attr.name === "v-if" ||
          attr.name === "v-else-if" ||
          attr.name === "v-else" ||
          attr.name === "v-show"
        )
          guide = "if";
        else if (attr.name === "v-for") guide = "for";
        else if (attr.name === "v-model" || attr.name.startsWith("v-model.")) guide = "model";
        else if (attr.name.startsWith("@") || attr.name.startsWith("v-on:")) guide = "on";
        else if (attr.name.startsWith(":") || attr.name.startsWith("v-bind:")) guide = "binding";
        else if (attr.name === "v-loading" || attr.name.startsWith("v-loading.")) guide = "external";
        else if (attr.name === "v-html") guide = "binding";
        else if (attr.name.startsWith("v-")) throw Error(`unaudited Vue directive: ${name}:${attr.name}`);
        if (!guide) continue;
        at(attrAt, attrAt + attr.name.length, guides[guide].id);
        if (attr.name === "v-else") continue;
        const value = sourceAttributeValue(templateText, attr);
        if (!value || value.raw !== attr.value) {
          issue(attrAt, `Vue ${attr.name} attribute value cannot be source-mapped exactly`);
          continue;
        }
        if (attr.name === "v-for") {
          const match = /^\s*(?:\(([^)]+)\)|([A-Za-z_$][\w$]*))\s+(?:in|of)\s+(.+)$/.exec(value.raw);
          if (!match) {
            issue(attrAt, "Vue v-for aliases need a scope adapter");
            continue;
          }
          const rhs = match[3],
            rhsAt = templateOffset + value.start + value.raw.lastIndexOf(rhs);
          bindExpression(rhs, rhsAt, inherited, "v-for source");
          for (const alias of (match[1] ?? match[2]).split(",")) {
            const item = alias.trim();
            if (!/^[A-Za-z_$][\w$]*$/.test(item))
              throw Error(`Vue v-for alias needs review: ${name}:${item}`);
            scope.add(item);
          }
        } else if (guide === "external")
          issue(attrAt, `Vue ${attr.name} is provided by an external directive`);
        else bindExpression(value.raw, templateOffset + value.start, scope, attr.name);
      }
      for (const child of node.children ?? []) visitTemplate(child, scope);
      for (const branch of (node.ifConditions ?? []).slice(1)) visitTemplate(branch.block, inherited);
    };
    visitTemplate(ast);
    for (const style of sfc.styles) {
      blockTag(style, "style", "style");
      issue(
        style.start,
        `Vue embedded ${style.lang ?? "css"}${style.scoped ? " scoped" : ""} style matches runtime DOM after preprocessing and component scoping`,
      );
    }
  }
  if (
    JSON.stringify(await vueParserDigests()) !== JSON.stringify(parser.digests) ||
    digest(await readFile(guideFile)) !== parser.guidesSha256
  )
    throw Error("Vue compiler, parser or guides changed during indexing");
  return {
    version: 1,
    backend: "vue2-sfc/1",
    files,
    compiled,
    symbols,
    guides: Object.values(guides),
    occurrences,
    dynamic,
    unresolved,
    diagnostics: [],
    capabilities: {
      vue: {
        definition: "component-and-local-fields",
        references: "simple-template-bindings-and-local-components",
        explain: "audited-subset",
      },
    },
  };
}
