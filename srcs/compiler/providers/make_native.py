"""Fail-closed GNU Make source relations and offline guide cards.

This never executes Make, expands a wildcard, or infers shell dependencies.
Local declarations are navigation targets; runtime values remain dynamic.
"""

import hashlib
import importlib.metadata
import json
import re
import subprocess
import sys
from pathlib import Path

import tree_sitter_language_pack
from tree_sitter_language_pack import get_parser

NODES = {
    "arguments",
    "automatic_variable",
    "comment",
    "concatenation",
    "escape",
    "function_call",
    "makefile",
    "pattern_list",
    "prerequisites",
    "recipe",
    "recipe_line",
    "rule",
    "shell_command",
    "shell_function",
    "shell_text",
    "targets",
    "text",
    "variable_assignment",
    "variable_reference",
    "word",
}
FUNCTIONS = {"wildcard", "firstword", "subst", "notdir", "addprefix"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def walk(root):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def index(request):
    grammar = request["grammar"]
    if (
        grammar.get("version") != "0.13.0"
        or importlib.metadata.version("tree-sitter-language-pack") != "0.13.0"
    ):
        raise ValueError("Make grammar package differs from frozen configuration")
    binding = Path(tree_sitter_language_pack.__file__).parent / "bindings/make.abi3.so"
    if sha(binding.read_bytes()) != grammar.get("binarySha256"):
        raise ValueError("Make grammar binary differs from frozen configuration")
    guide_path = Path(request["guides"])
    guide_bytes = guide_path.read_bytes()
    if sha(guide_bytes) != grammar.get("guidesSha256"):
        raise ValueError("Make guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if (
        corpus.get("schema") != 1
        or corpus.get("language") != "make"
        or corpus.get("syntaxVersion") != "GNU Make 4.1 audited subset"
    ):
        raise ValueError("unsupported Make guide corpus")
    expected_cards = {
        "variable",
        "rule",
        "recipe",
        ".PHONY",
        "automatic",
        "shell",
        "wildcard",
        "firstword",
        "subst",
        "notdir",
        "addprefix",
        "pattern",
    }
    if set(corpus["guides"]) != expected_cards:
        raise ValueError("Make guide corpus does not cover the audited syntax")
    guides = {}
    for key, card in corpus["guides"].items():
        if not card.get("titleZh") or len(card.get("bodyZh", "")) < 80 or not card.get("sources"):
            raise ValueError(f"incomplete Make knowledge card: {key}")
        identity = sha(
            json.dumps([corpus["syntaxVersion"], key, card], sort_keys=True, ensure_ascii=False).encode()
        )
        guides[key] = {"id": identity, "language": "make", **card}
    make_binary = Path(grammar.get("makeCommand", "/usr/bin/make"))
    if not make_binary.is_absolute() or make_binary.resolve(strict=True) != make_binary:
        raise ValueError("GNU Make requires an exact runtime path")
    if (
        sha(make_binary.read_bytes()) != grammar.get("makeBinarySha256")
        or subprocess.run(
            [str(make_binary), "--version"], check=True, capture_output=True, text=True, timeout=10
        ).stdout.splitlines()[0]
        != "GNU Make 4.1"
    ):
        raise ValueError("GNU Make toolchain differs from frozen guide semantics")

    root = Path(request["directory"]).resolve(strict=True)
    parser = get_parser("make")
    files, compiled, symbols, occurrences, dynamic = {}, [], {}, [], []

    def occurrence(name, start, end, *, symbol=None, guide=None, role=None):
        if not 0 <= start < end <= len(files[name]["text"].encode("utf-8")):
            raise ValueError("Make source location escaped the frozen input")
        occurrences.append(
            {
                "file": name,
                "start": start,
                "end": end,
                "symbol" if symbol else "guide": symbol or guides[guide]["id"],
                "role": role or ("reference" if symbol else "guide"),
            }
        )

    def reason(name, node, message):
        dynamic.append({"file": name, "start": node.start_byte, "reason": message})

    for name in sorted(request["files"]):
        if not name or name.startswith("/") or any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError("unsafe frozen Makefile path")
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        raw = filename.read_bytes()
        source = raw.decode("utf-8")
        # tree-sitter-make 0.13.0 rejects an otherwise valid final recipe
        # without a newline. The terminator exists only in the parser input;
        # emitted files, hashes and source offsets always use the Git blob.
        parser_input = raw if raw.endswith(b"\n") else raw + b"\n"
        tree = parser.parse(parser_input)
        if tree.root_node.has_error:
            raise ValueError(f"Make grammar diagnostic: {name}")
        for node in walk(tree.root_node):
            if node.start_byte > len(raw) or node.end_byte > len(parser_input):
                raise ValueError(f"Make parse node escaped frozen source: {name}")
            if node.is_missing or node.type not in NODES:
                raise ValueError(f"unaudited Make syntax: {name}:{node.start_point}:{node.type}")
        files[name] = {"text": source, "hash": sha(raw), "language": "make"}
        compiled.append(name)
        local = {}

        def define(kind, key, node, *, local=local, name=name):
            identity = sha(json.dumps(["make-local/1", name, kind, key], ensure_ascii=False).encode())
            symbol = symbols.get(identity)
            location = {"file": name, "start": node.start_byte, "end": node.end_byte}
            if symbol is None:
                symbol = {
                    "id": identity,
                    "name": key,
                    "kind": kind,
                    "language": "make",
                    "status": "static",
                    "definitions": [],
                }
                symbols[identity] = symbol
            if location not in symbol["definitions"]:
                symbol["definitions"].append(location)
            occurrence(name, node.start_byte, node.end_byte, symbol=identity, role="definition")
            local[(kind, key)] = identity

        for statement in tree.root_node.named_children:
            if statement.type == "variable_assignment":
                var = statement.child_by_field_name("name")
                if var is None or var.type != "word":
                    raise ValueError(f"computed Make variable names need a scope adapter: {name}")
                key = raw[var.start_byte : var.end_byte].decode("utf-8")
                define("make-variable", key, var)
                operator = raw[var.end_byte : statement.end_byte]
                marker = operator.find(b"=")
                if marker < 0:
                    raise ValueError("Make assignment lacks a structural operator")
                at = var.end_byte + marker
                occurrence(name, at, at + 1, guide="variable")
            elif statement.type == "rule":
                target = next((node for node in statement.named_children if node.type == "targets"), None)
                if target is None or not target.named_children:
                    raise ValueError(f"Make rule has no structural target: {name}")
                for node in target.named_children:
                    value = raw[node.start_byte : node.end_byte].decode("utf-8")
                    if node.type == "word" and value == ".PHONY":
                        occurrence(name, node.start_byte, node.end_byte, guide=".PHONY")
                    elif node.type == "word" and "%" not in value:
                        define("make-target", value, node)
                    elif "%" in value or node.type in ("variable_reference", "concatenation"):
                        if b"%" in raw[node.start_byte : node.end_byte]:
                            at = raw.index(b"%", node.start_byte, node.end_byte)
                            occurrence(name, at, at + 1, guide="pattern")
                        reason(name, node, "target identity depends on Make pattern/variable expansion")
                    else:
                        raise ValueError(f"unaudited Make target syntax: {name}:{node.type}")
                colon = raw.find(b":", target.end_byte, statement.end_byte)
                if colon >= 0:
                    occurrence(name, colon, colon + 1, guide="rule")
            elif statement.type != "comment":
                raise ValueError(f"unaudited top-level Make statement: {name}:{statement.type}")

        for node in walk(tree.root_node):
            value = raw[node.start_byte : node.end_byte]
            if node.type == "variable_reference":
                target = node.named_children
                if len(target) != 1 or target[0].type != "word":
                    raise ValueError(f"computed Make variable reference needs scope handling: {name}")
                var = target[0]
                key = raw[var.start_byte : var.end_byte].decode("utf-8")
                identity = local.get(("make-variable", key))
                if identity:
                    occurrence(name, var.start_byte, var.end_byte, symbol=identity)
                else:
                    reason(
                        name,
                        var,
                        f"{key}: variable may come from environment, command line, builtin or another Makefile",
                    )
            elif node.type == "automatic_variable":
                if value not in (b"$@", b"$*"):
                    raise ValueError(f"unreviewed Make automatic variable: {name}:{value!r}")
                occurrence(name, node.start_byte, node.end_byte, guide="automatic")
                reason(
                    name, node, "automatic variable is bound only after a concrete target/rule is selected"
                )
            elif node.type == "function_call":
                match = re.match(rb"^\$\(([A-Za-z0-9_-]+)", value)
                if not match or match.group(1).decode("ascii") not in FUNCTIONS:
                    raise ValueError(f"unreviewed Make function: {name}:{value[:60]!r}")
                function = match.group(1).decode("ascii")
                occurrence(
                    name, node.start_byte + 2, node.start_byte + 2 + len(match.group(1)), guide=function
                )
                if function == "wildcard":
                    reason(name, node, "wildcard depends on directory members at Make expansion time")
            elif node.type == "shell_function":
                if not value.startswith(b"$(shell "):
                    raise ValueError(f"unreviewed Make shell function form: {name}")
                occurrence(name, node.start_byte + 2, node.start_byte + 7, guide="shell")
                reason(name, node, "shell function executes an external command at expansion time")
            elif node.type == "recipe_line":
                if not value.strip():
                    continue
                offset = len(value) - len(value.lstrip(b" \t@-+"))
                if offset >= len(value):
                    raise ValueError(f"empty Make recipe command: {name}")
                occurrence(name, node.start_byte + offset, node.start_byte + offset + 1, guide="recipe")
                reason(
                    name,
                    node,
                    "recipe is executed by a shell; external command and filesystem effects are dynamic",
                )
            elif node.type == "prerequisites":
                for part in node.named_children:
                    if part.type != "word":
                        continue
                    key = raw[part.start_byte : part.end_byte].decode("utf-8")
                    if "%" in key:
                        occurrence(name, part.start_byte, part.end_byte, guide="pattern")
                        reason(name, part, "pattern prerequisite depends on the selected target stem")
                    elif identity := local.get(("make-target", key)):
                        occurrence(name, part.start_byte, part.end_byte, symbol=identity)
                    else:
                        reason(
                            name,
                            part,
                            f"{key}: prerequisite may be a source file or a target in another Makefile",
                        )
    if (
        sha(binding.read_bytes()) != grammar["binarySha256"]
        or sha(guide_path.read_bytes()) != grammar["guidesSha256"]
        or sha(make_binary.read_bytes()) != grammar["makeBinarySha256"]
    ):
        raise ValueError("Make grammar, guide or toolchain changed during indexing")
    return {
        "version": 1,
        "backend": "tree-sitter-make/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": list(guides.values()),
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {"make": {"definition": "complete", "references": "dynamic", "explain": "complete"}},
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"Make index failed: {error}", file=sys.stderr)
        sys.exit(1)
