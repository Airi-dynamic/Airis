import { DEFAULTS } from "../src/client/reader/preferences/defaults";
import {
  ReaderSettingsDialog,
  InspectionOptions,
  Toggle,
  Range,
  fontBounds,
  percent,
} from "../src/components/ReaderSettingsDialog";

export function ReaderSettings() {
  return (
    <ReaderSettingsDialog>
      <div className="blog-preferences">
        <Toggle
          id="btn-section-hierarchy"
          pressed={DEFAULTS.layout.sectionIndent.enabled}
          controls="section-indent-size"
        >
          标题层级缩进与引导线
        </Toggle>
        <Range
          id="section-indent-size"
          label="每层缩进"
          bounds={DEFAULTS.layout.sectionIndent}
          value={DEFAULTS.layout.sectionIndent.pixels}
          unit="px"
        >
          每层缩进
        </Range>
        <Range id="code-font-scale" bounds={fontBounds} value={percent(DEFAULTS.codeFontScale)}>
          代码块字号
        </Range>
        <Range id="ui-font-scale" bounds={fontBounds} value={percent(DEFAULTS.uiFontScale)}>
          面板字号
        </Range>
        <Range id="font-scale" bounds={fontBounds} value={percent(DEFAULTS.fontScale)}>
          正文字号
        </Range>
        <Toggle id="btn-toc-follow" pressed={DEFAULTS.outline.autoFollow}>
          目录跟随阅读位置
        </Toggle>
        <Toggle id="btn-mascot" pressed={DEFAULTS.mascot}>
          立绘背景
        </Toggle>
        <Range id="mascot-opacity" bounds={DEFAULTS.mascotOpacityRange} value={DEFAULTS.mascotOpacity}>
          立绘浓度
        </Range>
        <div className="blog-recognition tb-cv">
          <Toggle id="btn-reticle" pressed={DEFAULTS.reticle} controls="reader-settings-cv">
            CV 识别框
          </Toggle>
          <div id="reader-settings-cv">
            <InspectionOptions />
          </div>
        </div>
      </div>
    </ReaderSettingsDialog>
  );
}
