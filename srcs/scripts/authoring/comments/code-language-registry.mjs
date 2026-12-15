import { bundledLanguages, bundledLanguagesAlias, bundledLanguagesInfo } from "shiki/langs";
import { isPlainLang, isSpecialLang } from "shiki/core";

/**
 * The one language contract used by authoring, Shiki workers, audits and source viewers.
 * Custom grammars are deliberately small TextMate grammars: the browser never receives them,
 * only the already-tokenized artifact. Sources and licenses are recorded in languages/README.md.
 */
const aliases = new Map([
  ["prometheus", "promql"],
  ["prometheus-exposition-format", "prometheus-exposition"],
  ["openmetrics-text", "openmetrics"],
  ["bind-zone", "dns-zone"],
  ["zone", "dns-zone"],
  ["clickhouse-sql", "clickhouse"],
  ["chsql", "clickhouse"],
  ["pyi", "python"],
  ["config", "text"],
]);
const bundledAliases = new Map(
  bundledLanguagesInfo.flatMap((language) => (language.aliases ?? []).map((alias) => [alias, language.id])),
);
// Shiki names shell/proto differently from the docs' stable public contract.
const docsNames = new Map([
  ["shellscript", "bash"],
  ["proto", "protobuf"],
]);

const grammar = (name, scopeName, patterns, repository = {}) => ({
  name,
  scopeName,
  patterns,
  repository,
});

const quoted = {
  name: "string.quoted.double",
  begin: '"',
  end: '"',
  patterns: [{ match: "\\\\.", name: "constant.character.escape" }],
};
const numbers = {
  match: "(?<![\\w.])-?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?",
  name: "constant.numeric",
};
const CUSTOM = Object.freeze({
  promql: grammar(
    "promql",
    "source.promql",
    [
      { include: "#comment" },
      { include: "#string" },
      { include: "#number" },
      {
        match: "\\b(?:and|or|unless|by|without|on|ignoring|group_left|group_right|offset|bool)\\b",
        name: "keyword.control.promql",
      },
      {
        match: "\\b(?:sum|avg|min|max|count|stddev|stdvar|topk|bottomk|count_values|quantile)\\b",
        name: "support.function.aggregate.promql",
      },
      { match: "[a-zA-Z_:][a-zA-Z0-9_:]*(?=\\s*\\()", name: "support.function.promql" },
      { match: "[a-zA-Z_:][a-zA-Z0-9_:]*", name: "variable.other.metric.promql" },
      { match: "=~|!~|==|!=|<=|>=|[+*/%^<>=-]", name: "keyword.operator.promql" },
    ],
    {
      comment: { patterns: [{ name: "comment.line.number-sign.promql", begin: "#", end: "$" }] },
      string: { patterns: [quoted] },
      number: { patterns: [numbers] },
    },
  ),
  clickhouse: grammar("clickhouse", "source.sql.clickhouse", [
    { name: "comment.block.sql", begin: "/\\*", end: "\\*/", patterns: [{ include: "$self" }] },
    { name: "comment.line.double-dash.sql", begin: "--", end: "$" },
    { name: "comment.line.number-sign.sql", begin: "(?:#|#!)", end: "$" },
    { name: "comment.line.double-slash.sql", begin: "//", end: "$" },
    {
      name: "string.quoted.single.sql",
      begin: "'",
      end: "'",
      patterns: [{ match: "\\\\.|''", name: "constant.character.escape.sql" }],
    },
    {
      name: "string.quoted.double.sql",
      begin: '"',
      end: '"',
      patterns: [{ match: '\\\\.|""', name: "constant.character.escape.sql" }],
    },
    {
      match:
        "\\b(?:SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|OFFSET|PREWHERE|ARRAY JOIN|GLOBAL|WITH|FORMAT|INTO OUTFILE|UNION ALL|INSERT|CREATE|ALTER|DROP|OPTIMIZE|SYSTEM|SETTINGS|FINAL|SAMPLE|TTL|ENGINE|PARTITION|PRIMARY KEY)\\b",
      name: "keyword.control.sql",
    },
    numbers,
  ]),
  "prometheus-exposition": grammar("prometheus-exposition", "source.prometheus.exposition", [
    { name: "comment.line.metadata.prometheus", match: "^#\\s+(?:HELP|TYPE|UNIT)\\s+[^\\s]+.*$" },
    { name: "comment.line.number-sign", begin: "^#", end: "$" },
    { name: "entity.name.type.metric", match: "^[a-zA-Z_:][a-zA-Z0-9_:]*" },
    { name: "variable.other.label", match: "[a-zA-Z_][a-zA-Z0-9_]*(?==)" },
    quoted,
    numbers,
  ]),
  openmetrics: grammar("openmetrics", "source.openmetrics", [
    { name: "keyword.control.eof.openmetrics", match: "^#\\s+EOF\\s*$" },
    { name: "comment.line.metadata.openmetrics", match: "^#\\s+(?:HELP|TYPE|UNIT)\\s+[^\\s]+.*$" },
    { name: "comment.line.number-sign", begin: "^#", end: "$" },
    { name: "entity.name.type.metric", match: "^[a-zA-Z_:][a-zA-Z0-9_:]*" },
    { name: "variable.other.label", match: "[a-zA-Z_][a-zA-Z0-9_]*(?==)" },
    quoted,
    numbers,
  ]),
  "dns-zone": grammar("dns-zone", "source.dns-zone", [
    { name: "comment.line.semicolon.dns", begin: ";", end: "$" },
    { name: "keyword.control.directive.dns", match: "^\\s*\\$(?:ORIGIN|TTL|INCLUDE|GENERATE)\\b" },
    {
      name: "storage.type.record.dns",
      match: "\\b(?:IN|CH|HS|A|AAAA|CNAME|MX|NS|PTR|SOA|SRV|TXT|CAA|NAPTR|DS|DNSKEY|RRSIG|NSEC|NSEC3)\\b",
    },
    { name: "constant.numeric.ttl.dns", match: "\\b\\d+[smhdwSMHDW]?\\b" },
    quoted,
  ]),
  dockerignore: grammar("dockerignore", "source.dockerignore", [
    { name: "comment.line.number-sign.dockerignore", begin: "^\\s*#(?!@)", end: "$" },
    { name: "keyword.operator.negation.dockerignore", match: "^\\s*!" },
    { name: "constant.character.wildcard.dockerignore", match: "\\*\\*|[?*]" },
  ]),
});

