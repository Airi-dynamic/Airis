import { DEFAULTS } from "../reader/preferences/defaults";
import { formatRangeValue, syncRangeControl, snapRangeValue } from "../code/range-controls";
import { SHORTCUTS, matches } from "../reader/shortcuts";
import { onReaderPreferencesResume } from "../reader/preferences/reader-preferences-resume";
import { $, LS, lsGet, lsSet, isShortcutEditingTarget, consumePageShortcut } from "../util";

const keys = {
  preferredEnabled: LS.reticle,
  autoTarget: LS.reticleAuto,
  followLine: LS.reticleFollowLine,
  beaconsEnabled: "airi-cv-beacons",
  sight: LS.reticleSight,
  linkOpacityPercent: LS.reticleLinkOpacity,
  motionSpeedPercent: LS.reticleMotionSpeed,
};
const rc = DEFAULTS.reticleBehavior;

// Startup and BFCache resume must interpret the same snapshot identically.
function read(get: (key: string) => string | null | undefined) {
  const flag = (key: string, fallback = true) => {
    const value = get(key);
    return value == null ? fallback : value !== "0";
  };
  const percent = (key: string, range: Parameters<typeof snapRangeValue>[1], fallback: number) => {
    const value = Number.parseFloat(get(key) ?? "");
    return Number.isFinite(value) ? snapRangeValue(value, range) : fallback;
  };
  const saved = get(keys.sight);
  const sight: "cross" | "dot" =
    saved === "dot" || saved === "cross" ? saved : DEFAULTS.reticleSight === "dot" ? "dot" : "cross";
  return {
    preferredEnabled: flag(keys.preferredEnabled, DEFAULTS.reticle),
    autoTarget: flag(keys.autoTarget, DEFAULTS.reticleAuto),
    followLine: flag(keys.followLine),
    beaconsEnabled: flag(keys.beaconsEnabled),
    sight,
    linkOpacityPercent: percent(keys.linkOpacityPercent, rc.opacityRange, DEFAULTS.reticleLinkOpacity),
    motionSpeedPercent: percent(keys.motionSpeedPercent, rc.speedRange, DEFAULTS.reticleMotionSpeed),
  };
}

type Preferences = ReturnType<typeof read>;

export function createReticlePreferences(
  box: HTMLElement,
  links: SVGSVGElement | null,
  cvLayer: HTMLElement,
  onChange: (previous: Readonly<Preferences>) => void,
) {
  const values = read(lsGet);
  const toggle = $("btn-reticle") as HTMLButtonElement | null;
  const autoToggle = $("btn-reticle-auto") as HTMLButtonElement | null;
  const autoStatus = $("reticle-auto-status");
  const beaconToggle = $("btn-reticle-beacons");
  const followLineToggle = $("btn-reticle-follow-line");
  const sightCross = $("btn-reticle-sight-cross") as HTMLButtonElement | null;
  const sightDot = $("btn-reticle-sight-dot") as HTMLButtonElement | null;
  const linkOpacity = $("reticle-link-opacity") as HTMLInputElement | null;
  const linkOpacityValue = $("reticle-link-opacity-value") as HTMLOutputElement | null;
  const motionSpeed = $("reticle-motion-speed") as HTMLInputElement | null;
  const motionSpeedValue = $("reticle-motion-speed-value") as HTMLOutputElement | null;

  function render(enabled: boolean) {
    const {
      preferredEnabled,
      autoTarget,
      followLine,
      beaconsEnabled,
      sight,
      linkOpacityPercent,
      motionSpeedPercent,
    } = values;
    toggle?.classList.toggle("on", preferredEnabled);
    toggle?.setAttribute("aria-pressed", String(preferredEnabled));
    toggle?.setAttribute("title", preferredEnabled ? "关闭 CV 识别框" : "开启 CV 识别框");
    toggle?.closest(".tb-cv")?.classList.toggle("cv-off", !preferredEnabled);
    autoToggle?.setAttribute("aria-pressed", String(autoTarget));
    followLineToggle?.setAttribute("aria-pressed", String(followLine));
    beaconToggle?.setAttribute("aria-pressed", String(beaconsEnabled));
    links?.toggleAttribute("data-beacons-off", !beaconsEnabled);
    box.toggleAttribute("data-beacons-off", !beaconsEnabled);
    cvLayer.toggleAttribute("data-beacons-active", enabled && beaconsEnabled);
    if (autoStatus) autoStatus.textContent = autoTarget ? "开启" : "关闭";
    box.dataset.sight = sight;
    sightCross?.setAttribute("aria-pressed", String(sight === "cross"));
    sightDot?.setAttribute("aria-pressed", String(sight === "dot"));
    links?.style.setProperty("--reticle-link-opacity", String(linkOpacityPercent / 100));
    box.style.setProperty("--reticle-link-opacity", String(linkOpacityPercent / 100));
    if (linkOpacity) linkOpacity.value = String(linkOpacityPercent);
    syncRangeControl(linkOpacity);
    if (linkOpacityValue) linkOpacityValue.textContent = `${formatRangeValue(linkOpacityPercent)}%`;
    if (motionSpeed) motionSpeed.value = String(motionSpeedPercent);
    syncRangeControl(motionSpeed);
    if (motionSpeedValue) motionSpeedValue.textContent = `${formatRangeValue(motionSpeedPercent)}%`;
  }

  function set<K extends keyof Preferences>(key: K, value: Preferences[K]) {
    const previous = { ...values };
    values[key] = value;
    lsSet(keys[key], typeof value === "boolean" ? (value ? "1" : "0") : String(value));
    onChange(previous);
  }
  const toggleEnabled = () => set("preferredEnabled", !values.preferredEnabled);
  const toggleAutoTarget = () => set("autoTarget", !values.autoTarget);
  const setSight = (sight: Preferences["sight"]) => set("sight", sight);
  toggle?.addEventListener("click", toggleEnabled);
  autoToggle?.addEventListener("click", toggleAutoTarget);
  followLineToggle?.addEventListener("click", () => set("followLine", !values.followLine));
  beaconToggle?.addEventListener("click", () => set("beaconsEnabled", !values.beaconsEnabled));
  sightCross?.addEventListener("click", () => setSight("cross"));
  sightDot?.addEventListener("click", () => setSight("dot"));
  linkOpacity?.addEventListener("input", () =>
    set("linkOpacityPercent", snapRangeValue(linkOpacity.valueAsNumber, rc.opacityRange)),
  );
  motionSpeed?.addEventListener("input", () =>
    set("motionSpeedPercent", snapRangeValue(motionSpeed.valueAsNumber, rc.speedRange)),
  );
  onReaderPreferencesResume(Object.values(keys), (saved) => {
    const previous = { ...values };
    Object.assign(
      values,
      read((key) => saved.get(key)),
    );
    onChange(previous);
  });
  addEventListener(
    "keydown",
    (e) => {
      const shortcut = [SHORTCUTS.toggleAutoLock, SHORTCUTS.toggleReticle, SHORTCUTS.toggleSight].find(
        (candidate) => matches(candidate, e),
      );
      if (!shortcut || (isShortcutEditingTarget(e.target) && !shortcut.always)) return;
      if (shortcut === SHORTCUTS.toggleAutoLock) toggleAutoTarget();
      else if (shortcut === SHORTCUTS.toggleReticle) toggleEnabled();
      else setSight(values.sight === "cross" ? "dot" : "cross");
      consumePageShortcut(e);
    },
    { capture: true },
  );

  return { values: values as Readonly<Preferences>, render };
}
