"""Audited Vim 8.0 vimrc subset; no Vim commands are executed during indexing."""

import hashlib
import importlib.metadata
import json
import subprocess
import sys
from pathlib import Path

import tree_sitter_language_pack
from tree_sitter_language_pack import get_parser

NODES = {
    "binary_operation",
    "body",
    "color",
    "comment",
    "filetype_statement",
    "highlight_statement",
    "hl_attribute",
    "hl_group",
    "identifier",
    "if_statement",
    "integer_literal",
    "no_option",
    "option_name",
    "scope",
    "scoped_identifier",
    "script_file",
    "set_item",
    "set_statement",
    "set_value",
    "syntax_statement",
}
ATTRIBUTES = {"ctermbg", "ctermfg", "guibg", "guifg", "cterm", "gui"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def walk(node):
    yield node
    for child in node.named_children:
        yield from walk(child)


def index(request):
    grammar = request["grammar"]
    if (
        grammar.get("version") != "0.13.0"
        or importlib.metadata.version("tree-sitter-language-pack") != "0.13.0"
    ):
        raise ValueError("Vim grammar package differs from frozen configuration")
    binding = Path(tree_sitter_language_pack.__file__).parent / "bindings/vim.abi3.so"
    if sha(binding.read_bytes()) != grammar.get("binarySha256"):
        raise ValueError("Vim grammar binary differs from frozen configuration")
    guide_path = Path(request["guides"])
    guide_bytes = guide_path.read_bytes()
    if sha(guide_bytes) != grammar.get("guidesSha256"):
        raise ValueError("Vim guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if (
        corpus.get("schema") != 1
        or corpus.get("language") != "vimscript"
        or corpus.get("syntaxVersion") != "Vim 8.0 historical vimrc subset"
    ):
        raise ValueError("unsupported Vim guide corpus")
    if set(corpus["guides"]) != {"syntax", "set", "filetype", "if", "version", "highlight", "attribute"}:
        raise ValueError("incomplete Vim command guide set")
    guides = {}
    for key, card in corpus["guides"].items():
        if not card.get("titleZh") or len(card.get("bodyZh", "")) < 80 or not card.get("sources"):
            raise ValueError(f"incomplete Vim knowledge card: {key}")
        identity = sha(
            json.dumps([corpus["syntaxVersion"], key, card], sort_keys=True, ensure_ascii=False).encode()
        )
        guides[key] = {"id": identity, "language": "vimscript", **card}
    if len(corpus.get("options", {})) != 24:
        raise ValueError("Vim historical option set is not fully audited")
    for key, explanation in corpus["options"].items():
        if len(explanation) < 10:
            raise ValueError(f"Vim option explanation too short: {key}")
        card = {
            "titleZh": f"Vim 选项 {key}",
            "bodyZh": f"{explanation} {corpus['guides']['set']['bodyZh']}",
            "sources": corpus["guides"]["set"]["sources"],
        }
        identity = sha(
            json.dumps(
                [corpus["syntaxVersion"], "option", key, card], sort_keys=True, ensure_ascii=False
            ).encode()
        )
        guides[f"option:{key}"] = {"id": identity, "language": "vimscript", **card}
    vim = Path("/usr/bin/vim")
    if (
        sha(vim.read_bytes()) != grammar.get("vimBinarySha256")
        or "VIM - Vi IMproved 8.0"
        not in subprocess.run(
            [str(vim), "--version"], check=True, capture_output=True, text=True, timeout=10
        ).stdout.splitlines()[0]
    ):
        raise ValueError("Vim runtime differs from frozen guide semantics")

    root = Path(request["directory"]).resolve(strict=True)
    files, compiled, symbols, occurrences, dynamic = {}, [], {}, [], []

    for name in sorted(request["files"]):
        if not name or name.startswith("/") or any(p in ("", ".", "..") for p in name.split("/")):
            raise ValueError("unsafe frozen Vimscript path")
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        raw = filename.read_bytes()
        tree = get_parser("vim").parse(raw)
        if tree.root_node.has_error:
            raise ValueError(f"Vim grammar diagnostic: {name}")
        for node in walk(tree.root_node):
            if node.is_missing or node.type not in NODES:
                raise ValueError(f"unaudited Vim syntax: {name}:{node.start_point}:{node.type}")
        files[name] = {"text": raw.decode("utf-8"), "hash": sha(raw), "language": "vimscript"}
        compiled.append(name)

        def occurrence(node, *, symbol=None, guide=None, role=None, name=name, raw=raw):
            if not 0 <= node.start_byte < node.end_byte <= len(raw):
                raise ValueError("Vim source location escaped frozen input")
            occurrences.append(
                {
                    "file": name,
                    "start": node.start_byte,
                    "end": node.end_byte,
                    "symbol" if symbol else "guide": symbol or guides[guide]["id"],
                    "role": role or ("definition" if symbol else "guide"),
                }
            )

        def command(statement, spelling, guide, *, name=name, raw=raw):
            actual = raw[statement.start_byte : statement.start_byte + len(spelling)]
            if actual != spelling:
                raise ValueError(f"unaudited Vim command form: {name}:{statement.start_point}")

            class Span:
                start_byte = statement.start_byte
                end_byte = statement.start_byte + len(spelling)

            occurrence(Span, guide=guide)

        def statement(node, *, name=name, raw=raw):
            if node.type == "comment":
                return
            if node.type == "syntax_statement":
                if raw[node.start_byte : node.end_byte] != b"syntax enable":
                    raise ValueError("unaudited Vim syntax command")
                command(node, b"syntax", "syntax")
            elif node.type == "filetype_statement":
                if raw[node.start_byte : node.end_byte] not in (
                    b"filetype on",
                    b"filetype indent on",
                    b"filetype plugin on",
                    b"filetype plugin indent on",
                ):
                    raise ValueError("unaudited Vim filetype command")
                command(node, b"filetype", "filetype")
            elif node.type == "set_statement":
                command(node, b"set", "set")
                if len(node.named_children) != 1 or node.named_children[0].type != "set_item":
                    raise ValueError("unaudited Vim set arity")
                option = next((child for child in walk(node) if child.type == "option_name"), None)
                if option is None:
                    raise ValueError("Vim option name not structurally parsed")
                key = raw[option.start_byte : option.end_byte].decode("ascii")
                if key not in corpus["options"]:
                    raise ValueError(f"Vim option lacks reviewed meaning: {key}")
                # The option-specific text lives in the asset, not in the provider.
                occurrence(option, guide=f"option:{key}")
            elif node.type == "if_statement":
                command(node, b"if", "if")
                parts = node.named_children
                if (
                    len(parts) != 2
                    or parts[0].type != "binary_operation"
                    or parts[1].type != "body"
                    or raw[parts[0].start_byte : parts[0].end_byte] != b"v:version >= 730"
                ):
                    raise ValueError("unaudited Vim runtime condition")
                version = next((x for x in walk(parts[0]) if x.type == "scoped_identifier"), None)
                if version is None:
                    raise ValueError("Vim version variable was not structurally parsed")
                occurrence(version, guide="version")
                dynamic.append(
                    {
                        "file": name,
                        "start": parts[0].start_byte,
                        "reason": "v:version comes from the reader's Vim runtime; branch and undodir depend on it",
                    }
                )
                for child in parts[1].named_children:
                    statement(child)
            elif node.type == "highlight_statement":
                command(node, b"hi", "highlight")
                parts = node.named_children
                if not parts or parts[0].type != "hl_group":
                    raise ValueError("Vim highlight group missing")
                group = parts[0]
                key = raw[group.start_byte : group.end_byte].decode("ascii")
                identity = sha(json.dumps(["vim-highlight/1", name, key], ensure_ascii=False).encode())
                symbol = symbols.setdefault(
                    identity,
                    {
                        "id": identity,
                        "name": key,
                        "kind": "vim-highlight-group",
                        "language": "vimscript",
                        "status": "static",
                        "definitions": [],
                    },
                )
                location = {"file": name, "start": group.start_byte, "end": group.end_byte}
                if location not in symbol["definitions"]:
                    symbol["definitions"].append(location)
                occurrence(group, symbol=identity)
                for part in parts[1:]:
                    if part.type != "hl_attribute":
                        raise ValueError("unaudited Vim highlight attribute")
                    label = raw[part.start_byte : part.end_byte].split(b"=", 1)[0].decode("ascii")
                    if label not in ATTRIBUTES:
                        raise ValueError(f"unreviewed Vim highlight key: {label}")
                    occurrence(part, guide="attribute")
                dynamic.append(
                    {
                        "file": name,
                        "start": node.start_byte,
                        "reason": "highlight effect depends on terminal/GUI and later runtime colorscheme",
                    }
                )
            else:
                raise ValueError(f"unaudited top-level Vim syntax: {name}:{node.type}")

        for child in tree.root_node.named_children:
            statement(child)
    if (
        sha(binding.read_bytes()) != grammar["binarySha256"]
        or sha(guide_path.read_bytes()) != grammar["guidesSha256"]
        or sha(vim.read_bytes()) != grammar["vimBinarySha256"]
    ):
        raise ValueError("Vim grammar, guide or runtime changed during indexing")
    return {
        "version": 1,
        "backend": "tree-sitter-vimscript/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": list(guides.values()),
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {
            "vimscript": {
                "definition": "local-highlight-groups",
                "references": "dynamic",
                "explain": "audited-subset",
            }
        },
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"Vim index failed: {error}", file=sys.stderr)
        sys.exit(1)
