/** Pure budget calculation, shared by compiler orchestration and standalone
 * execution helpers. Host detection and task scheduling do not belong here. */
import { PROFILE_NAMES, validateResources } from "./resource-config.mjs";
const GiB = 2 ** 30;
const defaults = {
  memory: { memoryShare: 0.25, memoryGiB: 16, cpuShare: 0.5 },
  balanced: { memoryShare: 0.4, memoryGiB: 32, cpuShare: 0.75 },
  speed: { memoryShare: 1, memoryGiB: Number.MAX_SAFE_INTEGER / GiB, cpuShare: 1 },
};
export function autoProfile() {
  return "speed";
}
export function planResources(config, override, hardware) {
  const errors = validateResources(config);
  if (errors.length) throw Error(errors.join("; "));
  const automatic =
    (!override || override === "auto") && (override === "auto" || config?.policy !== "manual");
  const profile =
    override && override !== "auto"
      ? override
      : override === "auto"
        ? autoProfile()
        : config?.policy === "manual"
          ? config.defaultProfile
          : autoProfile();
  if (!PROFILE_NAMES.includes(profile)) throw Error(`unknown resource profile: ${profile}`);
  const p = { ...defaults[profile], ...config?.profiles?.[profile] };
  // Auto describes a scheduling envelope, not allocated memory. Admission
  // uses actual working sets and live host headroom; do not discard cores or
  // memory just because a nominal 64 GB host reports fewer than 64 GiB.
  const memoryBytes = automatic
    ? hardware.memoryBytes
    : Math.floor(Math.min(p.memoryGiB * GiB, hardware.memoryBytes * p.memoryShare));
  const workers = Math.max(
    1,
    Math.min(
      hardware.cpu,
      automatic
        ? hardware.cpu - 1
        : profile === "speed"
          ? Math.floor((hardware.cpu - 1) * p.cpuShare)
          : Math.floor(hardware.physical * p.cpuShare),
    ),
  );
  return {
    profile,
    workers,
    memoryBytes,
    retainedWorkerBytes: Math.min(
      { memory: 128, balanced: 256, speed: 512 }[profile] * 2 ** 20,
      Math.floor(memoryBytes / workers),
    ),
    // Cache producers may form accepted state inside an admitted task. The
    // idle worker ledger later measures and selects that state; eligibility
    // is not a fraction of a temporary host grant.
    retainedLargeWorkerBytes: memoryBytes,
    io: Math.max(1, Math.min(1024, hardware.cpu * 2)),
    compression: Math.max(1, automatic ? workers : Math.min(8, workers)),
    hardware,
  };
}
export function resourceConfiguration(profile, hardware, previous) {
  if (!["auto", ...PROFILE_NAMES].includes(profile)) throw Error(`unknown resource profile: ${profile}`);
  return {
    version: 1,
    policy: profile === "auto" ? "auto" : "manual",
    defaultProfile: profile === "auto" ? autoProfile() : profile,
    profiles: Object.fromEntries(
      PROFILE_NAMES.map((name) => [name, { ...defaults[name], ...previous?.profiles?.[name] }]),
    ),
    detected: hardware,
  };
}
