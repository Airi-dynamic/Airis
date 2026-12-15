/** Frozen code and native-comment provenance; never an explanation-quality exemption. */
import {
  sourceCommentIntegrity,
  nativeDeclarationComments,
  nativeCommentSuffix,
} from "../../../scripts/authoring/comments/code-annotation-model.mjs";
import { resolveSourceMetadata } from "../../source/metadata/source-metadata.mjs";
import { NavigationCodecGraph } from "../../navigation/records/navigation-codec.mjs";
import { digest, keyOf } from "../../storage/content-identity.mjs";
import { resolveSymbolSource } from "../../source/bindings/source-bindings.mjs";
import { readSelectedDocumentSyntax } from "../../document/syntax/document-syntax.mjs";
import { fatalPreparationFailure } from "./gate-policy.mjs";
import { syntaxTextOrigin } from "../../document/syntax/markdown-syntax.mjs";
import { immutable } from "../../kernel/value-runtime.mjs";
const excerptComparisons = new WeakMap();

export async function verifiedOriginalExcerpts(
  markdown,
  {
    symbols,
    sourceMetadata,
    sourcePlan,
    readSource,
    syntaxInput,
    onCommentIntegrity,
    onUnverified,
    onWork,
    previousMatchFacts,
    matchRecipe,
    onMatchFacts,
  } = {},
) {
  const proofs = new Map(),
    commentFailures = [],
    ownership = new Map();
  // Only successful coordinate-free comparisons survive the worker lifetime.
  // The admission host authenticates their old exact proof and CURRENT recipe;
  // every occurrence still reads frozen bytes and checks its current binding.
  const factLimit = 8192,
    hash = (value) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value),
    recordFacts = hash(matchRecipe) && typeof onMatchFacts === "function",
    previousFacts =
      recordFacts &&
      previousMatchFacts?.version === 1 &&
      previousMatchFacts.recipe === matchRecipe &&
      Array.isArray(previousMatchFacts.keys) &&
      previousMatchFacts.keys.length <= factLimit &&
      previousMatchFacts.keys.every(hash)
        ? new Set(previousMatchFacts.keys)
        : new Set(),
    currentFacts = new Set();
  const work = {
    sourceProofFilesPrepared: 0,
    sourceProofBytesPrepared: 0,
    sourceProofRanges: 0,
    sourceProofMatchAnalysesComputed: 0,
    sourceProofMatchAnalysesReused: 0,
    sourceProofMatchFactsReused: 0,
  };
  const rangeText = (rows, unit, unverified) => {
    try {
      return exactRangeText(rows, unit.lines);
    } catch (error) {
      if (error.code !== "SOURCE_RANGE_UNAVAILABLE") throw error;
      unverified("range-unavailable", "声明行号超出冻结文件范围；保留作者摘抄，不猜测或重绑行号");
      return null;
    }
  };
  const prepareSource = (unit, completeSource) => {
    const key = unit.source + ":" + unit.excerpt.lang;
    let owned = ownership.get(key);
    if (!owned || owned.text !== completeSource) {
      owned = {
        text: completeSource,
        rows: completeSource.replaceAll("\r\n", "\n").split("\n"),
        hash: digest(completeSource),
      };
      ownership.set(key, owned);
      work.sourceProofFilesPrepared++;
      work.sourceProofBytesPrepared += Buffer.byteLength(completeSource);
    }
    return owned;
  };
  const analyzeMatch = (original, unit, owned) => {
    work.sourceProofMatchAnalysesComputed++;
    // exactRangeText has already validated these numeric, ordered ranges.
    const ranges = unit.lines.split(",").map((part) => part.match(/\d+/gu).map(Number));
    const contains = (line) => ranges.some(([first, last = first]) => first <= line && line <= last);
    const relativeLine = (sourceLine) => {
      let offset = 0;
      for (const [first, last = first] of ranges) {
        if (first <= sourceLine && sourceLine <= last) return offset + sourceLine - first + 1;
        offset += last - first + 1;
      }
      return null;
    };
    const comments = (owned.comments ??= nativeDeclarationComments({
      text: owned.text,
      language: unit.excerpt.lang,
    }));
    const detached = comments.filter(
      (comment) =>
        (ranges.some(([first, last = first]) => first <= comment.last && last >= comment.first) ||
          ranges.some(
            ([first, last = first]) =>
              last < comment.first &&
              onlyBlankRows(owned.rows, last, comment.first - 1) &&
              nativeCommentSuffix(unit.excerpt.value, owned.rows, comment),
          )) &&
        !contains(comment.declarationLine),
    );
    if (detached.length) {
      return {
        ok: false,
        missing: detached.map((comment) => ({
          line:
            relativeLine(
              Math.max(
                comment.first,
                ranges.find(([first, last = first]) => first <= comment.last && last >= comment.first)?.[0] ??
                  comment.first,
              ),
            ) ?? nativeCommentSuffix(unit.excerpt.value, owned.rows, comment).start + 1,
          sourceLine: comment.first,
          declarationLine: comment.declarationLine,
          text: comment.text,
          reason: "native-comment-owner-outside-excerpt",
        })),
      };
    }

    if (original === unit.excerpt.value.replaceAll("\r\n", "\n")) return { ok: true };
    const result = sourceCommentIntegrity({
      original,
      text: unit.excerpt.value,
      language: unit.excerpt.lang,
      meta: unit.excerpt.meta,
    });
    return {
      ok: result.comparable && result.preserved,
      ...(!result.comparable
        ? {
            unverified: {
              reason: "code-identity-differs",
              detail:
                "摘抄与所声明范围的完整逻辑行不一致；可能为节选、改写或过期绑定，原注释保全尚未得到证明",
            },
          }
        : {}),
      ...(result.comparable && !result.preserved ? { missing: result.missing } : {}),
    };
  };
  const matches = (original, unit, markdownLine, owned) => {
    work.sourceProofRanges++;
    const origin = syntaxTextOrigin(unit.excerpt);
    const key = JSON.stringify([owned.hash, unit.lines, unit.excerpt.lang, unit.excerpt.meta ?? ""]);
    let variants = origin && excerptComparisons.get(origin);
    let fact = variants?.get(key);
    // No Markdown position, old occurrence identity or approval bit is reused.
    // Exact source bytes/ranges and exact current excerpt inputs own this fact.
    const factKey = recordFacts
      ? keyOf(
          "source-match-fact/1",
          matchRecipe,
          unit.source,
          owned.hash,
          unit.lines,
          digest(unit.excerpt.value),
          unit.excerpt.lang,
          unit.excerpt.meta ?? "",
        )
      : null;
    if (!fact && factKey && previousFacts.has(factKey)) {
      fact = { ok: true };
      work.sourceProofMatchFactsReused++;
      work.sourceProofMatchAnalysesReused++;
    } else if (fact) work.sourceProofMatchAnalysesReused++;
    if (!fact) {
      fact = immutable(analyzeMatch(original, unit, owned));
      if (origin) {
        if (!variants) {
          variants = new Map();
          excerptComparisons.set(origin, variants);
        }
        if (variants.size >= 8 && !variants.has(key)) variants.delete(variants.keys().next().value);
        variants.set(key, fact);
      }
    }
    if (fact.ok && factKey && currentFacts.size < factLimit) currentFacts.add(factKey);
    // Repeat the current source read and provenance checks. A cached textual
    // comparison is not a certificate for a different revision or broken IO.
    if (fact.unverified)
      onUnverified?.({
        source: unit.source,
        ...(unit.lines === undefined ? {} : { range: unit.lines }),
        markdownLine,
        ...fact.unverified,
      });
    if (fact.missing)
      commentFailures.push({
        source: unit.source,
        range: unit.lines,
        markdownLine,
        missing: fact.missing.map((row) => ({ ...row })),
      });
    return fact.ok;
  };
  const { units } =
    sourcePlan?.source === markdown
      ? sourcePlan
      : resolveSourceMetadata(markdown, sourceMetadata, {
          tree: syntaxInput
            ? readSelectedDocumentSyntax(syntaxInput, markdown, ["code", "heading"])
            : undefined,
        });
  const graph = symbols ? new NavigationCodecGraph(symbols.cache) : null,
    sources = new Map(),
    snapshots = new Map();
  for (const unit of units) {
    if (!unit.excerpt || !unit.source) continue;
    const markdownLine = unit.excerpt.position.start.line;
    const unverified = (reason, detail) =>
      onUnverified?.({
        source: unit.source,
        ...(unit.lines === undefined ? {} : { range: unit.lines }),
        markdownLine,
        reason,
        detail,
      });
    if (unit.unverified) {
      unverified("binding-unverified", "来源引用尚未核对；不采用另一版本或猜测范围");
      continue;
    }
    if (!symbols && !readSource) {
      unverified(
        "missing-source-reader",
        "已声明来源，但没有冻结源码读取器或索引；关闭符号导航不能跳过原注释保全校验",
      );
      continue;
    }
    if (!unit.lines) {
      unverified("missing-range", "来源尚未解析为冻结文件范围，不能证明原注释保全");
      continue;
    }
    if (readSource) {
      let frozen;
      try {
        frozen = await readSource({ source: unit.source, lines: unit.lines });
      } catch (error) {
        if (fatalPreparationFailure(error)) throw error;
        unverified("source-unavailable", error.message);
        continue;
      }
      const prepared = prepareSource(unit, frozen.displayText ?? frozen.text);
      const local = frozen.provenance?.kind === "local";
      if (local) {
        const evidence = frozen.provenance;
        if (
          !/^[a-f0-9]{64}$/u.test(evidence.treeDigest) ||
          evidence.treeDigest !== frozen.identity.revision ||
          !/^[a-f0-9]{64}$/u.test(evidence.snapshot) ||
          evidence.sourceHash !== prepared.hash
        )
          throw Error("missing or corrupt local source proof evidence");
      } else if (!/^[a-f0-9]{40}$/u.test(frozen.identity.revision)) {
        unverified("unlocked-revision", "Git 来源没有锁定完整提交身份");
        continue;
      }
      const selected = rangeText(prepared.rows, unit, unverified);
      const safetyRedactions = (frozen.safetyRedactions ?? []).filter((row) =>
        unit.lines.split(",").some((part) => {
          const [first, last = first] = part.match(/\d+/gu).map(Number);
          return first <= row.line && row.line <= last;
        }),
      );
      if (selected !== null && matches(selected, unit, markdownLine, prepared))
        proofs.set(markdownLine, {
          reason: safetyRedactions.length
            ? "verified-source-with-data-safety-redaction"
            : "verified-original-source",
          nativeCommentsPreserved: true,
          codeIdentityPreserved: !safetyRedactions.length,
          ...(safetyRedactions.length ? { safetyRedactions, presentationHash: prepared.hash } : {}),
          ...frozen.identity,
          provenanceKind: local ? "local" : "git",
          ...(local
            ? {
                snapshot: frozen.provenance.snapshot,
                treeDigest: frozen.provenance.treeDigest,
              }
            : {}),
          source: unit.source,
          range: unit.lines,
          sourceHash: digest(frozen.text),
        });
      continue;
    }
    let target;
    try {
      target = resolveSymbolSource(symbols.binding, unit.source, unit.lines);
    } catch (error) {
      if (fatalPreparationFailure(error)) throw error;
      unverified("binding-unavailable", error.message);
      continue;
    }
    const index = symbols.projects[target.project];
    if (!index) {
      unverified("missing-project-index", "当前构建上下文缺少来源项目索引");
      continue;
    }
    if (index.sourceSafety) {
      unverified(
        "data-safety-requires-private-reader",
        "公开源码为安全展示副本；原文校验必须使用固定 Git 来源读取器",
      );
      continue;
    }
    const snapshotHash = index.value.snapshot;
    if (!snapshots.has(snapshotHash)) {
      const bytes = await graph.store.get(snapshotHash);
      if (!bytes || digest(bytes) !== snapshotHash) throw Error("missing or corrupt source proof snapshot");
      snapshots.set(snapshotHash, JSON.parse(bytes));
    }
    const snapshot = snapshots.get(snapshotHash);
    const local = Boolean(snapshot.treeDigest);
    if (snapshot.project !== target.project) throw Error("source proof snapshot project mismatch");
    if (local) {
      if (
        !/^[a-f0-9]{64}$/u.test(snapshot.treeDigest) ||
        snapshot.revision !== snapshot.treeDigest ||
        !snapshot.files?.[target.source]?.hash
      )
        throw Error("missing or corrupt local source proof evidence");
    } else if (!/^[a-f0-9]{40}$/u.test(snapshot.revision)) {
      unverified("unlocked-revision", "索引快照没有锁定完整 Git 提交身份");
      continue;
    }
    const identity = index.ref.hash + ":" + target.source;
    if (!sources.has(identity)) {
      const ref = await graph.lookup(index.value.files, target.source);
      if (!ref) {
        unverified("missing-source-descriptor", "当前索引没有该冻结文件的源码描述");
        continue;
      }
      const descriptor = await graph.read(ref);
      if (local && descriptor.hash !== snapshot.files[target.source].hash)
        throw Error("local source descriptor differs from frozen snapshot");
      let bytes = await graph.store.get(descriptor.hash);
      if (!bytes) {
        const parts = [];
        for (let bucket = 0; ; bucket++) {
          const window = await graph.lookup(descriptor.windows, String(bucket));
          if (!window) break;
          parts.push((await graph.read(window)).text);
        }
        bytes = Buffer.from(parts.join(""));
      }
      if (digest(bytes) !== descriptor.hash) throw Error("corrupt frozen original excerpt");
      sources.set(identity, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    }
    const prepared = prepareSource(unit, sources.get(identity));
    const selected = rangeText(prepared.rows, unit, unverified);
    if (selected === null || !matches(selected, unit, markdownLine, prepared)) continue;
    proofs.set(markdownLine, {
      reason: "verified-original-source",
      nativeCommentsPreserved: true,
      codeIdentityPreserved: true,
      project: target.project,
      provenanceKind: local ? "local" : "git",
      ...(local ? { treeDigest: snapshot.treeDigest } : {}),
      snapshot: snapshotHash,
      source: target.source,
      range: unit.lines,
      sourceHash: prepared.hash,
    });
  }
  if (commentFailures.length) {
    if (onCommentIntegrity) onCommentIntegrity(commentFailures);
    else {
      const errors = commentFailures.map((item) =>
        Object.assign(
          Error(
            "原生注释丢失、合并或归属变化：" +
              item.source +
              " " +
              item.range +
              "；" +
              item.missing.map((comment) => "摘抄内行 " + comment.line + ": " + comment.text).join("；"),
          ),
          { evidence: item },
        ),
      );
      throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
    }
  }
  if (recordFacts) onMatchFacts({ version: 1, recipe: matchRecipe, keys: [...currentFacts] });
  onWork?.(work);
  return proofs;
}

// Validated source ranges use nonnegative offsets. Do not copy the potentially
// whole-file gap before discovering that its very first row is not blank.
function onlyBlankRows(rows, start, end) {
  for (let i = start; i < Math.min(end, rows.length); i++) if (rows[i].trim()) return false;
  return true;
}

function exactRangeText(lines, range) {
  const selected = [];
  let last = 0;
  for (const [i, part] of range.split(",").entries()) {
    const match = (i ? /^L?(\d+)(?:-L?(\d+))?$/u : /^L(\d+)(?:-L?(\d+))?$/u).exec(part);
    if (!match) throw Error("source proof requires exact line ranges");
    const first = Number(match[1]),
      end = Number(match[2] ?? match[1]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(end) || first <= last || end < first)
      throw Error("invalid original excerpt range");
    if (end > lines.length)
      throw Object.assign(Error("original excerpt range exceeds frozen source"), {
        code: "SOURCE_RANGE_UNAVAILABLE",
      });
    selected.push(...lines.slice(first - 1, end));
    last = end;
  }
  return selected.join("\n");
}
