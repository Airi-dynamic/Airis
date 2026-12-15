/** Source/output comparison without project discovery or filesystem policy. */
import { sourceManifestEntry } from "../source/metadata/source-manifest-value.mjs";
import { renderedContentEvidence } from "../../render/content/rendered-content-evidence.mjs";

export function inspectRenderedContent(
  id,
  sourceOrManifestEntry,
  html,
  { sourceDigestMeta, contentEvidence },
) {
  if (sourceDigestMeta === undefined) throw TypeError("source inspection requires captured meta name");
  const SOURCE_DIGEST_RE = new RegExp(
    `<meta\\s+name=["']${sourceDigestMeta}["']\\s+content=["']([a-f0-9]{64})["']\\s*\\/?\\s*>`,
    "i",
  );
  const failures = [];
  const expected =
    typeof sourceOrManifestEntry === "string"
      ? sourceManifestEntry(sourceOrManifestEntry)
      : sourceOrManifestEntry;
  const expectedDigest = expected.sha256;
  const renderedDigest = SOURCE_DIGEST_RE.exec(html)?.[1] ?? null;
  if (renderedDigest === null) failures.push("HTML 缺少实际渲染正文的 SHA-256");
  else if (renderedDigest !== expectedDigest) {
    failures.push(`正文摘要不一致（source=${expectedDigest}, rendered=${renderedDigest}）`);
  }
  const sourceContexts = expected.sourceContexts ?? expected.contextFences;
  const evidence = contentEvidence ?? renderedContentEvidence(html);
  if (
    !Number.isSafeInteger(evidence.contexts) ||
    evidence.contexts < 0 ||
    typeof evidence.errors !== "boolean"
  )
    throw Error("invalid rendered content evidence");
  const htmlContexts = evidence.contexts;
  if (htmlContexts !== sourceContexts) {
    failures.push(`代码上下文组件数量不一致（source=${sourceContexts}, html=${htmlContexts}）`);
  }
  if (evidence.errors) failures.push("产物含 custom-block-error 定制语法错误占位块");
  return { id, sourceContexts, htmlContexts, failures };
}
