import { tokenizeSemanticCode } from "../../shared/dsl/semantic-code.mjs";
import { symbolBreakParts } from "../../shared/navigation/symbol-breaks.mjs";
import { onReaderPreferencesResume } from "../reader/preferences/reader-preferences-resume";
import { LS, lsGet, lsSet } from "../util";
import type { WordHit, WordSample, WordTone } from "./reticle-word-links";
import { createWordInspection } from "./word-inspection";
import { excludedFromScan, renderedChildren, suppressesText } from "./reticle-text";
import type { createAnnotationView } from "./reticle-annotation";
import {
  wordClasses,
  wordInspectionPlaceholder,
  type WordClass,
  type WordClassSegment,
} from "./word-classes";

const codeElement = "code,kbd,samp";
const codeText = codeElement + ",.code-sem,.symbol-group";
// A fixed cycle follows the palette through violet before returning to blue.
const highlightNames = Array.from({ length: 12 }, (_, index) => `airi-cv-word-tone-${index}`);
const leadingHighlight = "airi-cv-word-leading";
const sweepMinimumMs = 340;
const sweepMaximumMs = 560;

type TextRun = {
  code: boolean;
  pieces: string[];
  fragments: { node: Text; start: number }[];
  length: number;
};

function textPassages(block: Element) {
  const passages: TextRun[][] = [];
  let passage: TextRun[] | undefined;
  let run: TextRun | undefined;
  const breakPassage = () => {
    passage = undefined;
    run = undefined;
  };
  const append = (parent: Element, style: CSSStyleDeclaration, code: boolean) => {
    if (suppressesText(style)) return;
    for (const child of renderedChildren(parent)) {
      if (child instanceof Text && child.length && style.visibility === "visible") {
        if (!run) {
          run = { code, pieces: [], fragments: [], length: 0 };
          if (!passage) {
            passage = [];
            passages.push(passage);
          }
          passage.push(run);
        }
        run.fragments.push({ node: child, start: run.length });
        run.pieces.push(child.data);
        run.length += child.length;
      } else if (child instanceof Element) {
        if (child.matches(excludedFromScan)) {
          breakPassage();
          continue;
        }
        // A wrapping hint does not interrupt the source text of an identifier.
        if (child.localName === "wbr") continue;
        const childStyle = getComputedStyle(child);
        const childCode = code || child.matches(codeText);
        const blockBoundary = !childStyle.display.startsWith("inline") && childStyle.display !== "contents";
        const codeBoundary = childCode !== code || child.matches(codeElement);
        if (blockBoundary) breakPassage();
        else if (codeBoundary) run = undefined;
        append(child, childStyle, childCode);
        if (blockBoundary) breakPassage();
        else if (codeBoundary) run = undefined;
      }
    }
  };
  append(block, getComputedStyle(block), Boolean(block.closest(codeText)));
  return passages;
}

function* proseSegments(text: string, segmenter: Intl.Segmenter, offset = 0) {
  for (const { index, segment, isWordLike } of segmenter.segment(text)) {
    if (isWordLike) yield { index: offset + index, segment };
  }
}

function* codeSegments(text: string, segmenter: Intl.Segmenter) {
  // The renderer classifies a name as one lexical symbol. Scan its existing
  // snake/camel case boundaries without changing that role or its foreground.
  let index = 0;
  let plainStart = 0;
  for (const { value, kind } of tokenizeSemanticCode(text)) {
    const end = index + value.length;
    if (kind !== "plain") {
      if (plainStart < index) yield* proseSegments(text.slice(plainStart, index), segmenter, plainStart);
      if (kind === "string") yield* proseSegments(value, segmenter, index);
      else if (kind === "number" || kind === "operator") yield { index, segment: value };
      else {
        for (const part of symbolBreakParts(value)) {
          if (part) yield { index, segment: part };
          index += part.length;
        }
      }
      plainStart = end;
    }
    index = end;
  }
  if (plainStart < index) yield* proseSegments(text.slice(plainStart), segmenter, plainStart);
}

/** Convert increasing run-local offsets back to their original text nodes. */
function runRange({ fragments }: TextRun) {
  let cursor = 0;
  return (from: number, to: number) => {
    while (cursor + 1 < fragments.length && fragments[cursor + 1].start <= from) cursor++;
    let endAt = cursor;
    while (endAt + 1 < fragments.length && fragments[endAt + 1].start < to) endAt++;
    const start = fragments[cursor],
      end = fragments[endAt];
    return new StaticRange({
      startContainer: start.node,
      startOffset: from - start.start,
      endContainer: end.node,
      endOffset: to - end.start,
    });
  };
}

