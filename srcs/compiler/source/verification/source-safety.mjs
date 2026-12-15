/** Explicit, single-line publication redactions. Git evidence is never rewritten.
 * Only this policy may admit a displayed placeholder in place of original code. */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { digest, canonical } from "../../storage/content-identity.mjs";
import { frozenCommandOriginSync } from "../../command/inputs/command-input-origin.mjs";

export const SOURCE_SAFETY_FILE = "config/source-safety.json";
const policies = new Map();
const fail = (message) => {
  throw Object.assign(Error(`unsafe source safety policy: ${message}`), { code: "SOURCE_SAFETY_INVALID" });
};
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const sha = (value) => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const exactKeys = (row, keys) =>
  row &&
  !Array.isArray(row) &&
  typeof row === "object" &&
  Object.keys(row).sort().join() === [...keys].sort().join();
const filePath = (value) =>
  typeof value === "string" &&
  value &&
  !value.includes("\\") &&
  !/[\0*?{}]/u.test(value) &&
  !path.posix.isAbsolute(value) &&
  value.split("/").every((part) => part && part !== "." && part !== "..");
const RULE_KEYS = [
  "id",
  "project",
  "revision",
  "file",
  "fileSha256",
  "line",
  "lineSha256",
  "startByte",
  "endByte",
  "reason",
];
const marker = (length) => (length < 10 ? "*".repeat(length) : "[REDACTED]".padEnd(length, "."));
export function sourceSafetyInput(root) {
  const file = path.join(root, SOURCE_SAFETY_FILE);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Resolve every rule against its exact commit, even when a page does not quote it.
 * Errors never include source bytes, credentials, or failed command stdout. */
export function loadSourceSafety(root, { lock } = {}) {
  if (!root) return null;
  root = path.resolve(root);
  const input = sourceSafetyInput(root);
  if (input === null) return null;
  const gitRoot = frozenCommandOriginSync(root) ?? root;
  let config;
  try {
    config = JSON.parse(input);
  } catch {
    fail("malformed JSON");
  }
  if (
    !exactKeys(config, ["version", "redactions"]) ||
    config.version !== 1 ||
    !Array.isArray(config.redactions) ||
    !config.redactions.length
  )
    fail("expected version 1 and nonempty redactions");
  lock ??= JSON.parse(fs.readFileSync(path.join(root, "symbols.lock.json"), "utf8"));
  const selected = Object.fromEntries(
    [...new Set(config.redactions.map((row) => row?.project))].map((id) => [id, lock.projects?.[id]]),
  );
  const key = digest(canonical([input, selected])),
    cacheKey = digest(canonical([root, gitRoot, key]));
  if (policies.has(cacheKey)) return policies.get(cacheKey);
  const ids = new Set(),
    files = new Map(),
    secrets = new Map(),
    shortSecrets = [],
    rules = [];
  for (const row of config.redactions) {
    if (
      !exactKeys(row, RULE_KEYS) ||
      !/^[a-z][a-z0-9-]{2,79}$/u.test(row.id ?? "") ||
      ids.has(row.id) ||
      typeof row.project !== "string" ||
      !sha(row.revision) ||
      !filePath(row.file) ||
      !hex(row.fileSha256) ||
      !hex(row.lineSha256) ||
      !Number.isSafeInteger(row.line) ||
      row.line < 1 ||
      !Number.isSafeInteger(row.startByte) ||
      row.startByte < 0 ||
      !Number.isSafeInteger(row.endByte) ||
      row.endByte - row.startByte < 3 ||
      typeof row.reason !== "string" ||
      !row.reason.trim() ||
      /[\r\n]/u.test(row.reason)
    )
      fail("invalid, duplicate, wildcard, or non-single-line rule");
    ids.add(row.id);
    const project = lock.projects?.[row.project];
    if (!project || project.kind === "local" || project.revision !== row.revision || !filePath(project.root))
      fail(`${row.id}: project/revision is not the current frozen Git identity`);
    const name = canonical([row.project, row.revision, row.file]);
    let source = files.get(name);
    if (!source) {
      let text;
      try {
        text = execFileSync(
          "git",
          ["-C", path.resolve(gitRoot, project.root), "show", `${row.revision}:${row.file}`],
          { encoding: "utf8", maxBuffer: 128 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch {
        fail(`${row.id}: frozen Git file unavailable`);
      }
      source = { text, rows: text.split("\n"), hash: digest(text), rules: [] };
      files.set(name, source);
    }
    const line = source.rows[row.line - 1];
    if (source.hash !== row.fileSha256 || line === undefined || digest(line) !== row.lineSha256)
      fail(`${row.id}: stale file or line witness`);
    const bytes = Buffer.from(line),
      selectedBytes = bytes.subarray(row.startByte, row.endByte);
    const secret = selectedBytes.toString("utf8");
    // ASCII credentials preserve both byte offsets and UTF-16 editor columns.
    if (
      row.endByte > bytes.length ||
      !/^[\x20-\x7e]+$/u.test(secret) ||
      secret.includes("[REDACTED]") ||
      source.rules.some(
        (prior) => prior.line === row.line && prior.startByte < row.endByte && row.startByte < prior.endByte,
      )
    )
      fail(`${row.id}: invalid/overlapping credential byte span`);
    const rule = Object.freeze({ ...row, placeholder: marker(selectedBytes.length) });
    rules.push(rule);
    source.rules.push(rule);
    if (secret.length < 10) {
      const prefix = bytes.subarray(0, row.startByte).toString("utf8").trimStart(),
        suffix = bytes.subarray(row.endByte).toString("utf8");
      if (!/['"]$/u.test(prefix) || !/^['"]/u.test(suffix))
        fail(`${row.id}: short credentials require a quoted declaration`);
      shortSecrets.push({ secret, placeholder: rule.placeholder, prefix, suffix: suffix[0] });
    } else secrets.set(secret, rule.placeholder);
  }
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const ordered = [...secrets].sort(([a], [b]) => b.length - a.length);
  const pattern = ordered.length
    ? new RegExp(ordered.map(([secret]) => escape(secret)).join("|"), "gu")
    : null;
  const shortPatterns = shortSecrets.map((row) => ({
    ...row,
    pattern: new RegExp(`(?<=${escape(row.prefix)})${escape(row.secret)}(?=${escape(row.suffix)})`, "gu"),
  }));
  // The existence check can match the whole quoted declaration literally.
  // Only a replacement needs lookaround to preserve its surrounding bytes.
  const needles = [...secrets.keys(), ...shortSecrets.map((row) => row.prefix + row.secret + row.suffix)];
  const containsProtected = new RegExp(needles.map(escape).join("|"), "u");
  const minLength = needles.reduce((n, value) => Math.min(n, value.length), Infinity);
  const matches = (text) => text.length >= minLength && containsProtected.test(text);
  const sanitize = (text) => {
    if (!matches(text)) return text;
    if (pattern) text = text.replace(pattern, (value) => secrets.get(value));
    for (const row of shortPatterns) text = text.replace(row.pattern, row.placeholder);
    return text;
  };
  const policy = Object.freeze({
    key,
    rules: Object.freeze(rules),
    sanitize,
    assertSafe(text, label = "publication text") {
      if (matches(text)) fail(`${label}: unredacted protected value`);
    },
    forIdentity(identity) {
      return rules.filter(
        (row) =>
          row.project === identity?.project &&
          row.revision === identity?.revision &&
          row.file === identity?.file,
      );
    },
    coverageIdentity(descriptor) {
      const id = Object.keys(selected).find(
        (id) =>
          selected[id]?.revision === descriptor?.revision &&
          fs.realpathSync(path.resolve(gitRoot, selected[id].root)) === descriptor.root,
      );
      return id ? { project: id, revision: descriptor.revision, file: descriptor.file } : null;
    },
    displaySource(frozen) {
      const matching = this.forIdentity(frozen.identity);
      if (!matching.length) return frozen.text;
      if (matching.some((row) => row.fileSha256 !== digest(frozen.text)))
        fail("frozen source differs from safety witness");
      const rows = frozen.text.split("\n");
      for (const row of matching) {
        const bytes = Buffer.from(rows[row.line - 1]);
        rows[row.line - 1] = Buffer.concat([
          bytes.subarray(0, row.startByte),
          Buffer.from(row.placeholder),
          bytes.subarray(row.endByte),
        ]).toString("utf8");
      }
      return rows.join("\n");
    },
    report(identity, ranges) {
      return this.forIdentity(identity)
        .filter((row) => !ranges || ranges.some(([first, last]) => first <= row.line && row.line <= last))
        .map(({ id, project, revision, file, line, lineSha256, reason }) => ({
          id,
          project,
          revision,
          file,
          line,
          lineSha256,
          reason,
        }));
    },
  });
  policies.set(cacheKey, policy);
  while (policies.size > 16) policies.delete(policies.keys().next().value);
  return policy;
}
export function sourceSafetyView(frozen, policy) {
  if (!policy) return frozen;
  const displayText = policy.displaySource(frozen);
  return { ...frozen, displayText, safetyRedactions: policy.report(frozen.identity) };
}
/** Consume the validated reader's display view, never author-requested masks. */
export async function displayedFrozenTargets(reader, targets) {
  const parts = [];
  for (const target of targets) {
    const current = await reader(target),
      rows = (current.displayText ?? current.text).split("\n");
    for (const part of target.lines.split(",")) {
      const match = /^L?(\d+)(?:-L?(\d+))?$/u.exec(part.trim());
      const first = Number(match?.[1]),
        last = Number(match?.[2] ?? match?.[1]);
      if (!match || first < 1 || last < first || last > rows.length) fail("invalid display range");
      parts.push(rows.slice(first - 1, last).join("\n"));
    }
  }
  return parts.join("\n");
}
