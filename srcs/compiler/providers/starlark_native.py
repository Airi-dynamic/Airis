"""Fail-closed BUILD-file roles for a frozen project, without executing Bazel.

Only native targets in the same BUILD file receive proven label links. External
rules and repositories remain explicit dynamic boundaries until their exact
toolchain/dependency sources are independently frozen.
"""

import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path

import tree_sitter_language_pack
from tree_sitter_language_pack import get_parser

NODES = {
    "module",
    "expression_statement",
    "call",
    "identifier",
    "argument_list",
    "string",
    "string_start",
    "string_content",
    "string_end",
    "keyword_argument",
    "list",
    "comment",
}
NATIVE_RULES = {"proto_library", "filegroup"}
RULE_ATTRIBUTES = {
    "name",
    "srcs",
    "proto",
    "deps",
    "embed",
    "compilers",
    "visibility",
    "tags",
    "importpath",
    "import_prefix",
    "strip_import_prefix",
}
LABEL_ATTRIBUTES = {"proto", "deps", "embed", "compilers"}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def all_nodes(root):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def index(request):
    grammar = request["grammar"]
    if (
        importlib.metadata.version("tree-sitter-language-pack") != grammar["version"]
        or grammar["version"] != "0.13.0"
    ):
        raise ValueError("Starlark grammar package differs from frozen configuration")
    binding = Path(tree_sitter_language_pack.__file__).parent / "bindings/starlark.abi3.so"
    if sha(binding.read_bytes()) != grammar["binarySha256"]:
        raise ValueError("Starlark grammar binary differs from frozen configuration")
    guide_path = Path(request["guides"])
    guide_bytes = guide_path.read_bytes()
    if sha(guide_bytes) != grammar["guidesSha256"]:
        raise ValueError("Starlark guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if corpus.get("schema") != 1 or corpus.get("language") != "starlark" or not corpus.get("syntaxVersion"):
        raise ValueError("unsupported Starlark guide schema")
    guides = {}
    for keyword, card in corpus["guides"].items():
        if not card.get("titleZh") or len(card.get("bodyZh", "")) < 80 or not card.get("sources"):
            raise ValueError(f"incomplete Starlark knowledge card: {keyword}")
        identity = sha(
            json.dumps([corpus["syntaxVersion"], keyword, card], ensure_ascii=False, sort_keys=True).encode()
        )
        guides[keyword] = {"id": identity, "language": "starlark", **card}
    if set(guides) != {"load", "glob", "proto_library", "filegroup", "visibility"}:
        raise ValueError("Starlark guide corpus is missing a reviewed builtin")

    root = Path(request["directory"]).resolve(strict=True)
    parser = get_parser("starlark")
    files, parsed, compiled, symbols, occurrences, dynamic = {}, [], [], {}, [], []

    def occurrence(file, node, *, symbol=None, guide=None, role=None):
        item = {"file": file, "start": node.start_byte, "end": node.end_byte, "role": role}
        item["guide" if guide else "symbol"] = guide or symbol
        occurrences.append(item)

    def reason(file, node, message):
        dynamic.append({"file": file, "start": node.start_byte, "reason": message})

    def text(raw, node):
        return raw[node.start_byte : node.end_byte].decode("utf-8")

    def literal(raw, node):
        if node is None or node.type != "string":
            raise ValueError("BUILD label/name must be a literal string")
        value = raw[node.start_byte : node.end_byte]
        if len(value) < 2 or value[:1] not in (b"'", b'"') or value[-1:] != value[:1] or b"\\" in value:
            raise ValueError("escaped/multiline BUILD strings need explicit role handling")
        return value[1:-1].decode("utf-8"), type(
            "Span", (), {"start_byte": node.start_byte + 1, "end_byte": node.end_byte - 1}
        )()

    def args_for(raw, call):
        arguments = call.child_by_field_name("arguments")
        if arguments is None or arguments.type != "argument_list":
            raise ValueError("BUILD call has no structural argument list")
        result = {}
        for arg in arguments.named_children:
            if arg.type != "keyword_argument":
                raise ValueError("BUILD rule requires named literal attributes")
            key = arg.child_by_field_name("name")
            value = arg.child_by_field_name("value")
            if key is None or value is None or key.type != "identifier":
                raise ValueError("BUILD rule attribute is not structurally available")
            name = text(raw, key)
            if name not in RULE_ATTRIBUTES or name in result:
                raise ValueError(f"unknown/duplicate BUILD rule attribute: {name}")
            result[name] = (value, key)
        return result

    for name in sorted(request["files"]):
        if name.startswith("/") or any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError("unsafe frozen BUILD path")
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        raw = filename.read_bytes()
        source = raw.decode("utf-8")
        tree = parser.parse(raw)
        if tree.root_node.has_error:
            raise ValueError(f"Starlark grammar diagnostic: {name}")
        for node in all_nodes(tree.root_node):
            if node.is_missing or node.type not in NODES:
                raise ValueError(f"unaudited Starlark syntax: {name}:{node.start_point}: {node.type}")
        files[name] = {"text": source, "hash": sha(raw), "language": "starlark"}
        compiled.append(name)
        imports, calls, targets = {}, [], {}
        for statement in tree.root_node.named_children:
            if statement.type == "comment":
                continue
            if statement.type != "expression_statement" or len(statement.named_children) != 1:
                raise ValueError(f"unaudited BUILD top-level statement: {name}:{statement.start_point}")
            call = statement.named_children[0]
            if call.type != "call":
                raise ValueError("BUILD top-level expression is not a call")
            function = call.child_by_field_name("function")
            if function is None or function.type != "identifier":
                raise ValueError("BUILD call function is not a direct identifier")
            function_name = text(raw, function)
            if function_name == "load":
                occurrence(name, function, guide=guides["load"]["id"], role="guide")
                arguments = call.child_by_field_name("arguments")
                if arguments is None or len(arguments.named_children) < 2:
                    raise ValueError("load requires a module and imported symbols")
                module_node = arguments.named_children[0]
                module, module_span = literal(raw, module_node)
                if not module.startswith(("@", "//")):
                    raise ValueError("local load needs a separately verified .bzl source")
                reason(
                    name,
                    module_span,
                    f"external Bazel module {module} has no frozen repository/toolchain binding",
                )
                for imported in arguments.named_children[1:]:
                    imported_name, span = literal(raw, imported)
                    if (
                        imported_name in imports
                        or imported_name in NATIVE_RULES
                        or imported_name in ("load", "glob")
                    ):
                        raise ValueError(f"ambiguous BUILD import: {imported_name}")
                    imports[imported_name] = module
                    reason(name, span, f"{imported_name} is imported from unfrozen external module {module}")
                continue
            if function_name not in NATIVE_RULES and function_name not in imports:
                raise ValueError(f"unbound BUILD rule call: {name}:{function_name}")
            args = args_for(raw, call)
            if "name" not in args:
                raise ValueError(f"BUILD rule has no name: {name}:{function_name}")
            target_name, target_span = literal(raw, args["name"][0])
            if not target_name or "/" in target_name or ":" in target_name or target_name in targets:
                raise ValueError(f"invalid/duplicate BUILD target: {name}:{target_name}")
            if function_name in NATIVE_RULES:
                occurrence(name, function, guide=guides[function_name]["id"], role="guide")
                identity = sha(json.dumps(["starlark-target/1", name, target_name]).encode())
                symbols[identity] = {
                    "id": identity,
                    "name": target_name,
                    "kind": "bazel-target",
                    "language": "starlark",
                    "status": "static",
                    "definitions": [
                        {"file": name, "start": target_span.start_byte, "end": target_span.end_byte}
                    ],
                }
                occurrence(name, target_span, symbol=identity, role="definition")
                targets[target_name] = identity
            else:
                targets[target_name] = None
                reason(
                    name,
                    function,
                    f"{function_name} comes from {imports[function_name]}; rule/macro behavior is not frozen",
                )
                reason(
                    name,
                    target_span,
                    f"target {target_name} is declared through an unfrozen external rule/macro",
                )
            calls.append((function_name, call, args))
        parsed.append((name, raw, imports, calls, targets))

    for name, raw, _imports, calls, targets in parsed:
        package = str(Path(name).parent)
        for _function_name, _call, args in calls:
            for key, (value, key_node) in args.items():
                if key == "name":
                    continue
                if key == "visibility":
                    occurrence(name, key_node, guide=guides["visibility"]["id"], role="guide")
                if value.type == "call":
                    function = value.child_by_field_name("function")
                    if key != "srcs" or function is None or text(raw, function) != "glob":
                        raise ValueError(f"unaudited BUILD computed attribute: {name}:{key}")
                    occurrence(name, function, guide=guides["glob"]["id"], role="guide")
                    reason(
                        name, function, "glob membership needs the exact Bazel package/toolchain semantics"
                    )
                    arguments = value.child_by_field_name("arguments")
                    if (
                        arguments is None
                        or len(arguments.named_children) != 1
                        or arguments.named_children[0].type != "list"
                    ):
                        raise ValueError("BUILD glob needs a reviewed literal include list")
                    for pattern in arguments.named_children[0].named_children:
                        literal(raw, pattern)
                    continue
                values = value.named_children if value.type == "list" else [value]
                if value.type not in ("string", "list"):
                    raise ValueError(f"unaudited BUILD attribute value: {name}:{key}:{value.type}")
                for item in values:
                    label, span = literal(raw, item)
                    if key not in LABEL_ATTRIBUTES and key != "srcs":
                        continue
                    if label.startswith(":"):
                        target = targets.get(label[1:])
                        if target:
                            occurrence(name, span, symbol=target, role="reference")
                        elif label[1:] in targets:
                            reason(name, span, f"{label} is declared by an unfrozen external rule/macro")
                        else:
                            raise ValueError(f"unknown same-package BUILD label: {name}:{label}")
                    elif label.startswith(("@", "//")):
                        reason(name, span, f"{label} resolves outside this frozen BUILD package")
                    elif key == "srcs":
                        if (
                            not label
                            or label.startswith("/")
                            or any(part in ("", ".", "..") for part in label.split("/"))
                        ):
                            raise ValueError(f"unsafe BUILD source label: {label}")
                        source = (root / package / label).resolve(strict=True)
                        source.relative_to(root)
                        reason(
                            name,
                            span,
                            f"{label} is a verified source-file label; cross-language roles are indexed by its own provider",
                        )
                    else:
                        raise ValueError(f"invalid BUILD target label: {name}:{label}")
    if (
        sha(binding.read_bytes()) != grammar["binarySha256"]
        or sha(guide_path.read_bytes()) != grammar["guidesSha256"]
    ):
        raise ValueError("Starlark grammar or guide corpus changed during prebuild")
    return {
        "version": 1,
        "backend": "tree-sitter-starlark/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": list(guides.values()),
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {
            "starlark": {"definition": "dynamic", "references": "dynamic", "explain": "complete"}
        },
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"Starlark index failed: {error}", file=sys.stderr)
        sys.exit(1)
