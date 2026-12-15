# /// script
# requires-python = ">=3.12"
# dependencies = ["python-crfsuite==0.9.12"]
# ///
"""Train the reader's joint word segmentation and POS model.

Supply the Chinese GSDSimp and English EWT r2.18 split directories, each
containing train.conllu, followed by the output TypeScript path. The technical
sample file beside this script contains manually labeled training sentences.
Development and test splits are reserved for model selection and evaluation.
"""

import argparse
import base64
import gzip
import json
import re
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

import pycrfsuite

han = r"\u3007\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323af"
english = r"A-Za-z"
number = r"[0-9０-９]+(?:[.,．，][0-9０-９]+)*"
atoms = re.compile(
    rf"[{han}]|(?ai:[a-z]+?(?=n['’]t(?![a-z]))|n['’]t(?![a-z])|['’](?:ll|re|ve|[dms])(?![a-z]))"
    rf"|{number}|[{english}0-9]+(?:[._-][{english}0-9]+)*|[^\s]"
)
latin = re.compile(rf"[{english}]")
han_unit = re.compile(rf"[{han}]")
number_unit = re.compile(number)
object_token = "\ufffc"
display_tag = {
    "NOUN": "noun",
    "PROPN": "noun",
    "VERB": "verb",
    "AUX": "auxiliary",
    "ADJ": "adjective",
    "ADV": "adverb",
    "PRON": "pronoun",
    "CCONJ": "conjunction",
    "SCONJ": "conjunction",
    "ADP": "adposition",
    "NUM": "numeral",
    "CLF": "classifier",
    "PART": "particle",
    "DET": "determiner",
}


def ud_sentences(directory):
    for block in (directory / "train.conllu").read_text().split("\n\n"):
        sentence = []
        for line in block.splitlines():
            row = line.split("\t")
            if row[0].isdigit():
                tag = "CLF" if row[4] == "NNB" or row[7].startswith("clf") else row[3]
                sentence.append((row[1], tag))
        if sentence:
            yield sentence


def technical_sentences():
    for line in Path(__file__).with_name("pos-technical-corpus.txt").read_text().splitlines():
        if line and not line.startswith("#"):
            yield [tuple(word.rsplit("/", 1)) for word in line.split()]


def training_example(sentence):
    units, labels, words = [], [], []
    for text, tag in sentence:
        pieces = atoms.findall(text)
        if not pieces:
            continue
        kind = display_tag.get(tag, "_")
        units.extend(pieces)
        labels.extend([f"B:{kind}"] + ["I"] * (len(pieces) - 1))
        if 2 <= len(pieces) <= 6 and all(han_unit.fullmatch(piece) for piece in pieces):
            words.append((text, kind))
    return units, labels, words


def symbol(unit):
    if number_unit.fullmatch(unit):
        return "#"
    return "@" if latin.search(unit) or unit == object_token else unit


def lower(unit):
    return unit.lower().replace("’", "'")


def shape(unit):
    if number_unit.fullmatch(unit):
        return "digit"
    if han_unit.fullmatch(unit):
        return "han"
    if not latin.search(unit):
        return "other"
    if unit == unit.upper():
        return "caps"
    if unit[0].isupper():
        return "title"
    return "lower" if unit == unit.lower() else "mixed"


def lexical_hints(units, lexicon):
    hints = [set() for _ in units]
    for start, unit in enumerate(units):
        if not han_unit.fullmatch(unit):
            continue
        word = unit
        for end in range(start + 1, min(len(units), start + 6)):
            if not han_unit.fullmatch(units[end]):
                break
            word += units[end]
            kinds = lexicon.get(word)
            if kinds is None:
                continue
            for index in range(start, end + 1):
                role = "b" if index == start else "e" if index == end else "i"
                hints[index].add(f"lex={role}{end - start + 1}")
                hints[index].add(f"span={role}:{word}")
                for kind in kinds:
                    hints[index].add(f"tag={role}:{kind}")
    return hints