function* wordRanges(
  runs: TextRun[],
  segmenter: Intl.Segmenter,
  graphemeSegmenter: Intl.Segmenter,
  analysis: WordClassSegment[] | null,
) {
  let offset = 0;
  let analysisCursor = 0;
  for (const run of runs) {
    const { code, pieces } = run;
    const text = pieces.join("");
    let segments;
    if (code) segments = codeSegments(text, segmenter);
    else if (analysis) {
      while (analysisCursor < analysis.length && analysis[analysisCursor].index < offset) analysisCursor++;
      const first = analysisCursor;
      while (analysisCursor < analysis.length && analysis[analysisCursor].index < offset + text.length)
        analysisCursor++;
      segments = analysis
        .slice(first, analysisCursor)
        .map((token) => ({ ...token, index: token.index - offset }));
    } else segments = segmenter.segment(text);
    const rangeFor = runRange(run);
    for (const entry of segments) {
      const { index, segment } = entry;
      if ("isWordLike" in entry && !entry.isWordLike) continue;
      const range = (length: number) => {
        const glyph =
          length < segment.length ? graphemeSegmenter.segment(segment).containing(length - 1) : null;
        return rangeFor(index, index + (glyph ? glyph.index + glyph.segment.length : length));
      };
      yield { text: segment, length: segment.length, range, kind: "kind" in entry ? entry.kind : undefined };
    }
    offset += (code ? wordInspectionPlaceholder.length : text.length) + 1;
  }
}

function wordTones(words: string[]): WordTone[] {
  const occurrences = new Map<string, number[]>();
  let peak = 1;
  for (const [index, word] of words.entries()) {
    let positions = occurrences.get(word);
    if (!positions) {
      positions = [];
      occurrences.set(word, positions);
    }
    peak = Math.max(peak, positions.push(index));
  }
  if (occurrences.size < 2) return words.map(() => ({ hue: 0.5, frequency: 0.5 }));

  const anchors = [0, 1 / 3, 2 / 3, 1];
  const uses = anchors.map(() => 0);
  const tones = new Map<string, WordTone>();
  for (const [word, positions] of occurrences) {
    const preferredHue = Math.min(1, ([...word].length - 1) / 4);
    const costs = anchors.map((hue, index) => Math.abs(hue - preferredHue) + uses[index] * 0.32);
    // A word has one color across all occurrences. Separate it from colors already assigned to neighbors.
    for (const position of positions) {
      for (const neighbor of [words[position - 1], words[position + 1]]) {
        const tone = tones.get(neighbor);
        if (!tone) continue;
        for (const [index, hue] of anchors.entries()) {
          const distance = Math.abs(hue - tone.hue);
          costs[index] += Math.max(0, 2 / 3 - distance) * 4;
        }
      }
    }
    const anchor = costs.indexOf(Math.min(...costs));
    uses[anchor]++;
    tones.set(word, {
      hue: anchors[anchor],
      frequency: peak > 1 ? Math.log(positions.length) / Math.log(peak) : 0.5,
    });
  }
  return words.map((word) => tones.get(word)!);
}

