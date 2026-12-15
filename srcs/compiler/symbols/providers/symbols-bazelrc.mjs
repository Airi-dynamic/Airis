/** Source-positioned Bazel rc subset for a frozen checkout; never execute Bazel. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";

export const BAZELRC_SYNTAX = "Bazel rc subset/1";
const scopes = ["startup", "common", "build", "test", "build:asan"];
const noValue = new Set([
  "expand_configs_in_place",
  "idle_server_tasks",
  "enable_bzlmod",
  "experimental_repository_cache_hardlinks",
  "experimental_guard_against_concurrent_changes",
  "experimental_strict_action_env",
  "remote_local_fallback",
]);

function words(line, name) {
  const result = [];
  for (const match of line.matchAll(/\S+/gu)) {
    const raw = match[0];
    // The frozen file uses quotes only inside a single token. A future shell
    // continuation or quoted whitespace must be audited before it can enter a receipt.
    if ((raw.match(/'/gu) ?? []).length % 2 || (raw.match(/"/gu) ?? []).length % 2 || /\\$/u.test(raw))
      throw Error(`${name}: unaudited rc shell token ${raw}`);
    result.push({ raw, start: match.index, end: match.index + raw.length });
  }
  return result;
}

export async function indexBazelrc(workspace, names, configuration, guidesPath) {
  const guideBytes = await readFile(guidesPath);
  if (digest(guideBytes) !== configuration.guidesSha256)
    throw Error("Bazel rc guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "bazelrc" ||
    corpus.syntaxVersion !== BAZELRC_SYNTAX ||
    canonical(Object.keys(corpus.scopes).sort()) !== canonical([...scopes].sort()) ||
    !corpus.sources?.length ||
    corpus.sources.some((source) => !/^https:\/\/[^\s]+$/u.test(source.url ?? ""))
  )
    throw Error("unaudited Bazel rc guide corpus");
  const files = {},
    compiled = [],
    occurrences = [],
    guides = [],
    dynamic = [];
  const base = path.resolve(workspace);
  for (const name of [...names].sort()) {
    if (name !== ".bazelrc") throw Error(`unsupported Bazel rc source ${name}`);
    const physical = path.resolve(base, name);
    if (!physical.startsWith(base + path.sep)) throw Error("Bazel rc escaped frozen workspace");
    const raw = await readFile(physical);
    const source = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    let byteOffset = 0;
    for (const full of source.match(/[^\n]*(?:\n|$)/gu).filter(Boolean)) {
      const lineWithCR = full.endsWith("\n") ? full.slice(0, -1) : full;
      const line = lineWithCR.endsWith("\r") ? lineWithCR.slice(0, -1) : lineWithCR;
      if (!line.trim() || line.trimStart().startsWith("#")) {
        byteOffset += Buffer.byteLength(full);
        continue;
      }
      if (line !== line.trim() || line.includes(" #") || line.includes("\\\n"))
        throw Error(`${name}: unaudited rc whitespace or inline comment`);
      const tokens = words(line, name);
      const scope = tokens.shift();
      if (!scope || !scopes.includes(scope.raw) || !tokens.length)
        throw Error(`${name}: unaudited rc command or empty options`);
      const emit = (token, key, value, description) => {
        if (typeof description !== "string" || description.length < 20)
          throw Error(`${name}: incomplete Bazel rc explanation for ${key}`);
        const start = byteOffset + Buffer.byteLength(line.slice(0, token.start));
        const end = byteOffset + Buffer.byteLength(line.slice(0, token.end));
        const bodyZh =
          `${description}本条位于冻结的 ${name} 的 ${scope.raw} 作用域，原始参数为“${value}”。` +
          "Bazel 按 rc 文件、命名配置与命令行的实际优先级处理它；本静态索引只说明这条声明，" +
          "不访问远端注册表或缓存，也不把未运行的命令当作成功构建。最终效果和错误边界由实际 Bazel 版本、目标、工具链及环境决定。";
        const id = digest(canonical([BAZELRC_SYNTAX, name, start, end, key, value, description]));
        guides.push({
          id,
          language: "bazelrc",
          titleZh: key === "scope" ? `Bazel rc：${scope.raw} 作用域` : `Bazel rc：--${key}`,
          bodyZh,
          sources: corpus.sources,
          implementation: { file: name, start: byteOffset, end: byteOffset + Buffer.byteLength(line) },
        });
        occurrences.push({ file: name, start, end, guide: id, role: "guide" });
        dynamic.push({
          file: name,
          start,
          end,
          reason: `${key} is resolved by the target Bazel invocation, whose version, rc precedence, repository state, and toolchain are not frozen here`,
        });
      };
      emit(scope, "scope", scope.raw, corpus.scopes[scope.raw]);
      for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        const match = /^--([a-z][a-z0-9_]*)($|=(.+))$/u.exec(token.raw);
        if (!match || !Object.hasOwn(corpus.options, match[1]))
          throw Error(`${name}: unaudited rc option ${token.raw}`);
        const option = match[1];
        let value = match[3] ?? "";
        if (!value && !noValue.has(option)) {
          const next = tokens[index + 1];
          if (!next || next.raw.startsWith("--")) throw Error(`${name}: ${option} needs a value`);
          value = next.raw;
          index += 1;
        } else if (value && noValue.has(option)) {
          throw Error(`${name}: ${option} must not take a value in the audited subset`);
        }
        emit(token, option, value || "（无参数）", corpus.options[option]);
      }
      byteOffset += Buffer.byteLength(full);
    }
    files[name] = { text: source, hash: digest(raw), language: "bazelrc" };
    compiled.push(name);
    if (digest(await readFile(physical)) !== files[name].hash)
      throw Error(`${name}: Bazel rc changed during semantic audit`);
  }
  if (digest(await readFile(guidesPath)) !== configuration.guidesSha256)
    throw Error("Bazel rc guide corpus changed during semantic audit");
  return {
    version: 1,
    backend: "bazelrc/subset-1",
    files,
    compiled,
    symbols: [],
    guides,
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities: {
      bazelrc: { definition: "not-applicable", references: "not-applicable", explain: "complete" },
    },
  };
}
