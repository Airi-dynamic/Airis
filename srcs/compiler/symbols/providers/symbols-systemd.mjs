/** Strict, source-positioned service-unit subset; the host manager is never executed. */
import path from "node:path";
import { readFile } from "node:fs/promises";
import { canonical, digest } from "../../storage/content-identity.mjs";

export const SYSTEMD_SYNTAX = "systemd v249 service-unit subset/1";
const sections = ["Unit", "Service", "Install"];
const allowed = {
  Unit: new Set(["Description", "Wants", "After"]),
  Service: new Set([
    "WorkingDirectory",
    "TimeoutStopSec",
    "LimitCORE",
    "Restart",
    "RestartSec",
    "EnvironmentFile",
    "ExecStartPre",
    "ExecStart",
    "StandardOutput",
    "StandardError",
  ]),
  Install: new Set(["WantedBy"]),
};
const keys = new Set([
  ...sections.map((section) => `section:${section}`),
  ...Object.values(allowed).flatMap((values) => [...values]),
]);
const unitNames = (value) =>
  value.split(/\s+/u).every((name) => /^[A-Za-z0-9_.@-]+\.(?:target|service|socket)$/u.test(name));

function validateValue(key, value, name) {
  const plain = value.trim();
  if (!plain || plain !== value || /\0/u.test(value)) throw Error(`${name}: empty or unaudited ${key} value`);
  if (["Wants", "After", "WantedBy"].includes(key) && !unitNames(value))
    throw Error(`${name}: unaudited ${key} unit references`);
  if (
    ["WorkingDirectory", "EnvironmentFile", "ExecStart", "ExecStartPre"].includes(key) &&
    !value.startsWith("/")
  )
    throw Error(`${name}: ${key} must have an absolute deployment path`);
  if (["TimeoutStopSec", "RestartSec"].includes(key) && !/^\d+(?:ms|s|min)?$/u.test(value))
    throw Error(`${name}: unaudited ${key} duration`);
  if (key === "LimitCORE" && value !== "infinity") throw Error(`${name}: unaudited core limit`);
  if (key === "Restart" && value !== "on-failure") throw Error(`${name}: unaudited restart mode`);
  if (["StandardOutput", "StandardError"].includes(key) && value !== "journal")
    throw Error(`${name}: unaudited output destination`);
}

export async function indexSystemd(workspace, names, configuration, guidesPath) {
  const guideBytes = await readFile(guidesPath);
  if (digest(guideBytes) !== configuration.guidesSha256)
    throw Error("systemd guide corpus differs from frozen configuration");
  const corpus = JSON.parse(guideBytes);
  if (
    corpus.schema !== 1 ||
    corpus.language !== "systemd-unit" ||
    corpus.syntaxVersion !== SYSTEMD_SYNTAX ||
    canonical(Object.keys(corpus.guides).sort()) !== canonical([...keys].sort())
  )
    throw Error("unaudited systemd guide corpus");
  const guides = [],
    guideIds = new Map();
  for (const key of [...keys].sort()) {
    const card = corpus.guides[key];
    if (
      !card ||
      typeof card.titleZh !== "string" ||
      !card.titleZh.trim() ||
      typeof card.bodyZh !== "string" ||
      card.bodyZh.length < 80 ||
      !Array.isArray(card.sources) ||
      !card.sources.length ||
      card.sources.some((source) => !/^https:\/\/[^\s]+$/u.test(source.url ?? ""))
    )
      throw Error(`incomplete systemd explanation: ${key}`);
    const id = digest(canonical([SYSTEMD_SYNTAX, key, card]));
    guideIds.set(key, id);
    guides.push({ id, language: "systemd-unit", ...card });
  }
  const files = {},
    compiled = [],
    occurrences = [],
    dynamic = [];
  const base = path.resolve(workspace);
  for (const name of [...names].sort()) {
    if (
      !name.endsWith(".service") ||
      name.startsWith("/") ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error(`unsupported systemd source: ${name}`);
    const physical = path.resolve(base, name);
    if (!physical.startsWith(base + path.sep)) throw Error("systemd source escaped frozen workspace");
    const raw = await readFile(physical);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    let section = "",
      byteOffset = 0;
    const seenSections = new Set(),
      seenDirectives = new Set();
    for (const full of text.match(/[^\n]*(?:\n|$)/gu).filter(Boolean)) {
      const lineWithCR = full.endsWith("\n") ? full.slice(0, -1) : full;
      const line = lineWithCR.endsWith("\r") ? lineWithCR.slice(0, -1) : lineWithCR;
      if (!line.trim() || line.trimStart().startsWith("#")) {
        byteOffset += Buffer.byteLength(full);
        continue;
      }
      if (line.endsWith("\\")) throw Error(`${name}: unreviewed line continuation`);
      const header = /^\[([A-Za-z]+)\]$/u.exec(line);
      let key,
        tokenStart = 0;
      if (header) {
        section = header[1];
        if (!sections.includes(section) || seenSections.has(section))
          throw Error(`${name}: unsupported or duplicate unit section ${section}`);
        seenSections.add(section);
        key = `section:${section}`;
        tokenStart = 1;
      } else {
        const assignment = /^([A-Za-z][A-Za-z0-9]*)=(.*)$/u.exec(line);
        if (!assignment || !section || !allowed[section].has(assignment[1]))
          throw Error(`${name}: unaudited systemd directive ${line.slice(0, 80)}`);
        key = assignment[1];
        if (seenDirectives.has(`${section}:${key}`))
          throw Error(`${name}: repeated ${key} needs an explicit merge-order audit`);
        seenDirectives.add(`${section}:${key}`);
        validateValue(key, assignment[2], name);
      }
      const token = header ? section : key;
      const start = byteOffset + Buffer.byteLength(line.slice(0, tokenStart));
      const end = start + Buffer.byteLength(token);
      occurrences.push({ file: name, start, end, guide: guideIds.get(key), role: "guide" });
      dynamic.push({
        file: name,
        start,
        end,
        reason: `${key} is interpreted by the target systemd manager with deployment files, unit state, and process results not frozen in this source snapshot`,
      });
      byteOffset += Buffer.byteLength(full);
    }
    if (canonical([...seenSections]) !== canonical(sections))
      throw Error(`${name}: incomplete or reordered unit sections`);
    files[name] = { text, hash: digest(raw), language: "systemd-unit" };
    compiled.push(name);
    if (digest(await readFile(physical)) !== files[name].hash)
      throw Error(`${name}: service unit changed during semantic audit`);
  }
  if (digest(await readFile(guidesPath)) !== configuration.guidesSha256)
    throw Error("systemd guide corpus changed during semantic audit");
  return {
    version: 1,
    backend: "systemd-unit/v249-subset-1",
    files,
    compiled,
    symbols: [],
    guides,
    occurrences,
    dynamic,
    unresolved: [],
    diagnostics: [],
    capabilities: {
      "systemd-unit": { definition: "not-applicable", references: "not-applicable", explain: "complete" },
    },
  };
}