export const customLanguageNames = Object.freeze(Object.keys(CUSTOM));
/** 作者可能写出的全部别名拼写（本仓库表 + Shiki 表 + 文档化名）。
 * 注释语法表必须与 `canonicalLanguage` 认同一批拼写，否则同一门语言
 * 会因为作者写了别名而悄悄绕过行尾注释对齐；测试据此比对两张表。 */
export function languageAliasSpellings() {
  return [...new Set([...aliases.keys(), ...bundledAliases.keys(), ...docsNames.keys()])];
}

export function canonicalLanguage(value) {
  const name = String(value ?? "")
    .trim()
    .toLowerCase();
  const resolved = aliases.get(name) ?? bundledAliases.get(name) ?? name;
  return docsNames.get(resolved) ?? resolved;
}
export function isSupportedCodeLanguage(value) {
  const name = canonicalLanguage(value);
  return (
    Boolean(CUSTOM[name] || bundledLanguages[name] || bundledLanguagesAlias[name]) ||
    isPlainLang(name) ||
    isSpecialLang(name)
  );
}
export function languageLoadTarget(value) {
  const name = canonicalLanguage(value);
  return CUSTOM[name] ?? name;
}
export async function ensureLanguageLoaded(highlighter, value) {
  const name = canonicalLanguage(value || "text");
  if (!isSupportedCodeLanguage(name)) throw Error(`unsupported declared code language: ${value}`);
  if (!isPlainLang(name) && !isSpecialLang(name)) await highlighter.loadLanguage(languageLoadTarget(name));
  return name;
}

