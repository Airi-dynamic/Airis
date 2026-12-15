import { htmlOutput } from "../../domain/web-output.mjs";
import { annotatedTextOutput } from "../syntax/dsl-inline.mjs";
import { dslGlyphOutput } from "./dsl-glyphs.mjs";

/** Left/right positions follow the document subject, independently of direction. */
export function rpcLinkOutput(item, out = htmlOutput) {
  const el = out.element;
  const endpoint = (operation, identity, side) =>
    el("span", { class: `xt-rpc-endpoint xt-rpc-${side}` }, [
      dslGlyphOutput("process", "xt-rpc-emblem", out),
      el("span", { class: "xt-rpc-description" }, [
        el("span", { class: "xt-rpc-operation" }, [annotatedTextOutput(operation, { role: "code" }, out)]),
        el("span", { class: "xt-rpc-identity" }, [
          out.text("// "),
          annotatedTextOutput(identity, { role: "comment" }, out),
        ]),
      ]),
    ]);
  const direction = item.rpcDirection;
  const connector = dslGlyphOutput(
    direction === "->" ? "rpc-right" : direction === "<-" ? "rpc-left" : "rpc-both",
    "xt-rpc-arrow",
    out,
  );
  return el("span", { class: "xt-rpc", "data-rpc-direction": direction, "aria-label": "跨进程连接" }, [
    endpoint(item.rpc, item.rpcFrom, "name"),
    connector,
    endpoint(item.peer, item.rpcTo, "peer"),
  ]);
}
