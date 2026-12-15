"""Frozen CMake source-role adapter; parses, but never configures or executes projects."""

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
    "argument",
    "unquoted_argument",
    "argument_list",
    "identifier",
    "normal_command",
    "variable",
    "variable_ref",
    "normal_var",
    "quoted_argument",
    "quoted_element",
    "body",
    "source_file",
    "endif",
    "endif_command",
    "if",
    "if_command",
    "if_condition",
    "line_comment",
    "endforeach",
    "endforeach_command",
    "foreach",
    "foreach_command",
    "foreach_loop",
    "env_var",
    "else",
    "else_command",
    "escape_sequence",
}
TARGET_DECLARATIONS = {"add_library", "add_executable", "add_custom_target"}
TARGET_CONSUMERS = {
    "target_link_libraries",
    "target_include_directories",
    "target_compile_definitions",
    "add_dependencies",
}
VARIABLE_DECLARATIONS = {"set", "option", "find_library", "find_path", "get_filename_component"}
EXTERNAL = {
    "find_package",
    "find_library",
    "find_path",
    "pkg_check_modules",
    "externalproject_add",
    "externalproject_get_property",
    "execute_process",
    "aux_source_directory",
    "file",
    "include",
    "protobuf_generate_cpp",
    "install",
}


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
        raise ValueError("CMake grammar package differs from frozen configuration")
    binding = Path(tree_sitter_language_pack.__file__).parent / "bindings/cmake.abi3.so"
    if sha(binding.read_bytes()) != grammar.get("binarySha256"):
        raise ValueError("CMake grammar binary differs from frozen configuration")
    guide_path = Path(request["guides"])
    guide_bytes = guide_path.read_bytes()
    if sha(guide_bytes) != grammar.get("guidesSha256"):
        raise ValueError("CMake guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if (
        corpus.get("schema") != 1
        or corpus.get("language") != "cmake"
        or corpus.get("syntaxVersion") != "CMake 3.18.4 historical command subset"
    ):
        raise ValueError("unsupported CMake guide corpus")
    if set(corpus["categories"]) != {"declare", "target", "discover", "flow", "output"} or set(
        corpus["control"]
    ) != {"if", "foreach"}:
        raise ValueError("incomplete CMake guide categories")
    cmake = Path("/usr/bin/cmake")
    if (
        sha(cmake.read_bytes()) != grammar.get("cmakeBinarySha256")
        or subprocess.run(
            [str(cmake), "--version"], check=True, capture_output=True, text=True, timeout=10
        ).stdout.splitlines()[0]
        != "cmake version 3.18.4"
    ):
        raise ValueError("CMake binary differs from frozen configuration")

    def card(key, title, body, url):
        if len(body) < 80:
            raise ValueError(f"CMake guide too short: {key}")
        value = {
            "titleZh": title,
            "bodyZh": body,
            "sources": [{"title": "CMake 3.18 documentation", "url": url}],
        }
        identity = sha(
            json.dumps([corpus["syntaxVersion"], key, value], sort_keys=True, ensure_ascii=False).encode()
        )
        return {"id": identity, "language": "cmake", **value}

    guides = {}
    for name, (category, detail) in corpus["commands"].items():
        if category not in corpus["categories"] or len(detail) < 20:
            raise ValueError(f"incomplete CMake command guide: {name}")
        module = {
            "pkg_check_modules": "FindPkgConfig",
            "externalproject_add": "ExternalProject",
            "externalproject_get_property": "ExternalProject",
            "protobuf_generate_cpp": "FindProtobuf",
        }.get(name)
        url = "https://cmake.org/cmake/help/v3.18/" + (
            f"module/{module}.html" if module else f"command/{name}.html"
        )
        guides[name] = card(name, f"CMake {name}", detail + " " + corpus["categories"][category], url)
    for name, body in corpus["control"].items():
        guides[name] = card(
            "control:" + name,
            f"CMake {name} 控制结构",
            body,
            f"https://cmake.org/cmake/help/v3.18/command/{name}.html",
        )

    root = Path(request["directory"]).resolve(strict=True)
    files, compiled, symbols, occurrences, dynamic = {}, [], {}, [], []
    parsed = []
    for name in sorted(request["files"]):
        if not name or name.startswith("/") or any(p in ("", ".", "..") for p in name.split("/")):
            raise ValueError("unsafe frozen CMake path")
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        raw = filename.read_bytes()
        tree = get_parser("cmake").parse(raw)
        if tree.root_node.has_error:
            raise ValueError(f"CMake grammar diagnostic: {name}")
        for node in walk(tree.root_node):
            if node.is_missing or node.type not in NODES:
                raise ValueError(f"unaudited CMake syntax: {name}:{node.start_point}:{node.type}")
        files[name] = {"text": raw.decode("utf-8"), "hash": sha(raw), "language": "cmake"}
        compiled.append(name)
        parsed.append((name, raw, tree))

    def occurrence(name, node, *, symbol=None, guide=None, role=None):
        if not 0 <= node.start_byte < node.end_byte <= len(files[name]["text"].encode("utf-8")):
            raise ValueError("CMake source location escaped frozen input")
        occurrences.append(
            {
                "file": name,
                "start": node.start_byte,
                "end": node.end_byte,
                "symbol" if symbol else "guide": symbol or guides[guide]["id"],
                "role": role or ("reference" if symbol else "guide"),
            }
        )

    def literal(raw, node):
        data = raw[node.start_byte : node.end_byte]
        return data.decode("utf-8") if re.fullmatch(rb"[A-Za-z_][A-Za-z0-9_:.+-]*", data) else None

    def symbol_id(kind, key, name=None):
        return sha(
            json.dumps(
                ["cmake-local/1", kind, key, name if kind == "variable" else None], ensure_ascii=False
            ).encode()
        )

    def define(kind, key, name, node):
        identity = symbol_id(kind, key, name)
        symbol = symbols.setdefault(
            identity,
            {
                "id": identity,
                "name": key,
                "kind": f"cmake-{kind}",
                "language": "cmake",
                "status": "static",
                "definitions": [],
            },
        )
        location = {"file": name, "start": node.start_byte, "end": node.end_byte}
        if location not in symbol["definitions"]:
            symbol["definitions"].append(location)
        occurrence(name, node, symbol=identity, role="definition")

    # Discover literal declarations before references so file traversal order cannot affect bytes.
    for name, raw, tree in parsed:
        for node in walk(tree.root_node):
            if node.type != "normal_command":
                continue
            parts = node.named_children
            if (
                not 1 <= len(parts) <= 2
                or parts[0].type != "identifier"
                or (len(parts) == 2 and parts[1].type != "argument_list")
            ):
                raise ValueError(f"unaudited CMake command shape: {name}:{node.start_point}")
            command = raw[parts[0].start_byte : parts[0].end_byte].decode("ascii").lower()
            if command not in corpus["commands"]:
                raise ValueError(f"unreviewed CMake command: {name}:{command}")
            args = parts[1].named_children if len(parts) == 2 else []
            if command in TARGET_DECLARATIONS | VARIABLE_DECLARATIONS:
                if not args:
                    raise ValueError(f"CMake {command} lacks its declared name: {name}")
                key = literal(raw, args[0])
                if key:
                    define("target" if command in TARGET_DECLARATIONS else "variable", key, name, args[0])
                else:
                    dynamic.append(
                        {
                            "file": name,
                            "start": args[0].start_byte,
                            "reason": f"{command} declaration name depends on expansion",
                        }
                    )

    for name, raw, tree in parsed:
        for node in walk(tree.root_node):
            if node.type == "normal_command":
                parts = node.named_children
                command = raw[parts[0].start_byte : parts[0].end_byte].decode("ascii").lower()
                occurrence(name, parts[0], guide=command)
                args = parts[1].named_children if len(parts) == 2 else []
                if command in EXTERNAL:
                    dynamic.append(
                        {
                            "file": name,
                            "start": node.start_byte,
                            "reason": (
                                "install destination and source artifacts are resolved at installation time"
                                if command == "install"
                                else f"{command} depends on configuration-time filesystem, environment or external tool inputs"
                            ),
                        }
                    )
                if command == "install":
                    form = literal(raw, args[0]) if args else None
                    if form == "TARGETS":
                        boundary = {
                            "EXPORT",
                            "ARCHIVE",
                            "LIBRARY",
                            "RUNTIME",
                            "OBJECTS",
                            "FRAMEWORK",
                            "BUNDLE",
                            "PRIVATE_HEADER",
                            "PUBLIC_HEADER",
                            "RESOURCE",
                            "INCLUDES",
                            "DESTINATION",
                            "PERMISSIONS",
                            "CONFIGURATIONS",
                            "COMPONENT",
                            "OPTIONAL",
                        }
                        targets = []
                        for arg in args[1:]:
                            key = literal(raw, arg)
                            if key in boundary:
                                break
                            if not key:
                                raise ValueError(f"computed CMake install target needs review: {name}")
                            targets.append((key, arg))
                        if not targets:
                            raise ValueError(f"CMake install TARGETS has no literal target: {name}")
                        for key, arg in targets:
                            identity = symbol_id("target", key)
                            if identity in symbols:
                                occurrence(name, arg, symbol=identity)
                            else:
                                dynamic.append(
                                    {
                                        "file": name,
                                        "start": arg.start_byte,
                                        "reason": f"install target {key} is external or not declared in the frozen CMake files",
                                    }
                                )
                    elif form != "DIRECTORY":
                        raise ValueError(f"unreviewed CMake install form: {name}:{form}")
                if command in TARGET_CONSUMERS and args:
                    key = literal(raw, args[0])
                    identity = symbol_id("target", key) if key else None
                    if identity in symbols:
                        occurrence(name, args[0], symbol=identity)
                    else:
                        dynamic.append(
                            {
                                "file": name,
                                "start": args[0].start_byte,
                                "reason": f"{command} target is imported, generated or not declared in frozen CMake files",
                            }
                        )
                if command in {"target_link_libraries", "add_dependencies"}:
                    for arg in args[1:]:
                        key = literal(raw, arg)
                        identity = symbol_id("target", key) if key else None
                        if identity in symbols:
                            occurrence(name, arg, symbol=identity)
                        elif key not in {"PRIVATE", "PUBLIC", "INTERFACE"}:
                            dynamic.append(
                                {
                                    "file": name,
                                    "start": arg.start_byte,
                                    "reason": "link or dependency item may be external, generated or a platform library",
                                }
                            )
            elif node.type in {"if_command", "foreach_command"}:
                control = "if" if node.type == "if_command" else "foreach"
                token = next((c for c in node.named_children if c.type == control), None)
                if token is None:
                    raise ValueError(f"CMake {control} token missing")
                occurrence(name, token, guide=control)
                dynamic.append(
                    {
                        "file": name,
                        "start": node.start_byte,
                        "reason": f"{control} evaluates configuration-time values; active body is not guessed",
                    }
                )
            elif node.type == "variable_ref":
                variable = next((c for c in walk(node) if c.type == "variable"), None)
                if variable is None:
                    raise ValueError("unreviewed CMake variable reference")
                key = raw[variable.start_byte : variable.end_byte].decode("utf-8")
                if node.named_children[0].type == "env_var":
                    dynamic.append(
                        {
                            "file": name,
                            "start": node.start_byte,
                            "reason": f"environment variable {key} is supplied at configuration time",
                        }
                    )
                else:
                    identity = symbol_id("variable", key, name)
                    if identity in symbols:
                        occurrence(name, variable, symbol=identity)
                    else:
                        dynamic.append(
                            {
                                "file": name,
                                "start": node.start_byte,
                                "reason": f"CMake variable {key} may be built-in, cached or inherited from another directory",
                            }
                        )
    if (
        sha(binding.read_bytes()) != grammar["binarySha256"]
        or sha(guide_path.read_bytes()) != grammar["guidesSha256"]
        or sha(cmake.read_bytes()) != grammar["cmakeBinarySha256"]
    ):
        raise ValueError("CMake grammar, guides or toolchain changed during indexing")
    return {
        "version": 1,
        "backend": "tree-sitter-cmake/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": list(guides.values()),
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {
            "cmake": {
                "definition": "literal-local",
                "references": "dynamic",
                "explain": "audited-command-subset",
            }
        },
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"CMake index failed: {error}", file=sys.stderr)
        sys.exit(1)
