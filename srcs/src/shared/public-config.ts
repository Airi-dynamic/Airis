import { GENERATED_PUBLIC_CONFIG } from "./public-config.generated.ts";

/** Production bundles substitute the validated YAML value; direct module tests use its generated mirror. */
declare const __AIRI_PUBLIC_CONFIG__: Record<string, any>;
export const PUBLIC_CONFIG: Record<string, any> =
  typeof __AIRI_PUBLIC_CONFIG__ === "undefined" ? GENERATED_PUBLIC_CONFIG : __AIRI_PUBLIC_CONFIG__;
