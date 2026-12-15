/** Frozen, fail-closed operational config roles; no service execution or lexical symbol guesses. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, digest } from "../storage/content-identity.mjs";

export const OPERATIONAL_SYNTAX = "frozen ATS and Debian integration-fixture subset/1";
const basenames = new Map([
  ["record.config", ["ats-config", "ats-record"]],
  ["ip_allow.config", ["ats-config", "ats-ip-allow"]],
  ["plugin.config", ["ats-config", "ats-plugin"]],
  ["remap.config", ["ats-config", "ats-remap"]],
  ["sources.list.bullseye", ["apt-sources", "debian-deb"]],
]);

export async function indexOperationalConfig(workspace, names, configuration, guidesPath) {
  const bytes = await readFile(guidesPath);
  if (digest(bytes) !== configuration.guidesSha256) throw Error("operational guide corpus changed");
  const corpus = JSON.parse(bytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "operational-config" ||
    corpus.syntaxVersion !== OPERATIONAL_SYNTAX ||
    canonical(Object.keys(corpus.guides).sort()) !==
      canonical([...new Set(basenames.values().map(([, key]) => key))].sort()) ||
    canonical(corpus.allowedPlugins) !== canonical(["stats_over_http.so"])
  )
    throw Error("unaudited operational configuration guide corpus");
  const files = {},
    compiled = [],
    occurrences = [],
    guides = [],
    dynamic = [];
  const seenGuides = new Set();
  for (const name of [...names].sort()) {
    const basename = path.posix.basename(name);
    const mode = basenames.get(basename);
    if (!mode) throw Error(`unsupported operational configuration file: ${name}`);
    if (name.startsWith("/") || name.split("/").some((part) => !part || part === "." || part === ".."))
      throw Error(`unsafe operational configuration path: ${name}`);
    const physical = path.resolve(workspace, name);
    if (!physical.startsWith(path.resolve(workspace) + path.sep))
      throw Error("configuration escaped snapshot");
    const raw = await readFile(physical);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    files[name] = { text, hash: digest(raw), language: mode[0] };
    compiled.push(name);
    let byteOffset = 0;
    for (const full of text.match(/[^\n]*(?:\n|$)/g).filter(Boolean)) {
      const line = full.endsWith("\n") ? full.slice(0, -1) : full;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        byteOffset += Buffer.byteLength(full);
        continue;
      }
      let key = mode[1],
        tokenStart = 0,
        tokenEnd = 0,
        variable = "",
        valueType = "",
        value = trimmed;
      if (basename === "record.config") {
        const match = /^CONFIG\s+(proxy\.config\.[A-Za-z0-9_.]+)\s+(INT|FLOAT|STRING)\s+(.+)$/.exec(trimmed);
        if (!match) throw Error(`${name}: unaudited ATS record syntax: ${trimmed.slice(0, 100)}`);
        [, variable, valueType, value] = match;
        if (
          (valueType === "INT" && !/^-?\d+$/.test(value)) ||
          (valueType === "FLOAT" && !/^-?(?:\d+\.?\d*|\.\d+)$/.test(value))
        )
          throw Error(`${name}: ATS record value disagrees with its declared type: ${variable}`);
        tokenStart = line.indexOf(variable);
        tokenEnd = tokenStart + variable.length;
      } else if (basename === "ip_allow.config") {
        if (!/^src_ip=\d{1,3}(?:\.\d{1,3}){3}-\d{1,3}(?:\.\d{1,3}){3}\s+action=ip_allow$/.test(trimmed))
          throw Error(`${name}: unaudited ATS ip_allow rule`);
        tokenStart = line.indexOf("src_ip");
        tokenEnd = tokenStart + "src_ip".length;
      } else if (basename === "plugin.config") {
        if (!corpus.allowedPlugins.includes(trimmed))
          throw Error(`${name}: unaudited ATS plugin: ${trimmed}`);
        tokenStart = line.indexOf(trimmed);
        tokenEnd = tokenStart + trimmed.length;
      } else if (basename === "remap.config") {
        if (
          !/^map\s+\/\s+http:\/\/127\.0\.0\.1:8089\s+@plugin=cachekey\.so\s+@pparam=--include-headers=Host$/.test(
            trimmed,
          )
        )
          throw Error(`${name}: unaudited ATS remap rule`);
        tokenStart = line.indexOf("map");
        tokenEnd = tokenStart + 3;
      } else if (basename === "sources.list.bullseye") {
        if (
          !/^deb\s+https:\/\/[^\s]+\s+bullseye(?:-updates|-security)?\s+main\s+contrib\s+non-free$/.test(
            trimmed,
          )
        )
          throw Error(`${name}: unaudited Debian source line`);
        tokenStart = line.indexOf("deb");
        tokenEnd = tokenStart + 3;
      }
      const start = byteOffset + Buffer.byteLength(line.slice(0, tokenStart));
      const end = byteOffset + Buffer.byteLength(line.slice(0, tokenEnd));
      const card = corpus.guides[key];
      if (
        !card ||
        typeof card.titleZh !== "string" ||
        !card.titleZh.trim() ||
        typeof card.bodyZh !== "string" ||
        card.bodyZh.length < 80 ||
        !Array.isArray(card.sources) ||
        !card.sources.length ||
        card.sources.some((source) => !/^https:\/\/[^\s]+$/.test(source.url ?? ""))
      )
        throw Error(`${key}: incomplete Chinese operational explanation`);
      const bodyZh = card.bodyZh
        .replaceAll("{name}", variable || basename)
        .replaceAll("{valueType}", valueType || "配置字面量")
        .replaceAll("{value}", value);
      const id = digest(canonical([OPERATIONAL_SYNTAX, key, name, start, end, card, value]));
      if (!seenGuides.has(id)) {
        guides.push({
          id,
          language: mode[0],
          titleZh: card.titleZh,
          bodyZh,
          sources: card.sources,
          implementation: { file: name, start: byteOffset, end: byteOffset + Buffer.byteLength(line) },
        });
        seenGuides.add(id);
      }
      occurrences.push({ file: name, start, end, guide: id, role: "guide" });
      dynamic.push({
        file: name,
        start,
        end,
        reason: `${key} is interpreted by an unfrozen service or package installation at runtime`,
      });
      byteOffset += Buffer.byteLength(full);
    }
    if (digest(await readFile(physical)) !== files[name].hash)
      throw Error(`${name}: operational source changed during audit`);
  }
  if (digest(await readFile(guidesPath)) !== configuration.guidesSha256)
    throw Error("operational guides changed during audit");
  const capabilities = Object.fromEntries(
    [...new Set(compiled.map((name) => basenames.get(path.posix.basename(name))[0]))].map((language) => [
      language,
      { definition: "not-applicable", references: "not-applicable", explain: "complete" },
    ]),
  );
  return {
    version: 1,
    backend: "operational-config/1",
    files,
    compiled,
    symbols: [],
    guides,
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities,
  };
}
