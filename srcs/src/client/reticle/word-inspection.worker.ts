import { contextualWords } from "./word-inspection-model";
import { wordInspectionInput, type WordClassSegment } from "./word-classes";

export type WordInspectionRequest = { id: number; passages: string[] };
type TaggedPassages = (WordClassSegment[] | null)[];
export type WordInspectionResult = { id: number; words: TaggedPassages | null };

self.onmessage = ({ data: { id, passages } }: MessageEvent<WordInspectionRequest>) => {
  let words: WordInspectionResult["words"];
  try {
    words = passages.map((text) => (wordInspectionInput.test(text) ? contextualWords(text) : null));
  } catch {
    words = null;
  }
  self.postMessage({ id, words } satisfies WordInspectionResult);
};
