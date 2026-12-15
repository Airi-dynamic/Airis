import { createMinimapNativeSandbox } from "../../minimap/capture/minimap-native-sandbox";
import { initOwnershipLinks } from "../../reader/navigation/ownership-links";
import { projectStoredShardCodeViews } from "../../code/code-view-state";
import { placeShardContent } from "../../../shared/wire/shard-placement.mjs";
import { yieldReaderTask } from "../../virtual/cooperative-yield";
import { prepareShardContents, readShardContent } from "./shard-content";
import { copyShardFolds } from "./shard-fold-state";
import { readInlineContent } from "./inline-content";

// Range.cloneContents omits the common ancestor. Keep the enclosing sections
// so that the original reader CSS, hidden disclosures and block breaks apply.
function selectionFragment(article: HTMLElement, range: Range) {
  const mirror = article.cloneNode(false) as HTMLElement;
  let parent = range.commonAncestorContainer;
  if (!(parent instanceof Element)) parent = parent.parentElement!;
  const content = range.cloneContents();
  while (parent !== article) {
    const shell = parent.cloneNode(false);
    shell.appendChild(content);
    content.append(shell);
    parent = parent.parentElement!;
  }
  mirror.append(content);
  return mirror;
}

async function fill(mirror: HTMLElement, signal: AbortSignal, whole: boolean) {
  const jobs = [];
  const requests = [];
  for (const target of mirror.querySelectorAll<HTMLElement>("[data-shard]")) {
    if (target.closest("[hidden],details:not([open])")) continue;
    const source = document.getElementById(target.id);
    if (!source) throw Error("正文已变化，请重新复制。");
    if (source.firstChild && !source.hasAttribute("data-shard-unreachable")) continue;
    const inline = source.nextElementSibling;
    const { shardFile, shardDigest } = source.dataset;
    const request =
      shardFile && shardDigest
        ? { url: new URL(shardFile, document.baseURI).href, digest: shardDigest }
        : null;
    if (request && !inline?.matches("[data-window-content]")) requests.push(request);
    jobs.push(async () => {
      const raw = inline?.matches("[data-window-content]")
        ? await readInlineContent(inline, signal)
        : request
          ? await readShardContent(request.url, request.digest, signal)
          : null;
      if (raw === null) throw Error("正文还未载入完整，请重试复制。");
      const template = document.createElement("template");
      template.innerHTML = placeShardContent(raw, source.dataset.shardPlacement);
      target.replaceChildren(template.content);
      copyShardFolds(source, target);
      projectStoredShardCodeViews(source, target);
    });
  }
  await prepareShardContents(requests, signal, undefined, "parallel", whole);
  await Promise.all(jobs.map((job) => job()));
}

/** A large selection must not pin the whole article in the viewport. Only a
 * bounded run of blocks enters the inert native measuring surface at a time. */
export async function readShardSelection(
  article: HTMLElement,
  original: Range,
  selected: HTMLElement[],
  signal: AbortSignal,
  check: () => void,
  projectFolds?: (mirror: HTMLElement) => void,
) {
  const range = original.cloneRange();
  if (!article.contains(range.startContainer)) range.setStart(article, 0);
  if (!article.contains(range.endContainer)) range.setEnd(article, article.childNodes.length);
  const whole =
    range.comparePoint(article, 0) === 0 && range.comparePoint(article, article.childNodes.length) === 0;
  const stage = createMinimapNativeSandbox(undefined, { hidden: true });
  const pieces: string[] = [];
  try {
    const size = 48;
    for (let i = 0; i < selected.length; i += size) {
      check();
      const stop = selected[i + size];
      const slice = range.cloneRange();
      if (stop) slice.setEndBefore(stop);
      const mirror = selectionFragment(article, slice);
      if (stop) range.setStartBefore(stop);
      mirror.dataset.readingRenderSandbox = "";
      await fill(mirror, signal, whole);
      check();
      projectFolds?.(mirror);
      for (const node of mirror.querySelectorAll(
        "iframe,object,embed,video,audio,img,source,script:not(.own-link-data)",
      ))
        node.remove();
      stage.body.append(mirror);
      initOwnershipLinks(mirror, { once: true });
      const text = mirror.innerText;
      if (text) pieces.push(text);
      mirror.remove();
      await yieldReaderTask();
    }
    return pieces.join("\n\n");
  } finally {
    stage.dispose();
  }
}
