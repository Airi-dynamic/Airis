# CV 识别框

入口 `initReticle` 负责协调输入、阅读表面和动画。排查一次交互时，先区分三个对象。

| 对象 | 由谁决定 | 使用位置 |
| --- | --- | --- |
| 指针命中的元素 | 浏览器事件或滚动后的重新拾取 | 文本选择、原生控件、代码浮窗 |
| 阅读目标 | `reticle-targets.ts` 解析语义归属，`reticle-lock.ts` 确认 | 书签、阅读表面、词性与括号扫描 |
| 当前可见矩形 | `reticle-target-geometry.ts` 测量和裁剪，`reticle-frame.ts` 推进运动 | 框体、四角连线、标注和副准星 |

例如，鼠标从代码移入 Monaco 提示框时，命中元素会变。提示框的所有者仍是同一个摘抄，当前扫描继续。滚动使顶栏吸附时，变化的是可见矩形，扫描也应继续。

## 新增目标

1. 在 `reticle-targets.ts` 处理命中和名称。图元可以使用 `data-reader-cv-label` 给图标与文字指定共同落点。代码顶栏、总览行、编辑器和浮窗共用 `../code/excerpt-interaction.ts` 的归属规则。
2. 需要特殊裁剪时，在 `measureReticleTarget` 返回可见区域或不可见原因。锁定期间滚出屏幕可以保留目标，等待确认的目标则允许释放。
3. 只有中键固定会持有阅读表面。手动拖框有可见框体，发布的元素为空。切换方式时调用锁定模块的相应操作，由该模块结束上一个确认计时器并发布变更。

## 新增阅读辅助

正文和代码共用 `reticle-inspection.ts` 管理的扫描周期。扫描器接收当前目标和 `AbortSignal`，在取消时释放自己的动画帧、定时器、观察器和图层。异步分析返回后先确认信号仍有效。`reticle-annotation.ts` 只接收呈现数据。图片检查独立订阅 `airi:reader-target` 事件。

- 文字选择和布局避让共用 `reticle-text.ts`。屏幕阅读器专用说明也能返回排版矩形，不能用这些矩形生成词性样本或引线。词性图可利用周围空白，文字端点只取目标的可见部分。
- 代码包含关系在 `bracket-pairs.ts` 建立。`bracket-scan.ts` 管理首次遍历、重访时限和交互接管。`bracket-plot.ts` 负责行与括号的命中和绘制，`bracket-header.ts` 负责顶栏总览。

### 轻点代码后如何保留读点

例如，轻点 Blog 中 `http.ListenAndServe` 所在的第 18 行，识别框要在首次扫描结束后指出这行的括号层级。此时读者可能已经横滑代码或旋转了屏幕。

1. `reticle-inspection.ts` 在确认前记下相对代码正文的落点。`excerpt-interaction.ts` 让直接呈现的 `pre` 和装入编辑器的代码共用同一目标。
2. `prepare-block-folds.mjs` 在标题后留出总览位置。`bracket-header.ts` 在里面更新内容，让 WebKit 在页尾开合总览时保留原来的折叠结构。轻点时一次排好总览并校正读点，鼠标悬停时仍播放高度过渡。
3. `bracket-scan.ts` 把落点解析为行和括号对。之后的滚动与旋转只重新投影位置。只有在悬停模式下，鼠标移动才可替换这一选择。桌面和 Blog 通过 `ReaderSettingsDialog.tsx` 的 `InspectionOptions` 共享整行跟随设置。

## 修改运动或偏好

空闲候选采样在 `reticle-survey.ts`，行为选择在 `reticle-behavior.ts`，巡游轨迹在 `reticle-motion.ts`。框体的最终位置由 `reticle-frame.ts` 统一提交，`reticle-guides.ts` 在同一帧读取它。即使目标尺寸没变，视口移动也可能需要重画连线和标注。

公共设置在 `reticle-preferences.ts` 解析。首次加载和浏览器历史恢复共用同一套默认值与取值范围。用户的启用偏好独立于当前阅读表面是否允许显示识别框。
