/** Framework defaults; author choices are merged without copying these into project.yaml. */
import { documentIdentity } from "../../src/shared/wire/document-identity.mjs";
const defaults = {
  audits: {
    coverage: {
      comparison: {
        allowAppendedComments: true,
        allowExtraCommentLines: true,
        ignoreIndentation: true,
        ignoreTrailingWhitespace: true,
        preserveSourceComments: true,
      },
      externalSourcePrefixes: [],
      ignoreDirectories: [".git", "node_modules"],
      maxGlobExpansions: 1024,
      nonSourceLanguages: ["text"],
      omissionTokens: ["...", "…", "……"],
      report: {
        bridgeBlankLines: true,
        contextsPerRow: 10,
        rangesPerRow: 10,
        summaryIssueLimit: 8,
      },
    },
    excludeDefault: [],
    themes: ["light", "dark"],
    viewports: ["390x844", "1280x900"],
  },
  build: {
    env: {
      cacheScope: "AIRI_DOC_CACHE_SCOPE",
      canonicalSourceRoot: "AIRI_DOC_CANONICAL_SOURCE_ROOT",
      clientArtifactDir: "AIRI_DOC_CLIENT_ARTIFACT_DIR",
      dslValidationCache: "AIRI_DOC_DSL_VALIDATION_CACHE",
      pipelineFingerprint: "AIRI_DOC_PIPELINE_FINGERPRINT",
      renderHermetic: "AIRI_DOC_RENDER_HERMETIC",
      renderProbeLog: "AIRI_DOC_RENDER_PROBE_LOG",
      renderTelemetryDisabled: "ASTRO_TELEMETRY_DISABLED",
      searchIndexCache: "AIRI_DOC_SEARCH_INDEX_CACHE",
      searchIndexFingerprint: "AIRI_DOC_SEARCH_INDEX_FINGERPRINT",
      sourceManifest: "AIRI_DOC_SOURCE_MANIFEST",
      sourceRoot: "AIRI_DOC_SOURCE_ROOT",
    },
    performance: {
      searchPackMaxBytes: 524288,
      searchPackTargetBytes: 262144,
    },
    resources: {
      version: 1,
      policy: "auto",
      defaultProfile: "speed",
      profiles: {
        memory: {
          memoryShare: 0.25,
          memoryGiB: 16,
          cpuShare: 0.5,
        },
        balanced: {
          memoryShare: 0.4,
          memoryGiB: 32,
          cpuShare: 0.75,
        },
        speed: {
          memoryShare: 1,
          memoryGiB: Number.MAX_SAFE_INTEGER / 2 ** 30,
          cpuShare: 1,
        },
      },
    },
  },
  collections: {
    commitAbbrevLen: 8,
    defaultBranch: "master",
    excludeDefault: [],
  },
  counts: {
    excluded: ["PROJECTS", "assets", "licenses"],
    roots: ["srcs", "make"],
  },
  formats: {
    cppComments: {
      gap: 4,
      maxColumn: 100,
      verboseCommentWidth: 48,
      verboseGap: 8,
    },
  },
  s3: {
    cacheControl: "no-cache, max-age=0",
    credentials: {
      accessKeyEnvVars: ["AWS_ACCESS_KEY_ID", "S3_AK"],
      file: ".s3env",
      secretKeyEnvVars: ["AWS_SECRET_ACCESS_KEY", "S3_SK"],
    },
    region: "us-east-1",
    signatureVersion: "s3v4",
  },
  site: {
    showCredit: true,
    externalHeaderPrefixes: [],
    mapDelivery: "live",
    assets: {
      dir: "assets",
      logo: "logo.png",
      mascot: "mascot.webp",
    },
    astroAssetsDir: "_astro",
    cacheBudgetBytes: 68719476736,
    cacheIdleMaxDays: 7,
    cacheDir: {
      check: "srcs/node_modules/.astro-check",
      dev: "srcs/node_modules/.astro-dev",
      prod: "srcs/node_modules/.astro",
    },
    clientArtifacts: {
      app: "app.iife.js",
      diagram: "diagram.iife.js",
      dir: ".cache/site/client-artifacts/current",
      portal: "portal.iife.js",
    },
    defaultTheme: "dark",
    indexFile: "full-text-index.json",
    publish: {
      portal: true,
      preservePrefixes: [],
    },
    releaseFile: "version.json",
    sourceDigestMeta: "airi-doc-source-sha256",
    sourceManifestFile: ".airi-doc-source-manifest.json",
    targetNode: "node18",
    themeStorageKey: "airi-theme",
  },
};
defaults.site.portal = { output: "index.html" };
const merge = (base, value) => {
  if (!base || typeof base !== "object" || Array.isArray(base))
    return value === undefined ? structuredClone(base) : value;
  const result = structuredClone(base);
  for (const [key, item] of Object.entries(value ?? {}))
    result[key] = Object.hasOwn(base, key) ? merge(base[key], item) : item;
  return result;
};
/** Cache maintenance also serves older checkouts whose portal metadata differs. */
export function mergeCacheDefaults(authored, bootstrap) {
  const site = { ...defaults.site, ...authored.site, ...bootstrap.site };
  return Object.fromEntries(
    ["buildCacheDir", "distRoot", "cacheBudgetBytes", "cacheIdleMaxDays"].map((key) => [key, site[key]]),
  );
}
export function mergeCountDefaults(authored, bootstrap) {
  const { srcRoot } = { ...authored.site, ...bootstrap.site };
  return {
    counts: merge(defaults.counts, authored.counts),
    site: { srcRoot },
  };
}
export function mergeProjectDefaults(authored, bootstrap) {
  const value = merge(defaults, authored);
  value.build.nodeVersion = bootstrap.nodeVersion;
  Object.assign(value.site, bootstrap.site);
  if (value.site.portal.intro) {
    value.site.portal.intro.output ??= "intro.html";
    value.site.portal.intro.title = documentIdentity(value.site.portal.intro.source).title;
  }
  return value;
}