// A Markdown grammar can lazily embed another grammar which a previous job
// happened to load. Close the declared grammar graph before exposing a root;
// worker history must never change a content-addressed display artifact.
const grammarMetadata = new Map();
const grammarClosures = new Map();
async function registeredGrammars(value) {
  if (typeof value === "string") {
    if (isSpecialLang(value)) return [];
    const load = bundledLanguages[value] ?? bundledLanguagesAlias[value];
    if (!load) throw Error(`unsupported declared code language: ${value}`);
    if (!grammarMetadata.has(load))
      grammarMetadata.set(
        load,
        Promise.resolve()
          .then(load)
          .then((value) => value.default ?? value),
      );
    return grammarMetadata.get(load);
  }
  const resolved = await (typeof value === "function" ? value() : value);
  if (Array.isArray(resolved)) return (await Promise.all(resolved.map(registeredGrammars))).flat();
  if (resolved?.default) return registeredGrammars(resolved.default);
  return [resolved];
}

// Only explicit registrations may reuse this runtime's successfully closed
// objects. Globally cached bundled closures stay independent of runtime state.
async function grammarClosure(value, known = new Map()) {
  const grammars = new Map(),
    pending = [value];
  while (pending.length) {
    const registration = await registeredGrammars(pending.pop());
    // Preserve every registration in a module, including non-public embedded
    // grammars. Register siblings before following edges to avoid self cycles.
    const fresh = registration.filter((grammar) => !grammars.has(grammar.name));
    for (const grammar of fresh) grammars.set(grammar.name, grammar);
    for (const grammar of fresh)
      for (const name of [
        ...(grammar.embeddedLanguages ?? grammar.embeddedLangs ?? []),
        ...(grammar.embeddedLangsLazy ?? []),
      ])
        if (!grammars.has(name) && (known.has(name) || isSupportedCodeLanguage(name)))
          pending.push(known.get(name) ?? name);
  }
  return [...grammars.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Install only on an owned reader runtime; retain Shiki's original loader.
 * Both the tokenizer and rehype's lazy/inline paths enter this same boundary. */
export function closeReaderLanguageLoading(highlighter) {
  const load = highlighter.loadLanguage.bind(highlighter),
    closed = new Map();
  let tail = Promise.resolve();
  highlighter.loadLanguage = (...values) => {
    const operation = tail.then(async () => {
      highlighter.getLoadedLanguages(); // Preserve Shiki's disposed-runtime error.
      const requested = new Map();
      for (const value of values.flat()) {
        if (
          typeof value === "string" &&
          !isSpecialLang(value) &&
          !bundledLanguages[value] &&
          !bundledLanguagesAlias[value]
        ) {
          // Preserve the original bundle error and rehype's fallback behavior.
          await load(value);
          continue;
        }
        let closure;
        if (typeof value === "string") {
          const name = value;
          if (!grammarClosures.has(name)) grammarClosures.set(name, grammarClosure(name));
          closure = await grammarClosures.get(name);
        } else closure = await grammarClosure(value, closed);
        for (const grammar of closure)
          if (closed.get(grammar.name) !== grammar) requested.set(grammar.name, grammar);
      }
      highlighter.getLoadedLanguages();
      if (!requested.size) return;
      const grammars = [...requested.values()].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      await load(...grammars);
      for (const grammar of grammars) closed.set(grammar.name, grammar);
    });
    // A failed optional rehype language must not poison later valid requests.
    tail = operation.catch(() => {});
    return operation;
  };
  return highlighter;
}

const extensionLanguages = Object.freeze({
  h: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  c: "c",
  cpp: "cpp",
  go: "go",
  s: "asm",
  java: "java",
  vue: "vue",
  astro: "astro",
  css: "css",
  awk: "awk",
  diff: "diff",
  patch: "diff",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  py: "python",
  pyi: "python",
  rs: "rust",
  proto: "protobuf",
  sh: "bash",
  bash: "bash",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  txt: "text",
  log: "text",
  cmake: "cmake",
  toml: "toml",
  promql: "promql",
  sql: "sql",
  clickhouse: "clickhouse",
  xml: "xml",
  html: "html",
  json: "json",
  jsonl: "jsonl",
  jsonc: "jsonc",
  json5: "json5",
  zone: "dns-zone",
  dockerignore: "dockerignore",
  properties: "properties",
  ini: "ini",
  conf: "ini",
});
export function languageForFilename(filename) {
  const base =
    String(filename ?? "")
      .split(/[\\/]/u)
      .at(-1)
      ?.toLowerCase() ?? "";
  if (base === ".dockerignore") return "dockerignore";
  if (base === "cmakelists.txt") return "cmake";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  return extensionLanguages[base.split(".").at(-1)] ?? null;
}
