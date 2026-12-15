import { DEFAULTS } from "./defaults";
import { $, lsGet, lsSet } from "../../util";
import { formatRangeValue, syncRangeControl, snapRangeValue } from "../../code/range-controls";
import { onReaderPreferencesResume } from "./reader-preferences-resume";

/** Concentration is independent of the existing visibility switch. */
export function initMascotOpacity() {
  const key = "airi-mascot-opacity";
  const input = $<HTMLInputElement>("mascot-opacity");
  const output = $("mascot-opacity-value");
  const saved = lsGet(key);
  const range = DEFAULTS.mascotOpacityRange;
  const apply = (value: number) => {
    const percent = snapRangeValue(value, range);
    document.documentElement.style.setProperty("--mascot-opacity", String(percent / 100));
    if (input) input.value = String(percent);
    syncRangeControl(input);
    if (output) output.textContent = `${formatRangeValue(percent)}%`;
    return percent;
  };
  apply(saved !== null && Number.isFinite(Number(saved)) ? Number(saved) : DEFAULTS.mascotOpacity);
  input?.addEventListener("input", () => lsSet(key, String(apply(Number(input.value)))));
  onReaderPreferencesResume([key], (values) => {
    const value = values.get(key);
    apply(value !== null && Number.isFinite(Number(value)) ? Number(value) : DEFAULTS.mascotOpacity);
  });
}
