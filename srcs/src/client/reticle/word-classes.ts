export const wordClassLabels = {
  noun: "NOUN",
  verb: "VERB",
  auxiliary: "AUX",
  adjective: "ADJ",
  adverb: "ADV",
  pronoun: "PRON",
  determiner: "DET",
  conjunction: "CONJ",
  adposition: "ADP",
  numeral: "NUM",
  classifier: "CLF",
  particle: "PART",
};

export type WordClass = keyof typeof wordClassLabels;
export const wordClasses = Object.keys(wordClassLabels) as WordClass[];
export type WordClassSegment = { segment: string; index: number; isWordLike: boolean; kind?: WordClass };
export const wordInspectionPlaceholder = "\uFFFC";
export const wordInspectionInput = /[a-z0-9０-９\p{Script=Han}]/iu;
