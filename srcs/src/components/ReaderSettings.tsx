import { DEFAULTS } from "../client/reader/preferences/defaults";
import { SHORTCUTS, shortcutLabel } from "../client/reader/shortcuts";
import { outlineSourceLevels } from "../client/reader/outline/reader-outline-sources";
import {
  Toggle,
  Range,
  percent,
  fontBounds,
  ReaderSettingsDialog,
  InspectionOptions,
} from "./ReaderSettingsDialog";
import { presentation } from "../shared/reader/reader-presentation";

const rc = DEFAULTS.reticleBehavior;
const layout = DEFAULTS.layout;

const visibilityLabels = ["显示", "隐藏"] as const;

export function ReaderSettings() {
  return (
    <ReaderSettingsDialog>
      <section className="reader-settings-section" aria-labelledby="reader-settings-outline">
        <h3 className="reader-settings-section-title" id="reader-settings-outline">
          左侧目录
        </h3>
        <Toggle id="btn-toc-follow" pressed={DEFAULTS.outline.autoFollow}>
          自动跟随当前章节
        </Toggle>
        {presentation.sectionControls && (
          <div className="reader-settings-card" role="group" aria-labelledby="reader-settings-outline-fields">
            <h4 className="reader-settings-card-title" id="reader-settings-outline-fields">
              显示字段
            </h4>
            <p className="reader-settings-card-note">隐藏的字段仍可搜索。</p>
            <Toggle
              id="btn-toc-summary"
              pressed={DEFAULTS.tocSummary}
              title={shortcutLabel(SHORTCUTS.toggleTocSummary)}
              statusId="toc-summary-status"
              stateLabels={visibilityLabels}
            >
              章节摘要
            </Toggle>
            <Toggle
              id="btn-primary-symbols"
              pressed={DEFAULTS.primarySymbols}
              title={`${shortcutLabel(SHORTCUTS.toggleTocSymbols)} 同时切换目录的两类符号`}
              statusId="primary-symbols-status"
              stateLabels={visibilityLabels}
            >
              主要符号
            </Toggle>
            <Toggle
              id="btn-secondary-symbols"
              pressed={DEFAULTS.secondarySymbols}
              statusId="secondary-symbols-status"
              stateLabels={visibilityLabels}
            >
              次要符号
            </Toggle>
            <Toggle
              id="btn-toc-files"
              pressed={DEFAULTS.tocFiles}
              statusId="toc-files-status"
              stateLabels={visibilityLabels}
            >
              源码文件与行号
            </Toggle>
            <Range
              id="toc-source-cutoff"
              bounds={outlineSourceLevels}
              value={DEFAULTS.outline.sourceCutoff}
              unit=" 级"
            >
              省略前几级的源码来源
            </Range>
          </div>
        )}
      </section>
      <section className="reader-settings-section" aria-labelledby="reader-settings-navigation">
        <h3 className="reader-settings-section-title" id="reader-settings-navigation">
          正文与图表
        </h3>
        <div className="reader-settings-card" role="group" aria-labelledby="reader-settings-layout">
          <h4 className="reader-settings-card-title" id="reader-settings-layout">
            正文排版
          </h4>
          <Toggle
            id="btn-section-hierarchy"
            pressed={layout.sectionIndent.enabled}
            controls="section-indent-size"
          >
            标题层级缩进与引导线
          </Toggle>
          <Range
            id="section-indent-size"
            label="每层缩进"
            bounds={layout.sectionIndent}
            value={layout.sectionIndent.pixels}
            unit="px"
            disabled={!layout.sectionIndent.enabled}
          >
            每层缩进 <small className="section-indent-narrow-note">窄屏最多 20px</small>
          </Range>
          <Range id="font-scale" bounds={fontBounds} value={percent(DEFAULTS.fontScale)}>
            正文字号
          </Range>
          <Range id="code-font-scale" bounds={fontBounds} value={percent(DEFAULTS.codeFontScale)}>
            代码块字号
          </Range>
        </div>
        <div className="reader-settings-card" role="group" aria-labelledby="reader-settings-excerpts">
          <h4 className="reader-settings-card-title" id="reader-settings-excerpts">
            源码摘录标签
          </h4>
          <Toggle
            id="btn-excerpt-primary-symbols"
            pressed={DEFAULTS.primarySymbols}
            stateLabels={visibilityLabels}
          >
            主要符号
          </Toggle>
          <Toggle
            id="btn-excerpt-secondary-symbols"
            pressed={DEFAULTS.secondarySymbols}
            stateLabels={visibilityLabels}
          >
            次要符号
          </Toggle>
        </div>
        <div className="reader-settings-card" role="group" aria-labelledby="reader-settings-diagrams">
          <h4 className="reader-settings-card-title" id="reader-settings-diagrams">
            图表
          </h4>
          <Range id="dsl-font-scale" bounds={fontBounds} value={percent(DEFAULTS.dslFontScale)}>
            DSL 块字号
          </Range>
          <Range id="guide-font-scale" bounds={fontBounds} value={percent(DEFAULTS.guideFontScale)}>
            图表说明字号
          </Range>
          <Toggle id="btn-dsl-ambient" pressed title="低强度图形环境动效；教学模拟独立控制" liveStatus>
            图形环境动效
          </Toggle>
        </div>
      </section>
      <section className="reader-settings-section" aria-labelledby="reader-settings-recognition">
        <h3 className="reader-settings-section-title" id="reader-settings-recognition">
          界面与识别
        </h3>
        <div className="reader-settings-card">
          <Range id="ui-font-scale" bounds={fontBounds} value={percent(DEFAULTS.uiFontScale)}>
            面板字号
          </Range>
          <Range id="code-menu-font-scale" bounds={fontBounds} value={100}>
            源码右键菜单字号
          </Range>
        </div>
        <div className="reader-settings-card" role="group" aria-label="立绘">
          <Toggle
            id="btn-mascot"
            pressed={DEFAULTS.mascot}
            controls="mascot-opacity"
            icon={
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="10" cy="6.4" r="2.5" />
                <path d="M5.4 16.5c.3-3.4 2-5.2 4.6-5.2s4.3 1.8 4.6 5.2" />
              </svg>
            }
          >
            立绘背景
          </Toggle>
          <Range id="mascot-opacity" bounds={DEFAULTS.mascotOpacityRange} value={DEFAULTS.mascotOpacity}>
            立绘浓度
          </Range>
        </div>
        <div className="reader-settings-card tb-cv" role="group" aria-label="CV 识别">
          <Toggle
            id="btn-reticle"
            pressed={DEFAULTS.reticle}
            title={`CV 识别框 显示/隐藏（${shortcutLabel(SHORTCUTS.toggleReticle)}）`}
            controls="reader-settings-cv"
            icon={
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M7 3H3v4M13 3h4v4M7 17H3v-4M13 17h4v-4" />
                <circle cx="10" cy="10" r="2.1" />
              </svg>
            }
          >
            CV 识别框
          </Toggle>
          <div className="tb-cv-pop" id="reader-settings-cv">
            <Toggle
              id="btn-reticle-auto"
              pressed={DEFAULTS.reticleAuto}
              title={`自动元素锁定 开/关（${shortcutLabel(SHORTCUTS.toggleAutoLock)}）`}
              statusId="reticle-auto-status"
              cv
            >
              自动元素锁定
            </Toggle>
            <InspectionOptions cv />
            <fieldset className="cv-setting cv-sight-setting">
              <legend>准心样式</legend>
              <div className="cv-segmented" title={`切换准心样式（${shortcutLabel(SHORTCUTS.toggleSight)}）`}>
                <button
                  id="btn-reticle-sight-cross"
                  type="button"
                  aria-pressed={DEFAULTS.reticleSight === "cross"}
                >
                  十字
                </button>
                <button
                  id="btn-reticle-sight-dot"
                  type="button"
                  aria-pressed={DEFAULTS.reticleSight === "dot"}
                >
                  圆点
                </button>
              </div>
            </fieldset>
            <Range id="reticle-motion-speed" bounds={rc.speedRange} value={DEFAULTS.reticleMotionSpeed}>
              巡游与惯性速度
            </Range>
            <Range id="reticle-link-opacity" bounds={rc.opacityRange} value={DEFAULTS.reticleLinkOpacity}>
              四角连线不透明度
            </Range>
          </div>
        </div>
      </section>
    </ReaderSettingsDialog>
  );
}