export function createWordHighlighter(
  {
    setTokenScan: setScan,
    setTokenSample: setSample,
  }: Pick<ReturnType<typeof createAnnotationView>, "setTokenScan" | "setTokenSample">,
  onPreferenceChange: () => void,
) {
  const toggle = document.querySelector<HTMLButtonElement>("#btn-reticle-tokenize");
  const status = document.getElementById("reticle-tokenize-status");
  const supported =
    !!CSS.highlights &&
    typeof Highlight === "function" &&
    typeof StaticRange === "function" &&
    typeof Intl.Segmenter === "function";
  if (toggle && !supported) toggle.disabled = true;
  const registry = CSS.highlights;
  const inspection = createWordInspection();
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const language = document.documentElement.lang || undefined;
  let segmenter: Intl.Segmenter | undefined;
  let graphemeSegmenter: Intl.Segmenter | undefined;
  let enabled = lsGet(LS.reticleTokenize) !== "0";

  // The observer, pending analysis and all ranges belong to this one lock.
  const start = async (next: Element, signal: AbortSignal, rescan: () => void) => {
    const changes = new MutationObserver(rescan);
    const highlights = new Map<string, Highlight>();
    let frame = 0;
    signal.addEventListener(
      "abort",
      () => {
        changes.disconnect();
        cancelAnimationFrame(frame);
        next.removeAttribute("data-cv-word-source");
        for (const name of highlights.keys()) registry.delete(name);
        setSample(null);
      },
      { once: true },
    );
    changes.observe(next, {
      childList: true,
      characterData: true,
      subtree: true,
      attributeFilter: ["open", "hidden", "inert", "aria-hidden"],
    });
    const wordsByLanguage = (segmenter ??= new Intl.Segmenter(language, { granularity: "word" }));
    const graphemes = (graphemeSegmenter ??= new Intl.Segmenter(language, { granularity: "grapheme" }));
    const passages = textPassages(next);
    // Blocks reset language context. Inline code retains its position in a passage.
    const prose = passages.map((runs) =>
      runs.map(({ code, pieces }) => (code ? wordInspectionPlaceholder : pieces.join(""))).join(" "),
    );
    const analysis = await inspection.analyze(prose, signal);
    if (signal.aborted || !next.isConnected) return;
    const words = passages.flatMap((runs, i) => [
      ...wordRanges(runs, wordsByLanguage, graphemes, analysis?.[i] ?? null),
    ]);
    if (!words.length) return;
    // Only this subtree can contribute text to the registered ranges. Keep
    // highlight styles off the spectrum, guides and all other reading surfaces.
    next.setAttribute("data-cv-word-source", "");
    const scanPhase = analysis ? "analyzing" : "running";
    const classes = new Map<WordClass, { sample: WordSample; words: string[] }>();
    const hits: WordHit[] = [];
    const getHighlight = (name: string, priority = -1) => {
      const existing = highlights.get(name);
      if (existing) return existing;
      const color = new Highlight();
      color.priority = priority;
      highlights.set(name, color);
      registry.set(name, color);
      return color;
    };
    const colors = highlightNames.map((name) => getHighlight(name));
    const leading = getHighlight(leadingHighlight);
    const total = words.reduce((sum, word) => sum + word.length, 0);
    const duration = Math.min(sweepMaximumMs, sweepMinimumMs + 36 * Math.log2(1 + total / 24));
    setScan(scanPhase, 0, [], next);
    const startedAt = performance.now();
    let visible = 0,
      covered = 0,
      previousLimit = -1;

    const revealClasses = (hits: WordHit[], start: number) => {
      if (!hits.length) return;
      const interval = Math.min(90, 2350 / hits.length);
      let visible = 0;
      const paint = (now: number) => {
        frame = 0;
        const elapsed = now - start;
        const done = motion.matches || elapsed >= interval * hits.length;
        const limit = done ? hits.length : Math.floor(elapsed / interval) + 1;
        if (done || limit > visible) setScan("done", limit / hits.length);
        for (; visible < limit; visible++) {
          const hit = hits[visible];
          const spotlight = !done && visible === limit - 1;
          getHighlight(`airi-cv-pos-${hit.sample.kind}`, 0).add(hit.range);
          setSample(hit, spotlight);
        }
        if (done) setSample(null);
        else frame = requestAnimationFrame(paint);
      };
      paint(start);
    };

    const reveal = (now: number) => {
      frame = 0;
      const progress = motion.matches ? 1 : Math.min(1, Math.max(0, (now - startedAt) / duration));
      const limit = Math.floor(total * progress);
      if (limit !== previousLimit || (progress === 1 && visible < words.length)) {
        const sliceStarted = performance.now();
        previousLimit = limit;
        leading.clear();
        while (visible < words.length && covered + words[visible].length <= limit) {
          const word = words[visible];
          const tone = visible % colors.length;
          const range = word.range(word.length);
          colors[tone].add(range);
          if (word.kind) {
            let group = classes.get(word.kind);
            if (!group) {
              group = { sample: { kind: word.kind, tones: [] }, words: [] };
              classes.set(word.kind, group);
            }
            group.words.push(word.text.normalize("NFKC").toLowerCase());
            hits.push({ sample: group.sample, range, count: group.words.length });
          }
          covered += word.length;
          visible++;
          // When painting genuinely falls behind, return the frame to the
          // browser and finish the remaining ranges without restarting the sweep.
          if (!motion.matches && visible % 32 === 0 && performance.now() - sliceStarted >= 7) break;
        }
        const word = words[visible];
        if (word && limit > covered && limit - covered < word.length)
          leading.add(word.range(limit - covered));
      }
      if (progress === 1 && visible === words.length) {
        const series = wordClasses.flatMap((kind) => {
          const group = classes.get(kind);
          if (!group) return [];
          group.sample.tones = wordTones(group.words);
          return [group.sample];
        });
        setScan("done", progress, series, next);
        revealClasses(hits, now);
        return;
      }
      setScan(scanPhase, Math.min(progress, (covered + (words[visible]?.length ?? 0)) / total));
      frame = requestAnimationFrame(reveal);
    };
    reveal(startedAt);
  };

  const renderPreference = () => {
    toggle?.setAttribute("aria-pressed", String(enabled));
    if (status) status.textContent = !supported ? "不可用" : enabled ? "开启" : "关闭";
  };
  toggle?.addEventListener("click", () => {
    enabled = !enabled;
    lsSet(LS.reticleTokenize, enabled ? "1" : "0");
    renderPreference();
    onPreferenceChange();
  });
  onReaderPreferencesResume([LS.reticleTokenize], (values) => {
    enabled = values.get(LS.reticleTokenize) !== "0";
    renderPreference();
    onPreferenceChange();
  });
  renderPreference();
  return { start, available: () => supported && enabled, close: () => inspection.close() };
}
