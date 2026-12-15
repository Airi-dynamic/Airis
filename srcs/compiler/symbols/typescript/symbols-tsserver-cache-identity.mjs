import { keyOf } from "../../storage/content-identity.mjs";
/** Raw tsserver answers depend on service inputs and transport, not the
 * adapter/parser/normalizer, traversal budget, display, or theme. Requests
 * retain their own command/coordinate/arguments keys in file checkpoints. */
export function tsServerPositionCacheIdentity({
  toolDigest,
  transportSha256,
  dependencies,
  configFile,
  configInputs,
  inferredOptions,
  projects,
}) {
  for (const value of [toolDigest, transportSha256])
    if (!/^[a-f0-9]{64}$/u.test(value ?? "")) throw Error("frozen tsserver tool/transport identity required");
  // Heap sizing and fatal-error reporting leave successful responses and their framing unchanged.
  const queryTransport =
    transportSha256 === "965d3431f014352c5deca3454c4e7d797b785d45a2169d8c93ad84a92cdbd64d"
      ? "846928e4ad5208e8a0d8f0dd5b3c43a42b24885c0e43b9ec37bf60743d0c024d"
      : transportSha256;
  const ordered = (rows) => [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return keyOf(
    "tsserver-raw-queries/2",
    toolDigest,
    queryTransport,
    ordered(dependencies),
    configFile,
    ordered(configInputs),
    inferredOptions,
    ordered(projects),
  );
}
