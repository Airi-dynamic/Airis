/** Version-specific native service contract, not a generic error waiver. */
import { CLANGD_FILE_SESSION_POLICY } from "./symbols-clangd-file-session.mjs";
export const CLANGD_READER_SESSION_POLICY = "isolated-native-reader/1";
export const CLANGD17_READER_PROTOCOL_PROOF =
  "0220290f69f1898b0f82e28a755db1c55225716009d44caf52810f8784065186";
export const CLANGD17_SOURCE_RECIPE_SHA256 =
  "355f14de6eefa40034bf88d96675a461ff7a1b69c65ab79aa8db3ac3e3fca01c";
export const CLANGD17_FROZEN_VARIANT = "deterministic-ties-reader-callsite-safety-frozen.2";
const originalRecipe = "e0650f7d4af2bac733a9a875677dfdc5503b7c831229655da756a4b4ed2954a7";
// Each pair has its own source/build witness and actual native controls.
// Keeping an old accepted index readable does not qualify another executable.
const nativeBuilds = new Map([
  [
    "02b2db23d7ed4ae2d73a8662d8ce0633e4bb352f4289e44f4b5953d12c83f8c7",
    "39ed10b1f8164adb43107a4980c6bf23a618aefbe80920bd0fe6577e33f858b0",
  ],
  [
    "e9f03433d431c6ea6a905fd9f0a2321323edf937b0235c00fcb5c1e355d74e54",
    "e0d9e9e7ef68a1e71d1b11d7575c6071c23e6dbb23f0f40d5132d44f4bccdf28",
  ],
  [
    "9320320bfd1e4b620aa0bdd3b4ef06a90c8c6c4bf3419968648cc286ba19f2a9",
    "fd8b8273be8b3db4204972da09e8530d9a3027ed4686c80ae22d306dbf58a7d4",
  ],
]);
function builtFrom(config, recipe) {
  const build = config.nativeToolchain?.sourceBuild;
  return (
    build?.schema === "host-tool-source-build/1" &&
    build.recipeSha256 === recipe &&
    build.version === "17.0.3" &&
    /^[a-f0-9]{64}$/u.test(build.binarySha256 ?? "") &&
    build.binarySha256 === config.sha256 &&
    build.buildIdentity === config.nativeToolchain.buildIdentity
  );
}

export function frozenClangdSession(config) {
  return (
    config.toolVersion === "17.0.3" &&
    config.querySessionPolicy === CLANGD_FILE_SESSION_POLICY &&
    config.queryBarrierPolicy === "synchronous-native-index/1" &&
    ((config.nativeToolchain?.variant === CLANGD17_FROZEN_VARIANT &&
      builtFrom(config, CLANGD17_SOURCE_RECIPE_SHA256)) ||
      (config.nativeToolchain?.variant === "deterministic-ties-reader-callsite-safety-frozen.1" &&
        builtFrom(config, "25652878487fd862c15970163195d751cca4bde691cc49f284aaa73fe4116e10")))
  );
}

export function isolatedClangdReaderContract(config) {
  const original =
    config.nativeToolchain?.variant === "deterministic-ties-reader-callsite-safety.1" &&
    (builtFrom(config, originalRecipe) ||
      (nativeBuilds.has(config.sha256) &&
        config.nativeToolchain.buildIdentity === nativeBuilds.get(config.sha256)));
  if (
    config.readerSessionPolicy !== CLANGD_READER_SESSION_POLICY ||
    config.querySessionPolicy !== CLANGD_FILE_SESSION_POLICY ||
    config.queryBarrierPolicy !== "synchronous-native-index/1" ||
    config.toolVersion !== "17.0.3" ||
    !(original || frozenClangdSession(config))
  )
    throw Error("isolated clangd reader requires its exact verified native service contract");
  return {
    policy: CLANGD_READER_SESSION_POLICY,
    protocolProof: CLANGD17_READER_PROTOCOL_PROOF,
    upstreamSources: {
      version: "llvmorg-17.0.3",
      server: "af38045cdf933b6dd610dae8d63e08fa333240c49e266c567550c5f7190bc0e7",
      xrefs: "3f48a8119eb04cede3364f926e8d2e52f3f4cd6f01ac6c61d74259a83f1e7e4c",
    },
    hierarchyTraversalPolicy: "within-main-file-lease/1",
    hierarchyRangePolicy: "clangd17-index-identifier-range/1",
    hierarchyIdentityPolicy: "clangd17-issued-origin-data/1",
    hierarchyContinuationPolicy: "own-file-native-witness/1",
    hierarchyMethodSupport: {
      "callHierarchy/outgoingCalls": {
        status: "unsupported",
        reason: "clangd17-native-handler-not-implemented",
        evidence: CLANGD17_READER_PROTOCOL_PROOF,
      },
    },
    hierarchyMethodCoverage: {
      "callHierarchy/incomingCalls": {
        complete: false,
        coverage: "clangd17-same-file-index-projection/1",
        reason: "native-index-container-file-projection",
        evidence: CLANGD17_READER_PROTOCOL_PROOF,
      },
    },
  };
}
