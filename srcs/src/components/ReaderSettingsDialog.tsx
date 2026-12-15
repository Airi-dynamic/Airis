import type { ReactNode } from "react";
import { DEFAULTS } from "../client/reader/preferences/defaults";
import { SettingsIcon } from "./SettingsIcon";

const layout = DEFAULTS.layout;
export const percent = (value: number) => Math.round(value * 100);

export function Toggle({
  id,
  children,
  pressed,
  title,
  statusId,
  icon,
  controls,
  description,
  stateLabels = ["开启", "关闭"],
  cv = false,
  liveStatus = false,
}: {
  id: string;
  children: ReactNode;
  pressed: boolean;
  title?: string;
  statusId?: string;
  icon?: ReactNode;
  controls?: string;
  description?: string;
  stateLabels?: readonly [on: string, off: string];
  cv?: boolean;
  liveStatus?: boolean;
}) {
  return (
    <button
      id={id}
      className={cv ? "cv-mode-btn" : "display-option-btn"}
      type="button"
      title={title}
      aria-pressed={pressed}
      aria-controls={controls}
      aria-labelledby={id + "-label"}
      aria-describedby={description ? id + "-description" : undefined}
    >
      {icon}
      <span className="reader-setting-label">
        <span id={id + "-label"}>{children}</span>
        {description && (
          <small className="reader-setting-description" id={id + "-description"}>
            {description}
          </small>
        )}
      </span>
      {statusId || liveStatus ? (
        <output className="reader-toggle-state" id={statusId}>
          {stateLabels[pressed ? 0 : 1]}
        </output>
      ) : (
        <span className="reader-toggle-state" aria-hidden="true">
          <span className="reader-toggle-off">{stateLabels[1]}</span>
          <span className="reader-toggle-on">{stateLabels[0]}</span>
        </span>
      )}
    </button>
  );
}

/** Blog uses the same inspection preferences in its single-column panel. */
export function InspectionOptions({ cv = false }: { cv?: boolean }) {
  return (
    <>
      <Toggle id="btn-reticle-tokenize" pressed statusId="reticle-tokenize-status" cv={cv}>
        自动分词
      </Toggle>
      <Toggle
        id="btn-reticle-follow-line"
        pressed
        title="指向或轻点代码行，联动层级图和关联线。关闭后仍可选择括号或弧线。"
        cv={cv}
      >
        代码层级跟随整行
      </Toggle>
      <Toggle id="btn-reticle-beacons" pressed cv={cv}>
        四角轮廓指示灯
      </Toggle>
    </>
  );
}

export function Range({
  id,
  children,
  bounds,
  value,
  unit = "%",
  disabled,
  label,
}: {
  id: string;
  children: ReactNode;
  bounds: { min: number; max: number; step: number };
  value: number;
  unit?: "%" | "px" | " 级";
  disabled?: boolean;
  label?: string;
}) {
  return (
    <label className="display-range-setting" htmlFor={id}>
      <span>{children}</span>
      <span className="display-range-row">
        <input
          id={id}
          aria-label={label}
          type="range"
          min={bounds.min}
          max={bounds.max}
          step={bounds.step}
          defaultValue={value}
          disabled={disabled}
        />
        <output id={id + "-value"} htmlFor={id}>
          {value}
          {unit}
        </output>
      </span>
    </label>
  );
}

export const fontBounds = {
  min: percent(layout.fontScaleRange.min),
  max: percent(layout.fontScaleRange.max),
  step: percent(layout.fontScaleRange.step),
};
export function ReaderSettingsDialog({ children }: { children: ReactNode }) {
  return (
    <div
      className="tb-display-pop"
      id="reader-settings"
      role="dialog"
      aria-labelledby="reader-settings-title"
      hidden
    >
      <header className="reader-settings-header">
        <span className="reader-settings-icon">
          <SettingsIcon />
        </span>
        <h2 id="reader-settings-title">阅读设置</h2>
        <button
          className="tb-btn reader-settings-close"
          data-reader-settings-close
          type="button"
          title="关闭（Esc）"
          aria-label="关闭阅读设置"
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            <path d="m5 5 10 10m0-10L5 15" />
          </svg>
        </button>
      </header>
      <div className="reader-settings-body" data-native-scroll="">
        {children}
      </div>
    </div>
  );
}
