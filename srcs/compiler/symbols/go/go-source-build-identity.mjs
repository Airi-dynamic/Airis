/** Host binaries from the preserved production recipe keep the same Go
 * navigation semantics. Their actual executable hash stays frozen in the
 * runtime asset; a version string alone does not select this contract. */
export const NATIVE12_SOURCE_RECIPE_SHA256 =
  "51df29f848ff4dba1fa8656a9dd2ae3634d9e0cdf383cb2df0ef8a41fd8a43a9";
const UPSTREAM_GO_SOURCE_RECIPE_SHA256 = "36f7c8d1513573711df28c213648fc750ce8eaa68db568273e36f5d75216055b";

export const SNAPSHOT_GO_VERSION = "v0.17.1+docs.snapshot.3";
export const SNAPSHOT_GO_DIRECTORY = ".cache/toolchains/gopls-snapshot-3";
const previousRecipes = new Map([
  ["v0.17.1+docs.snapshot.1", "344951f1be7fb942daf7b149a31926e5e534134b461162bf4b759d856f1d93af"],
  ["v0.17.1+docs.snapshot.2", "708a9e4ddd173162af5c703e15505f4370ea2442b517c4f4ff794682243b80d4"],
]);
export const SNAPSHOT_GO_VERSIONS = Object.freeze([...previousRecipes.keys(), SNAPSHOT_GO_VERSION]);
export const SNAPSHOT_GO_SOURCE_RECIPE_SHA256 =
  "e5e285d1cdd89db638d3d267f16540a6c22aaad7c0534be8a0eaf6d37676c662";

export function reviewedNative12SourceBuild(server) {
  const build = server?.sourceBuild;
  return (
    build?.schema === "host-tool-source-build/1" &&
    build.recipeSha256 === NATIVE12_SOURCE_RECIPE_SHA256 &&
    build.version === "v0.17.1+docs.error-method.12" &&
    build.version === server.version &&
    /^[a-f0-9]{64}$/u.test(build.binarySha256 ?? "") &&
    build.binarySha256 === server.sha256
  );
}

export function reviewedGoSourceBuild(server) {
  if (reviewedNative12SourceBuild(server)) return true;
  const build = server?.sourceBuild;
  return (
    build?.schema === "host-tool-source-build/1" &&
    ((previousRecipes.has(build.version) && build.recipeSha256 === previousRecipes.get(build.version)) ||
      (build.version === "v0.17.1" && build.recipeSha256 === UPSTREAM_GO_SOURCE_RECIPE_SHA256) ||
      (build.version === SNAPSHOT_GO_VERSION && build.recipeSha256 === SNAPSHOT_GO_SOURCE_RECIPE_SHA256)) &&
    server.version === build.version &&
    /^[a-f0-9]{64}$/u.test(build.binarySha256 ?? "") &&
    build.binarySha256 === server.sha256
  );
}
