import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { parseFiletree } from "./filetree-model.mjs";
import { prepareFiletreeIR } from "./filetree-ir.mjs";
import { filetreeSpecOutput } from "./filetree.mjs";
import { blockHeaderOutput, proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";
function legend(out) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    [span("ft-kind ft-kind-dir", "DIR"), "源码目录。缩进的条目是它的直接下级。"],
    [span("ft-kind ft-kind-file", "FILE"), "源码文件。展开后可查看分区和声明。"],
    [span("ft-kind ft-kind-region", "REGION"), "文件内的命名空间、类区域或声明组。"],
    [span("ft-kind ft-kind-symbol", "SYMBOL"), "类、函数、字段或常量等声明。"],
    [span("xt-type", "Handler"), "声明的类型或类别。"],
    [span("ft-description", "职责说明"), "说明该目录、文件或声明负责什么。"],
    [out.join([span("xt-file", "file.cpp"), span("xt-loc", "L120")]), readerCopy.sourceToggleHelp],
    [span("lg-tri", "▾"), "点击三角展开或收起下级条目。"],
    [span("lg-hotrow", "重点行"), "粉色标记指出关键目录、文件或声明。"],
  ];
}
function filetreeOutput(value, out) {
  const model = prepareFiletreeIR(value);
  return filetreeSpecOutput(
    model,
    {
      header: blockHeaderOutput("文件结构 · " + model.title, legend(out), out),
      prose: renderTailProse(model.prose, (text) => proseOutput(text, out), out),
    },
    out,
  );
}
export function renderFiletree(body, meta) {
  return renderFiletreeModel(parseFiletree(body, meta));
}
export function renderFiletreeModel(model) {
  return filetreeOutput(model, htmlOutput);
}
export function lowerFiletreeWeb(model) {
  return filetreeOutput(model, hastOutput);
}
