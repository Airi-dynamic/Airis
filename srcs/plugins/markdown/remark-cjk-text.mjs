import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfmStrikethroughCjkFriendly } from "micromark-extension-cjk-friendly-gfm-strikethrough";

/** Register after GFM so its strikethrough tokenizer uses the same CJK
 * delimiter rules as emphasis. The standard mdast nodes and offsets remain. */
export default function remarkCjkText() {
  const data = this.data();
  (data.micromarkExtensions ??= []).push(cjkFriendlyExtension(), gfmStrikethroughCjkFriendly());
}
