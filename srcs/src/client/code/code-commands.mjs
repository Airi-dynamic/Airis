/** One command catalog for projected code, Monaco, Peek and frozen source files. */
export const codeCommands = Object.freeze([
  { id: "goto", chinese: "转到定义", english: "Go to Definition", capability: "definition" },
  { id: "definitions", chinese: "速览定义", english: "Peek Definition", capability: "definition" },
  { id: "declarations", chinese: "速览声明", english: "Peek Declaration", capability: "declaration" },
  {
    id: "typeDefinitions",
    chinese: "速览类型定义",
    english: "Peek Type Definition",
    capability: "typeDefinition",
  },
  {
    id: "implementations",
    chinese: "速览实现",
    english: "Peek Implementations",
    capability: "implementation",
  },
  { id: "references", chinese: "查找所有引用", english: "Go to References", capability: "references" },
  { id: "source", chinese: "查看对应历史源码", english: "Open Historical Source" },
  { id: "platform", chinese: "选择历史构建目标", english: "Select Build Target" },
  { id: "outline", chinese: "大纲", english: "Outline", feature: "outline" },
]);
export const codeNavigationShortcuts = Object.freeze({
  goto: [],
  definitions: ["Alt"],
  references: ["Shift"],
  implementations: ["CtrlCmd"],
});
export const readerCommandIds = new Set(
  codeCommands.filter((command) => command.feature).map((command) => command.id),
);
export function readerFeatureAvailable(value) {
  return value?.status === "result";
}
