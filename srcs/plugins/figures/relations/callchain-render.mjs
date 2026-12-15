import { readerCopy } from "../../../src/shared/reader/reader-copy.mjs";
import { parseCallchain } from "./callchain.mjs";
import { prepareCallchainIR } from "./callchain-ir.mjs";
import { rpcLinkOutput } from "../../dsl/presentation/dsl-rpc-render.mjs";
import { mapTree, treeBlockOutput, proseOutput } from "../../dsl/presentation/dsl-rendering.mjs";
import { renderTailProse } from "../../markdown/tail-prose.mjs";
import { htmlOutput, hastOutput } from "../../domain/web-output.mjs";

function callchainLegend(out) {
  const span = (cls, text) => out.element("span", { class: cls }, [out.text(text)]);
  return [
    [span("lg-tri", "▾"), "点击三角展开或收起下级调用。"],
    [span("xt-cond", "条件判断"), "条件满足时，执行对应分支。"],
    [span("xt-ret", "结果/走向"), "调用的返回结果或下一步控制流。"],
    [span("xt-type", "返回类型"), "调用节点的类型标签。"],
    [
      rpcLinkOutput(
        { rpc: "lookup", peer: "lookup", rpcFrom: "client", rpcTo: "catalog", rpcDirection: "->" },
        out,
      ),
      "箭头从发起进程指向接收进程。上行列出 RPC 名和处理函数，下行标出进程。",
    ],
    [span("xt-band", "执行域"), "这段调用所在的进程或线程。"],
    [span("xt-wave", "异步边界"), "调用在此交给另一线程或异步任务。"],
    [span("xt-code xt-unwind", "回调解套"), "回调从内层向外层依次完成，逐层释放上下文。"],
    [out.join([span("xt-file", "file.cpp"), span("xt-loc", "L120")]), readerCopy.sourceToggleHelp],
    [span("lg-hotrow", "重点行"), "粉色标记指出关键调用或分支。"],
  ];
}
function callchainOutput(value, out) {
  const model = prepareCallchainIR(value);
  const entries = mapTree(model.roots, (node) => ({
    ...node,
    badge: null,
    callchain: true,
    commentOnly: node.role === "comment",
    annotation: node.role !== "structural",
  }));
  return treeBlockOutput(
    "callchain",
    "调用树 · " + model.title,
    entries,
    callchainLegend(out),
    out,
    renderTailProse(model.prose, (text) => proseOutput(text, out), out),
  );
}
export function renderCallchain(body, meta) {
  return renderCallchainModel(parseCallchain(body, meta));
}
export function renderCallchainModel(model) {
  return callchainOutput(model, htmlOutput);
}
export function lowerCallchainWeb(model) {
  return callchainOutput(model, hastOutput);
}
