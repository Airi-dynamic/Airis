export async function readReleaseVersion(url?: string, fallback?: string): Promise<string | null> {
  if (!/^https?:$/u.test(location.protocol)) return null;
  for (const candidate of new Set([url, fallback])) {
    if (!candidate) continue;
    try {
      const response = await fetch(candidate, { cache: "no-cache" });
      if (!response.ok) continue;
      const version = (await response.json())?.version;
      if (
        typeof version === "string" &&
        version !== "0.0" &&
        /^\d+\.\d+(?:\.(?:\d{4}-\d{2}-\d{2}-\d{4}|\d+))?$/u.test(version)
      )
        return version;
    } catch {
      // An older collection can still resolve its version from the site release.
    }
  }
  return null;
}

export async function showReleaseVersion(refresh = false): Promise<void> {
  const slot = document.getElementById("tb-version");
  if (!slot) return;
  const boot = (window as Window & { __airiBootRelease?: Promise<string | { version?: unknown } | null> })
    .__airiBootRelease;
  const release = await (!refresh && boot
    ? boot
    : readReleaseVersion(slot.dataset.releaseUrl, slot.dataset.releaseFallbackUrl));
  // Earlier pages leave the full release receipt in the boot promise.
  const version = typeof release === "string" ? release : release?.version;
  if (typeof version === "string" && version && slot.isConnected) slot.textContent = version;
}
