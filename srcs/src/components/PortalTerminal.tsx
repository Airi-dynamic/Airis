import { bootCopy } from "../shared/reader/boot-copy";
import { TerminalTable } from "./TerminalTable";
import { TerminalBrand, TerminalFrame, TerminalThemeSheet } from "./TerminalFrame";
import { DEFAULT_TERMINAL_THEME, PORTAL_THEME_NAMES } from "../shared/terminal/terminal-themes";
import type { PortalDocument, PortalSystem } from "../shared/terminal/portal-types";
import { portalCatalogRows } from "../shared/terminal/portal-catalog";
import { portalProfile } from "../../scripts/portal/portal-profile.mjs";

export default function PortalTerminal({
  systems,
  version,
  intro,
}: {
  systems: PortalSystem[];
  version: string;
  intro?: PortalDocument;
}) {
  const docRoot = portalProfile.channel;
  const manifest = JSON.stringify({
    schema: 1,
    version,
    intro,
    systems: portalProfile.catalog ? systems : [],
  }).replace(/</gu, "\\u003c");
  return (
    <main className="terminal-page">
      <TerminalThemeSheet id="terminal" />
      <TerminalFrame
        id="terminal"
        className="terminal"
        label={`${portalProfile.title} 终端`}
        preferencesKey={portalProfile.storageKey || undefined}
        themes={PORTAL_THEME_NAMES}
        outputId="terminal-output"
        scrollId="terminal-scroll"
        channel={<span>{docRoot}</span>}
        metrics={[
          { label: "APP", className: "header-activity", value: <span id="terminal-activity">shell</span> },
          {
            label: "THEME",
            value: (
              <span id="terminal-theme" data-terminal-theme-label="">
                {DEFAULT_TERMINAL_THEME}
              </span>
            ),
          },
          { label: "LANG", value: <span id="terminal-lang">ZH</span> },
          {
            label: "TIME",
            className: "header-clock",
            value: <time data-terminal-clock="">--:--:--.---</time>,
          },
          {
            label: "ENV",
            className: "header-environment",
            value: <span id="terminal-environment">—</span>,
          },
        ]}
        footer={
          <>
            <div className="completion-pager" id="terminal-completions" hidden>
              <div className="completion-border" aria-hidden="true">
                <span>┌</span>
                <span id="completion-rule-top">{"─".repeat(160)}</span>
                <span>┐</span>
              </div>
              <div className="completion-grid" id="completion-grid" role="listbox" aria-label="补全候选" />
              <div className="completion-border" aria-hidden="true">
                <span>└</span>
                <span id="completion-rule-bottom">{"─".repeat(160)}</span>
                <span>┘</span>
              </div>
            </div>
            <form className="terminal-command" id="terminal-form" autoComplete="off">
              <label className="terminal-prompt" htmlFor="terminal-input">
                <span className="prompt-user">{portalProfile.prompt}</span>
                {portalProfile.catalog && <span className="prompt-colon">:</span>}
                <span className="prompt-path" id="terminal-cwd" hidden={!portalProfile.catalog}>
                  {portalProfile.catalog ? docRoot : ""}
                </span>
                <span className="prompt-mark">$</span>
              </label>
              <span className="terminal-input-shell">
                <span className="terminal-input-paint" id="terminal-input-paint" aria-hidden="true" />
                <input
                  className="terminal-input"
                  id="terminal-input"
                  disabled
                  aria-label="终端命令"
                  autoCapitalize="off"
                  autoCorrect="off"
                  maxLength={4096}
                  spellCheck={false}
                />
              </span>
              <span className="input-mode" id="terminal-input-mode" aria-hidden="true">
                INIT
              </span>
            </form>
          </>
        }
      >
        <div className="term-line">
          <span className="prompt-user">{portalProfile.prompt}</span>
          <span className="prompt-colon">:</span>
          <span className="prompt-path">~</span>
          <span className="prompt-mark">$ </span>
          <span className="term-history-command">ssh {portalProfile.prompt}</span>
        </div>
        <TerminalBrand />
        <div className="term-line term-strong">
          {portalProfile.banner}
          {version !== "0.0" && (
            <>
              {" "}
              <span className="ansi-pink" id="portal-version">
                {version}
              </span>
            </>
          )}
        </div>
        <div className="term-line">
          {portalProfile.defaultLocale === "en"
            ? "Type help for commands and help -e for examples."
            : "help 查看命令 · help -e 查看示例"}
        </div>
        {!portalProfile.catalog && intro && (
          <div className="term-line">
            <a className="term-link" href={intro.url}>
              {bootCopy.title || intro.title}
            </a>
            <span className="term-dim"> xdg-open --here {intro.id}</span>
          </div>
        )}
        <div className="term-blank" aria-hidden="true" />
        {portalProfile.catalog && <TerminalTable right={[1]} rows={portalCatalogRows(docRoot, systems)} />}
        <div className="term-blank" aria-hidden="true" />
      </TerminalFrame>
      <script id="portal-manifest" type="application/json" dangerouslySetInnerHTML={{ __html: manifest }} />
    </main>
  );
}
