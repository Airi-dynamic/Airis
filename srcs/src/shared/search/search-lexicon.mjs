const order = (a, b) => a.d - b.d || a.text.localeCompare(b.text);
function retain(found, word, distance, count) {
  if (found.some((entry) => entry.text === word)) return;
  const entry = { text: word, kind: "typo", d: distance };
  let at = 0;
  while (at < found.length && order(found[at], entry) <= 0) at++;
  if (at >= count) return;
  found.splice(at, 0, entry);
  if (found.length > count) found.pop();
}
/** Only the nearest choices affect expansion. A streamed vocabulary needs no
 * all-word set or trie; repeated words cannot displace distinct candidates. */
export class SearchVocabularyCandidates {
  constructor(terms) {
    this.terms = [...new Set(terms)].map((term) => ({
      term,
      limit: term.length >= 8 ? 2 : 1,
      found: [],
    }));
  }
  add(word) {
    for (const { term, limit, found } of this.terms) {
      if (word === term || Math.abs(word.length - term.length) > limit) continue;
      let previous = Array.from({ length: term.length + 1 }, (_, i) => i);
      for (let at = 0; at < word.length; at++) {
        const row = [at + 1];
        for (let i = 1; i <= term.length; i++)
          row[i] = Math.min(
            row[i - 1] + 1,
            previous[i] + 1,
            previous[i - 1] + (word[at] === term[i - 1] ? 0 : 1),
          );
        previous = row;
        if (Math.min(...row) > limit) break;
      }
      if (previous[term.length] <= limit) retain(found, word, previous[term.length], 16);
    }
  }
  words() {
    return [...new Set(this.terms.flatMap(({ found }) => found.map(({ text }) => text)))];
  }
}

/** Immutable trie. Bounded Levenshtein rows prune entire dictionary branches. */
export class SearchLexicon {
  root = { children: new Map(), word: "" };
  constructor(words = []) {
    for (const word of words) {
      let node = this.root;
      for (const char of word) {
        if (!node.children.has(char)) node.children.set(char, { children: new Map(), word: "" });
        node = node.children.get(char);
      }
      node.word = word;
    }
  }
  near(term, limit, count = 16) {
    const found = [],
      initial = Array.from({ length: term.length + 1 }, (_, i) => i);
    const visit = (node, char, previous) => {
      const row = [previous[0] + 1];
      for (let i = 1; i <= term.length; i++)
        row[i] = Math.min(row[i - 1] + 1, previous[i] + 1, previous[i - 1] + (char === term[i - 1] ? 0 : 1));
      if (node.word && node.word !== term && row[term.length] <= limit)
        retain(found, node.word, row[term.length], count);
      if (Math.min(...row) <= limit) for (const [next, child] of node.children) visit(child, next, row);
    };
    for (const [char, node] of this.root.children) visit(node, char, initial);
    return found;
  }
}
