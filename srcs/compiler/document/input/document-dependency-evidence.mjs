import path from "node:path";
import { atomicWrite, digest, keyOf } from "../../storage/store.mjs";
import { nodeRecordPath, readNodeRecord, validNodeRecord } from "../../storage/node-records.mjs";
import {
  documentImageKey,
  imageDependencyEvidence,
  validImageDependencyEvidence,
} from "./document-image-dependencies.mjs";
import { documentResourceIdentity } from "../document-task-identity.mjs";

const recipe = (document, producer) => ({
  parameters: {
    path: document.documentPath ?? document.sourcePath,
    pipeline: document.pipeline ?? "document",
  },
  dependencies: [producer, document.hash],
});
const nodeKey = (kind, { parameters, dependencies }) =>
  keyOf("compiler-node/v1", kind, 1, parameters, dependencies);

async function readEvidence(store, kind, document, producer, valid) {
  const key = nodeKey(kind, recipe(document, producer));
  try {
    const record = await readNodeRecord(store.root, key);
    if (!validNodeRecord(record, key)) return null;
    const bytes = await store.get(record.result);
    if (!bytes) return null;
    const evidence = JSON.parse(bytes);
    return valid(document, producer, evidence) ? evidence : null;
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export const validDocumentFrontendEvidence = (document, core, evidence) =>
  Boolean(core) &&
  evidence?.version === 1 &&
  evidence.sourceHash === document.hash &&
  evidence.core === core &&
  Array.isArray(evidence.dialects) &&
  evidence.dialects.every((name) => typeof name === "string");

/** The accepted syntax inventory is independent of selected implementations
 * and publication destinations. Keep it in the existing compiler CAS so a new
 * output can locate the precise model recipe after an unrelated DSL edit.
 * Image discovery retains its separate, selected-producer identity. */
export async function readDocumentFrontendEvidence(store, document, core) {
  if (!core) return null;
  return readEvidence(store, "document-frontend-dependencies", document, core, validDocumentFrontendEvidence);
}

export async function rememberDocumentFrontendEvidence(session, document, core, evidence) {
  if (!validDocumentFrontendEvidence(document, core, evidence)) return;
  const input = recipe(document, core);
  await session.node(
    "document-frontend-dependencies",
    1,
    input.parameters,
    input.dependencies,
    () => evidence,
    {
      verify: (value) => validDocumentFrontendEvidence(document, core, value),
    },
  );
}

/** Image discovery belongs to the compiler store, not an output receipt. Its
 * paths are relative to the logical document; current captured bytes remain
 * separate inputs and must be re-evaluated by documentImageKey at admission. */
export async function readDocumentImageEvidence(store, document, frontKey) {
  return readEvidence(store, "document-image-dependencies", document, frontKey, validImageDependencyEvidence);
}

export async function rememberDocumentImageEvidence(
  session,
  document,
  frontKey,
  paths,
  { compiled, parameters, dependencies, assetBytes } = {},
) {
  const evidence = imageDependencyEvidence(document, frontKey, paths);
  if (!validImageDependencyEvidence(document, frontKey, evidence)) return;
  const input = recipe(document, frontKey);
  await session.node("document-image-dependencies", 1, input.parameters, input.dependencies, () => evidence, {
    verify: (value) => validImageDependencyEvidence(document, frontKey, value),
  });
  // A first compile used the conservative implementations/image inventory.
  // Publish its precise node receipt without copying the artifact. Both the
  // dialect list and image whitelist belong to that successful invocation;
  // uncaptured image bytes retain the original inventory dependency.
  if (!compiled || !parameters || !dependencies) return;
  const refined = [...dependencies];
  refined[0] = frontKey;
  if (assetBytes) {
    const hashes = new Map();
    for (const name of paths) {
      const file = path.resolve(path.dirname(document.sourcePath), name);
      if (!Object.hasOwn(assetBytes, file)) break;
      hashes.set(file, digest(Buffer.from(assetBytes[file], "base64")));
    }
    if (hashes.size === paths.length)
      refined[2] = documentResourceIdentity(
        document,
        documentImageKey(document, evidence, { frontKey, hashes }),
      );
  }
  if (refined[0] === dependencies[0] && refined[2] === dependencies[2]) return;
  const key = keyOf("compiler-node/v1", "document", 4, parameters, refined);
  await atomicWrite(
    nodeRecordPath(session.root, key),
    JSON.stringify({ version: 1, key, result: compiled.digest }),
  );
  compiled.key = key;
  return true;
}
