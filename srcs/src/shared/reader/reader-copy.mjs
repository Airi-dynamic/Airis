/** Terms shared by reader controls and their accessible descriptions. */
export const readerCopy = Object.freeze({
  ganttSelectionHelp: "选择任务查看起止、持续时间与预算；点击曲线查看实际采样值。",
  detailHelp: "悬停、聚焦或点击详情按钮，查看源码与说明。按 Esc 或点击面板外关闭。",
  sourceToggleHelp: "用标题栏的眼形按钮显示或隐藏文件与行号。",
  sourceLocation: "源码位置",
});
export function readerDetailLabel(hasSource, hasNote) {
  return hasSource ? (hasNote ? "查看源码位置与说明" : "查看源码位置") : "查看说明";
}
