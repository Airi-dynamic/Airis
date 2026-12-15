import { parseContext } from "../../plugins/sections/context-model.mjs";
import { sourceReferences } from "./source.mjs";

export function contextForDiff(value, model) {
  const bindings = [...value.matchAll(/^(diff|source-ref):\s*(\S+)\s*$/gm)];
  if (bindings.length !== 1 || bindings[0][1] !== (model.mode === "source" ? "source-ref" : "diff"))
    throw new Error("Context 必须唯一绑定对应的 diff 或 source-ref");
  const id = bindings[0][2];
  if (id !== model.id) throw new Error(`context 未绑定 diff ${model.id}`);
  const references = sourceReferences(model);
  if (!references.length) references.push({ path: "file-event", side: "after", start: 0, lines: [] });
  // Historical review reports predate the five-phase authoring contract.
  // Preserve their three recorded phases without inventing external facts;
  // new ordinary documents still require all five phases.
  return parseContext(value, references, { allowLegacyReview: true });
}
