import { canonical, digest } from "../storage/content-identity.mjs";
import { directQueryStore } from "../storage/query/query-store.mjs";
import { createDocumentSyntax, readDocumentSyntax } from "../document/syntax/document-syntax.mjs";
import { parseManifest } from "../../scripts/review/manifest.mjs";
import { analyzeReviewTree } from "../../scripts/review/check.mjs";
import { reviewModelKey } from "../../scripts/review/digest.mjs";
import { parseReviewModel, isReviewModel } from "./review-model.mjs";
import { immutable } from "../kernel/value-runtime.mjs";

const admissions = new WeakMap();
const modelQuery = {
  name: "review.unit-model",
  version: 1,
  async dependencies(context, key) {
    const manifest = await context.input("manifest"),
      unit = await context.input(key);
    if (!manifest.present || !unit.present) throw Error("missing frozen review input");
    return { manifest: manifest.value, ...unit.value };
  },
  compute: parseReviewModel,
  validate: isReviewModel,
};

/** Invocation-owned admission over the same author syntax used by lowering.
 * The opaque token can only be reused for these exact source/path values. */
export async function prepareReviewAdmission(source, file = "report.md", options = {}) {
  options.signal?.throwIfAborted();
  const syntaxInput = options.syntaxInput ?? createDocumentSyntax(source, options);
  const tree = readDocumentSyntax(syntaxInput, source);
  let manifest;
  try {
    manifest = immutable(parseManifest(source, { tree }));
  } catch (error) {
    const report = {
      ok: false,
      manifest: null,
      errors: [{ file, line: error.line ?? 1, message: error.message }],
      models: [],
      files: 0,
      requiredFiles: 0,
      excludedTests: [],
    };
    return admission({
      source,
      file,
      syntaxInput,
      manifest: null,
      models: new Map(),
      report: immutable(report),
    });
  }
  const inputs = new Map([
    ["manifest", { present: true, digest: digest(canonical(manifest)), value: manifest }],
  ]);
  const units = tree.children.filter(
    (node) => node.type === "code" && ["diff", "source"].includes(node.lang) && node.meta,
  );
  const pending = units.map((node) => {
    const key = reviewModelKey(node);
    inputs.set(key, {
      present: true,
      digest: key,
      value: { dialect: node.lang, mode: node.meta.trim().toLowerCase(), body: node.value },
    });
    return [node, key];
  });
  const runtime = options.runtime ?? (await import("../kernel/index.ts")).semanticKernel;
  const counters = {
    reviewAdmissions: 1,
    reviewUnits: units.length,
    reviewQueriesComputed: 0,
    reviewQueriesReused: 0,
  };
  const query = new runtime.QueryRun(
    {
      async read(key) {
        return inputs.get(key) ?? { present: false, digest: "missing:" + key, value: null };
      },
    },
    options.store ?? directQueryStore,
    {
      signal: options.signal,
      trace(event) {
        if (event.event === "computed") counters.reviewQueriesComputed++;
        if (event.event === "reused") counters.reviewQueriesReused++;
        options.onQuery?.(event);
      },
    },
  );
  const results = new Map();
  for (const [, key] of pending) {
    if (results.has(key)) continue;
    try {
      results.set(key, { model: await query.get(modelQuery, key) });
    } catch (error) {
      if (error.code !== "REVIEW_MODEL_INVALID") throw error;
      results.set(key, { error });
    }
  }
  const models = new Map();
  const report = analyzeReviewTree(tree, manifest, file, {
    modelFor(node) {
      const result = results.get(reviewModelKey(node));
      if (!result) throw Error("review unit changed during admission");
      if (result.error) throw result.error;
      return result.model;
    },
    onModel: (node, model) => models.set(reviewModelKey(node), runtime.immutable(model)),
  });
  options.signal?.throwIfAborted();
  options.onWork?.(counters);
  return admission({ source, file, syntaxInput, manifest, models, report: runtime.immutable(report) });
}
function admission(value) {
  const token = Object.freeze({ report: value.report });
  admissions.set(token, value);
  return token;
}
export function readReviewAdmission(token, source, file = "report.md") {
  const value = admissions.get(token);
  if (!value || value.source !== source || value.file !== file)
    throw Error("review admission does not match author input");
  readDocumentSyntax(value.syntaxInput, source);
  return { ...value, models: new Map(value.models) };
}
