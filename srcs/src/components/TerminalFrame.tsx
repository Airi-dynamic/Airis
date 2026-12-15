import type { ReactNode } from "react";
import themeNotices from "../shared/terminal/terminal-theme-notices.json";
import {
  terminalThemeNames,
  type TerminalTheme,
  terminalThemeCSS,
  terminalPreferencesScript,
} from "../shared/terminal/terminal-themes";
import { PORTAL_BRAND_ART } from "../portal-brand";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";

export interface TerminalMetric {
  label: string;
  value: ReactNode;
  className?: string;
}

interface TerminalFrameProps {
  id: string;
  label: string;
  channel: ReactNode;
  metrics: TerminalMetric[];
  children: ReactNode;
  footer: ReactNode;
  className?: string;
  outputId?: string;
  scrollId?: string;
  outputLabel?: string;
  preferencesKey?: string;
  themes?: readonly TerminalTheme[];
}

/** Keep the scoped rules outside a transient dialog. Removing a stylesheet
 * after the fade invalidates style throughout the newly visible article. */
export function TerminalThemeSheet({ id }: { id: string }) {
  return <style dangerouslySetInnerHTML={{ __html: terminalThemeCSS(`#${id}`) }} />;
}

/**
 * docs-cli 与文档装载器共用的终端机箱。
 *
 * 这里仅定义稳定的三段式结构：状态栏、可滚动输出和底部命令行。
 * 命令行为与装载遥测分别留给各自客户端，避免为了视觉一致复制 DOM。
 */
export function TerminalFrame({
  id,
  label,
  channel,
  metrics,
  children,
  footer,
  className = "",
  outputId,
  scrollId,
  outputLabel = "Terminal output",
  preferencesKey,
  themes = terminalThemeNames,
}: TerminalFrameProps) {
  return (
    <>
      <section
        className={`terminal-frame ${className}`.trim()}
        id={id}
        data-terminal-theme={themes[0]}
        aria-label={label}
      >
        <header className="terminal-header" aria-label="Runtime status">
          <div className="system-mark">
            <strong>TERMINAL</strong>
          </div>
          <div className="header-channel">{channel}</div>
          <dl>
            {metrics.map((metric) => (
              <div className={metric.className} key={metric.label}>
                <dt>{metric.label}</dt>
                <dd>{metric.value}</dd>
              </div>
            ))}
          </dl>
        </header>

        <section className="terminal-scroll" id={scrollId} aria-label={outputLabel}>
          <div className="terminal-scroll-inner">
            <div
              className="terminal-output"
              id={outputId}
              role="log"
              aria-live="polite"
              aria-relevant="additions text"
            >
              {children}
            </div>
          </div>
        </section>

        <div className="prompt-region">{footer}</div>
      </section>
      <script
        type="application/json"
        data-terminal-notices=""
        dangerouslySetInnerHTML={{ __html: JSON.stringify(themeNotices).replace(/</g, "\\u003c") }}
      />
      <script dangerouslySetInnerHTML={{ __html: terminalPreferencesScript(id, preferencesKey, themes) }} />
    </>
  );
}

export function TerminalBrand() {
  return (
    <pre className="terminal-ascii" aria-label={portalProfile.title}>
      {portalProfile.art || PORTAL_BRAND_ART}
    </pre>
  );
}
