"""Fail-closed Dockerfile syntax/role adapter for frozen project snapshots.

Shell commands, build context and external images are explicitly dynamic; this
adapter never executes them or infers a repository definition from their text.
"""

import hashlib
import importlib.metadata
import json
import re
import sys
from pathlib import Path

import tree_sitter_language_pack
from tree_sitter_language_pack import get_parser

NODES = {
    "source_file",
    "comment",
    "from_instruction",
    "run_instruction",
    "add_instruction",
    "maintainer_instruction",
    "copy_instruction",
    "arg_instruction",
    "env_instruction",
    "cmd_instruction",
    "entrypoint_instruction",
    "label_instruction",
    "user_instruction",
    "workdir_instruction",
    "image_spec",
    "image_name",
    "image_tag",
    "image_alias",
    "unquoted_string",
    "double_quoted_string",
    "json_string",
    "json_string_array",
    "param",
    "path",
    "env_pair",
    "label_pair",
    "expansion",
    "variable",
    "shell_command",
    "shell_fragment",
    "line_continuation",
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def nodes(root):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def index(request):
    grammar = request["grammar"]
    if importlib.metadata.version("tree-sitter-language-pack") != grammar["version"]:
        raise ValueError("Dockerfile grammar package version differs from frozen configuration")
    binding = Path(tree_sitter_language_pack.__file__).parent / "bindings/dockerfile.abi3.so"
    if sha(binding.read_bytes()) != grammar["binarySha256"]:
        raise ValueError("Dockerfile grammar binary differs from frozen configuration")
    guide_bytes = Path(request["guides"]).read_bytes()
    if sha(guide_bytes) != grammar["guidesSha256"]:
        raise ValueError("Dockerfile guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if corpus["schema"] != 1 or corpus["language"] != "dockerfile" or not corpus["syntaxVersion"]:
        raise ValueError("unsupported Dockerfile guide schema")
    guides = {}
    for command, card in corpus["guides"].items():
        if not command.isupper() or not card["titleZh"] or not card["bodyZh"] or not card["sources"]:
            raise ValueError("incomplete Dockerfile knowledge card")
        identity = sha(
            json.dumps([corpus["syntaxVersion"], command, card], sort_keys=True, ensure_ascii=False).encode()
        )
        guides[command] = {"id": identity, "language": "dockerfile", **card}
    root = Path(request["directory"]).resolve(strict=True)
    parser = get_parser("dockerfile")
    files, compiled, symbols, occurrences, dynamic = {}, [], {}, [], []

    def occurrence(file, node, *, symbol=None, guide=None, role=None):
        item = {"file": file, "start": node.start_byte, "end": node.end_byte, "role": role}
        item["guide" if guide else "symbol"] = guide or symbol
        occurrences.append(item)

    def definition(file, name, kind, node):
        identity = sha(json.dumps(["dockerfile/1", file, kind, node.start_byte, name]).encode())
        location = {"file": file, "start": node.start_byte, "end": node.end_byte}
        symbols[identity] = {
            "id": identity,
            "name": name,
            "kind": kind,
            "definitions": [location],
            "language": "dockerfile",
            "status": "static",
        }
        occurrence(file, node, symbol=identity, role="definition")
        return identity

    for name in sorted(request["files"]):
        if name.startswith("/") or any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError("unsafe frozen Dockerfile path")
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        raw = filename.read_bytes()
        text = raw.decode("utf-8")
        for line in raw.splitlines():
            stripped = line.strip()
            if not stripped:
                continue
            if not stripped.startswith(b"#"):
                break
            if re.match(rb"#\s*(syntax|escape|check)\s*=", stripped, re.IGNORECASE):
                raise ValueError(f"Dockerfile parser directive needs an exact frontend binding: {name}")
        tree = parser.parse(raw)
        if tree.root_node.has_error:
            raise ValueError(f"Dockerfile grammar diagnostic: {name}: {tree.root_node}")
        for node in nodes(tree.root_node):
            if node.is_missing or node.type not in NODES:
                raise ValueError(f"unaudited Dockerfile syntax: {name}:{node.start_point}: {node.type}")
        files[name] = {"text": text, "hash": sha(raw), "language": "dockerfile"}
        compiled.append(name)
        global_args, args, env, stages = {}, {}, {}, {}
        stage_number = -1
        for instruction in tree.root_node.named_children:
            if not instruction.type.endswith("_instruction"):
                continue
            command = instruction.type[:-12].upper()
            card = guides.get(command)
            if card is None:
                raise ValueError(f"Dockerfile instruction lacks reviewed knowledge card: {name}:{command}")
            first = raw[instruction.start_byte : instruction.end_byte].split(None, 1)[0]
            if first.upper() != command.encode():
                raise ValueError(f"Dockerfile command location cannot be verified: {name}:{command}")
            keyword = type(
                "Range",
                (),
                {"start_byte": instruction.start_byte, "end_byte": instruction.start_byte + len(first)},
            )()
            occurrence(name, keyword, guide=card["id"], role="guide")
            # Read references against the state entering the instruction: ENV
            # assignments in one instruction deliberately do not see each other.
            visible = (global_args if command == "FROM" else {**args, **env}).copy()
            if command in ("RUN", "CMD", "ENTRYPOINT"):
                dynamic.append(
                    {
                        "file": name,
                        "start": instruction.start_byte,
                        "reason": "shell/exec command resolution depends on build-stage filesystem and runtime",
                    }
                )
            for node in [] if command in ("RUN", "CMD", "ENTRYPOINT") else nodes(instruction):
                if node.type != "variable":
                    continue
                variable = raw[node.start_byte : node.end_byte].decode("utf-8")
                target = visible.get(variable)
                if target:
                    occurrence(name, node, symbol=target, role="reference")
                else:
                    dynamic.append(
                        {
                            "file": name,
                            "start": node.start_byte,
                            "reason": f"{variable}: external, inherited or out-of-scope build variable",
                        }
                    )
            if command == "FROM":
                spec = next((n for n in instruction.named_children if n.type == "image_spec"), None)
                image = next((n for n in nodes(spec) if n.type == "image_name"), None) if spec else None
                if image:
                    image_name = raw[image.start_byte : image.end_byte].decode("utf-8")
                    if image_name in stages:
                        occurrence(name, image, symbol=stages[image_name], role="reference")
                    else:
                        dynamic.append(
                            {
                                "file": name,
                                "start": image.start_byte,
                                "reason": "base image is resolved by an external image registry or build argument",
                            }
                        )
                stage_number += 1
                args, env = {}, {}
                alias = instruction.child_by_field_name("as")
                if alias:
                    stage_id = definition(
                        name, raw[alias.start_byte : alias.end_byte].decode(), "stage", alias
                    )
                    stages[raw[alias.start_byte : alias.end_byte].decode()] = stage_id
                    stages[str(stage_number)] = stage_id
            elif command == "ARG":
                key = instruction.child_by_field_name("name")
                if not key:
                    raise ValueError(f"ARG name not structurally available: {name}")
                variable = raw[key.start_byte : key.end_byte].decode()
                target = definition(name, variable, "build-argument", key)
                if stage_number < 0:
                    global_args[variable] = target
                else:
                    args[variable] = target
            elif command == "ENV":
                pending = {}
                for pair in (n for n in instruction.named_children if n.type == "env_pair"):
                    key = pair.child_by_field_name("name")
                    if not key:
                        raise ValueError(f"ENV assignment not structurally available: {name}")
                    variable = raw[key.start_byte : key.end_byte].decode()
                    pending[variable] = definition(name, variable, "environment", key)
                env.update(pending)
            elif command in ("COPY", "ADD"):
                for param in (n for n in instruction.named_children if n.type == "param"):
                    value = raw[param.start_byte : param.end_byte].decode()
                    if not value.startswith("--from="):
                        continue
                    source = value[len("--from=") :]
                    target = stages.get(source)
                    if target:
                        start = param.start_byte + len("--from=")
                        token = type("Range", (), {"start_byte": start, "end_byte": param.end_byte})()
                        occurrence(name, token, symbol=target, role="reference")
                    else:
                        dynamic.append(
                            {
                                "file": name,
                                "start": param.start_byte,
                                "reason": f"COPY/ADD --from={source} is not a preceding local stage",
                            }
                        )
    if (
        sha(binding.read_bytes()) != grammar["binarySha256"]
        or sha(Path(request["guides"]).read_bytes()) != grammar["guidesSha256"]
    ):
        raise ValueError("Dockerfile grammar or guide corpus changed during prebuild")
    return {
        "version": 1,
        "backend": "tree-sitter-dockerfile/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": list(guides.values()),
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {
            "dockerfile": {"definition": "complete", "references": "dynamic", "explain": "complete"}
        },
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"Dockerfile index failed: {error}", file=sys.stderr)
        sys.exit(1)