def feature_rows(units, lexicon):
    padded = ["^", "^", "^"] + [symbol(unit) for unit in units] + ["$", "$", "$"]
    hints = lexical_hints(units, lexicon)
    for i, unit in enumerate(units):
        u, a, b, c, d, e, v = padded[i : i + 7]
        row = [
            "bias",
            "a=" + a,
            "b=" + b,
            "c=" + c,
            "d=" + d,
            "e=" + e,
            "ab=" + a + b,
            "bc=" + b + c,
            "cd=" + c + d,
            "de=" + d + e,
            "bd=" + b + d,
            "abc=" + a + b + c,
            "bcd=" + b + c + d,
            "cde=" + c + d + e,
            "uc=" + u + c,
            "cv=" + c + v,
            "shape=" + shape(unit),
            *sorted(hints[i]),
        ]
        for j in range(max(0, i - 2), min(len(units), i + 3)):
            other = units[j]
            if latin.search(other):
                row.append(f"word{j - i}={lower(other)}")
        if latin.search(unit) and len(unit) >= 3:
            word = lower(unit)
            for length in (2, 3, 4):
                row.extend(("prefix=" + word[:length], "suffix=" + word[-length:]))
        yield row


def train_model(examples):
    lexicon_counts = defaultdict(Counter)
    for _, _, words in examples:
        for word, kind in words:
            lexicon_counts[word][kind] += 1
    lexicon = {
        word: [kind for kind, count in counts.most_common(2) if count * 4 >= counts.total()]
        for word, counts in lexicon_counts.items()
        if counts.total() >= 4
    }
    records = [(list(feature_rows(units, lexicon)), labels) for units, labels, _ in examples]
    frequencies = Counter(f for rows, _ in records for row in rows for f in row)
    trainer = pycrfsuite.Trainer(verbose=True)
    for rows, labels in records:
        trainer.append([[f for f in row if frequencies[f] >= 4] for row in rows], labels)
    trainer.set_params({"c1": 0.5, "c2": 0.22, "max_iterations": 110, "feature.possible_transitions": True})
    with tempfile.TemporaryDirectory() as temp:
        model_path = str(Path(temp) / "pos.crfsuite")
        trainer.train(model_path)
        tagger = pycrfsuite.Tagger()
        tagger.open(model_path)
        info = tagger.info()
        labels = tagger.labels()
    ids = {label: i for i, label in enumerate(labels)}
    weights = {}
    for (feature, label), value in info.state_features.items():
        score = round(value * 32)
        if score:
            weights.setdefault(feature, []).extend((ids[label], score))
    transitions = [round(info.transitions.get((a, b), 0) * 32) for a in labels for b in labels]
    return [labels, transitions, weights, lexicon]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zh", type=Path)
    parser.add_argument("en", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--technical-weight", type=int, default=10, help="Repeat the small technical training split"
    )
    args = parser.parse_args()
    examples = [
        training_example(sentence) for directory in (args.zh, args.en) for sentence in ud_sentences(directory)
    ]
    examples.extend(
        [training_example(sentence) for sentence in technical_sentences()] * args.technical_weight
    )
    model = train_model(examples)
    packed = gzip.compress(json.dumps(model, ensure_ascii=False, separators=(",", ":")).encode(), mtime=0)
    encoded = base64.b64encode(packed).decode("ascii")
    notice = """/*! Joint word segmentation and POS weights · trained on Universal Dependencies r2.18 · CC BY-SA 4.0
 * Chinese GSDSimp (Qi, Yasuoka and GSD contributors): https://github.com/UniversalDependencies/UD_Chinese-GSDSimp/tree/r2.18
 * English EWT (Silveira, Dozat and EWT contributors): https://github.com/UniversalDependencies/UD_English-EWT/tree/r2.18
 * Technical training examples: srcs/tools/pos-technical-corpus.txt
 * License: https://creativecommons.org/licenses/by-sa/4.0/
 */\n"""
    lines = [f"  {json.dumps(encoded[i : i + 120])},\n" for i in range(0, len(encoded), 120)]
    args.output.write_text(
        notice + "const model = [\n" + "".join(lines) + '].join("");\nexport default model;\n'
    )


if __name__ == "__main__":
    main()
