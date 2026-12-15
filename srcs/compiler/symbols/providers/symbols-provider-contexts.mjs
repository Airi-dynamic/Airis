/** One interpretation of provider inheritance for collection and verification.
 * Context expansion is pure: it never prepares a workspace or starts a service. */
import { relativePath } from "../symbols-contract.mjs";

const record = (value) => value && typeof value === "object" && !Array.isArray(value);
export function resolveProviderVariant(provider, platform) {
  if (!record(provider)) throw Error("invalid semantic provider");
  if (provider.variants === undefined) return provider;
  if (provider.backend !== "go" || !record(provider.variants) || Object.keys(provider.variants).length < 2)
    throw Error("semantic variants require at least two explicit Go build contexts");
  const { variants, ...base } = provider,
    choice = variants[platform];
  if (!/^[a-z][a-z0-9-]*$/u.test(platform) || !record(choice))
    throw Error("invalid semantic build variant: " + platform);
  const effective = { ...base, ...choice, environment: { ...base.environment, ...choice.environment } };
  if (
    effective.backend !== provider.backend ||
    effective.environment.GOOS !== platform ||
    typeof effective.environment.GOARCH !== "string" ||
    !effective.environment.GOARCH
  )
    throw Error("semantic variant must preserve its language and declare its exact platform");
  return effective;
}

export function providerVariantName(configuration, provider, platform) {
  if (configuration.goContextMode === undefined) return platform;
  const independent = configuration.goContextMode === "independent-module-platform";
  if (configuration.goContextMode !== "module-platform" && !independent)
    throw Error("invalid Go module context mode");
  if (independent && platform === configuration.goDefaultPlatform) return "base";
  const module = provider.module ?? ".";
  if (module !== ".") relativePath(module, "Go module path");
  const slug = module === "." ? "root" : module.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
  if (!/^[a-z][a-z0-9-]*$/u.test(slug)) throw Error("unsafe Go module context name");
  return platform + "-" + slug;
}

export function expandProviderContexts(configuration) {
  const contexts = [];
  for (const key of ["providers", "partialProviders"]) {
    const providers = configuration[key] ?? [];
    if (!Array.isArray(providers)) throw Error("semantic providers must be an array");
    for (const [index, provider] of providers.entries()) {
      if (!record(provider) || typeof provider.backend !== "string") throw Error("invalid semantic provider");
      if (provider.variants === undefined) {
        const independent = configuration.goContextMode === "independent-module-platform";
        contexts.push({
          key,
          index,
          variant: independent ? "base" : null,
          platform: independent && provider.backend === "go" ? provider.environment?.GOOS : null,
          provider,
        });
        continue;
      }
      if (!record(provider.variants) || Object.keys(provider.variants).length < 2)
        throw Error("semantic variants require at least two explicit build contexts");
      for (const platform of Object.keys(provider.variants).sort()) {
        const effective = resolveProviderVariant(provider, platform);
        contexts.push({
          key,
          index,
          platform,
          variant: providerVariantName(configuration, effective, platform),
          provider: effective,
        });
      }
    }
  }
  return contexts;
}
