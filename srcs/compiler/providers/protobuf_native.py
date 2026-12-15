"""Descriptor-backed Protobuf navigation for a frozen source snapshot.

This adapter deliberately refuses imports or option semantics it cannot bind.
protoc's SourceCodeInfo, rather than a token search, owns every emitted range.
"""

import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from google.protobuf import __version__ as protobuf_version
from google.protobuf import descriptor_pb2


def sha(data):
    return hashlib.sha256(data).hexdigest()


def safe_relative(name):
    if (
        not isinstance(name, str)
        or not name
        or name.startswith("/")
        or any(part in ("", ".", "..") for part in name.split("/"))
    ):
        raise ValueError(f"unsafe Protobuf source path: {name!r}")
    return name


def index(request):
    config = request["protoc"]
    toolchains = {
        "libprotoc 3.6.1": "protoc-3.6.1",
        "libprotoc 3.19.6": "protoc-3.19.6",
        "libprotoc 3.21.7": "protoc-21.7",
    }
    if config.get("toolchainId") != toolchains.get(config.get("version")):
        raise ValueError("Protobuf toolchain identity differs from frozen configuration")
    if protobuf_version != "3.20.3" or config.get("pythonVersion") != protobuf_version:
        raise ValueError("Protobuf descriptor decoder version differs from frozen configuration")
    binary = Path(config["binary"])
    if not binary.is_file() or sha(binary.read_bytes()) != config["binarySha256"]:
        raise ValueError("protoc binary differs from frozen configuration")
    actual_version = subprocess.run(
        [str(binary), "--version"], check=True, capture_output=True, text=True, timeout=10
    ).stdout.strip()
    if actual_version != config["version"]:
        raise ValueError("protoc version differs from frozen configuration")
    include_root = Path(config["includeRoot"]).resolve(strict=True)
    if not include_root.is_dir():
        raise ValueError("Protobuf toolchain includes are not a directory")
    root = Path(request["directory"]).resolve(strict=True)
    names = sorted(set(safe_relative(name) for name in request["files"]))
    if len(names) != len(request["files"]) or not names:
        raise ValueError("duplicate or empty Protobuf source list")
    includes = []
    for item in [*request.get("includePaths", []), "."]:
        directory = (root / item).resolve(strict=True)
        directory.relative_to(root)
        if not directory.is_dir():
            raise ValueError(f"Protobuf include path is not a frozen directory: {item}")
        if directory not in includes:
            includes.append(directory)
    frozen = request["frozenFiles"]
    if not isinstance(frozen, dict) or not frozen:
        raise ValueError("Protobuf adapter requires frozen source digests")
    for name, expected in frozen.items():
        safe_relative(name)
        if not isinstance(expected, str) or len(expected) != 64:
            raise ValueError(f"invalid frozen Protobuf digest: {name}")
    paths = {}
    for name in names:
        filename = (root / name).resolve(strict=True)
        filename.relative_to(root)
        if not filename.is_file():
            raise ValueError(f"not a frozen Protobuf source: {name}")
        if frozen.get(name) != sha(filename.read_bytes()):
            raise ValueError(f"requested Protobuf source differs from frozen snapshot: {name}")
        paths[name] = filename
    with tempfile.TemporaryDirectory(prefix="docs-proto-index-") as temporary:
        output = Path(temporary) / "descriptor.pb"
        command = [
            str(binary),
            *[f"--proto_path={directory}" for directory in includes],
            f"--proto_path={include_root}",
            "--include_imports",
            "--include_source_info",
            f"--descriptor_set_out={output}",
            *[str(paths[name]) for name in names],
        ]
        process = subprocess.run(command, capture_output=True, timeout=120)
        if process.returncode:
            raise ValueError(
                "frozen Protobuf compilation failed: " + process.stderr.decode("utf-8", "replace")[:4000]
            )
        descriptors = descriptor_pb2.FileDescriptorSet()
        descriptors.ParseFromString(output.read_bytes())
    if sha(binary.read_bytes()) != config["binarySha256"]:
        raise ValueError("protoc changed during Protobuf indexing")

    files, compiled, symbols, occurrences, pending = {}, [], {}, [], []
    extension_numbers, pending_options = {}, []
    by_name = {}

    toolchain = request.get("toolchainImports", {})
    if not isinstance(toolchain, dict):
        raise ValueError("invalid frozen Protobuf toolchain import map")

    def source_for(descriptor_name):
        safe_relative(descriptor_name)
        matches = []
        for directory in includes:
            filename = directory / descriptor_name
            if filename.is_file():
                resolved = filename.resolve(strict=True)
                resolved.relative_to(root)
                matches.append(resolved)
        if not matches:
            if not descriptor_name.startswith("google/protobuf/"):
                raise ValueError(f"Protobuf import is not in the frozen workspace: {descriptor_name}")
            filename = include_root / descriptor_name
            if not filename.is_file() or sha(filename.read_bytes()) != toolchain.get(descriptor_name):
                raise ValueError(f"Protobuf toolchain import is not hash-locked: {descriptor_name}")
            return filename, f"@toolchain/{config['toolchainId']}/" + descriptor_name
        if len(set(matches)) != 1:
            raise ValueError(f"ambiguous Protobuf include identity: {descriptor_name}")
        return matches[0], matches[0].relative_to(root).as_posix()

    def location(raw, lines, loc):
        def byte_column(line_number, column):
            line = raw[lines[line_number] : lines[line_number + 1]]
            visual = 0
            for offset, value in enumerate(line):
                if visual == column:
                    return offset
                visual = (visual // 8 + 1) * 8 if value == 9 else visual + 1
                if visual > column:
                    raise ValueError("protoc span falls inside a tab expansion")
            if visual == column:
                return len(line)
            raise ValueError("protoc column escaped its source line")

        span = list(loc.span)
        if len(span) == 3:
            start_line, start_col, end_col = span
            end_line = start_line
        elif len(span) == 4:
            start_line, start_col, end_line, end_col = span
        else:
            raise ValueError("invalid protoc source span")
        if start_line >= len(lines) or end_line >= len(lines):
            raise ValueError("protoc source span escaped its file")
        start = lines[start_line] + byte_column(start_line, start_col)
        end = lines[end_line] + byte_column(end_line, end_col)
        if not 0 <= start < end <= len(raw):
            raise ValueError("invalid protoc byte span")
        return start, end

    def register(name, kind, fqn, source_name, raw, lines, locations, source_path):
        loc = locations.get(tuple(source_path))
        if loc is None:
            raise ValueError(f"protoc omitted a declaration source span: {source_name}:{fqn}")
        start, end = location(raw, lines, loc)
        if raw[start:end].decode("utf-8") != name:
            raise ValueError(f"Protobuf declaration range differs from descriptor: {source_name}:{fqn}")
        identity = sha(
            json.dumps(
                ["protobuf-descriptor/1", fqn, kind, source_name], ensure_ascii=False, separators=(",", ":")
            ).encode()
        )
        if fqn in by_name or identity in symbols:
            raise ValueError(f"duplicate Protobuf declaration: {fqn}")
        by_name[fqn] = identity
        symbols[identity] = {
            "id": identity,
            "name": name,
            "kind": kind,
            "language": "protobuf",
            "status": "static",
            "definitions": [{"file": source_name, "start": start, "end": end}],
        }
        occurrences.append(
            {"file": source_name, "start": start, "end": end, "symbol": identity, "role": "definition"}
        )

    def check_options(options, label, options_path, context):
        _, source_name, raw, lines, locations = context
        prefix = tuple(options_path)
        for source_path in locations:
            if len(source_path) != len(prefix) + 1 or source_path[: len(prefix)] != prefix:
                continue
            number = source_path[-1]
            if number in options.DESCRIPTOR.fields_by_number:
                continue
            pending_options.append(
                ("." + options.DESCRIPTOR.full_name, number, source_name, raw, lines, locations, source_path)
            )

    def extension(item, prefix, path, context):
        _, source_name, raw, lines, locations = context
        name = prefix + "." + item.name
        register(item.name, "extension", name, source_name, raw, lines, locations, path + [1])
        key = (item.extendee, item.number)
        if key in extension_numbers:
            raise ValueError(f"duplicate Protobuf extension number: {key}")
        extension_numbers[key] = by_name[name]
        pending.append((item.extendee, source_name, raw, lines, locations, path + [2], None))
        if item.type_name:
            pending.append((item.type_name, source_name, raw, lines, locations, path + [6], None))
        check_options(item.options, name, path + [8], context)

    def message(item, prefix, path, context):
        descriptor, source_name, raw, lines, locations = context
        if item.options.map_entry:
            return
        name = prefix + "." + item.name
        register(item.name, "message", name, source_name, raw, lines, locations, path + [1])
        check_options(item.options, name, path + [7], context)
        for number, field in enumerate(item.field):
            field_path = path + [2, number]
            if field.type == descriptor_pb2.FieldDescriptorProto.TYPE_GROUP:
                # In proto2 the source token is the nested message name while
                # the descriptor's field name is lowercased. The nested group
                # declaration below owns this single source span.
                if not any(nested.name == field.type_name.rsplit(".", 1)[-1] for nested in item.nested_type):
                    raise ValueError(f"Proto2 group has no nested declaration: {name}.{field.name}")
                continue
            register(
                field.name,
                "field",
                name + "." + field.name,
                source_name,
                raw,
                lines,
                locations,
                field_path + [1],
            )
            check_options(field.options, name + "." + field.name, field_path + [8], context)
            if field.type_name:
                entry = next(
                    (
                        nested
                        for nested in item.nested_type
                        if name + "." + nested.name == field.type_name and nested.options.map_entry
                    ),
                    None,
                )
                if entry:
                    if [part.name for part in entry.field] != ["key", "value"]:
                        raise ValueError(
                            f"malformed compiler-generated Protobuf map entry: {name}.{field.name}"
                        )
                    if entry.field[1].type_name:
                        pending.append(
                            (
                                entry.field[1].type_name,
                                source_name,
                                raw,
                                lines,
                                locations,
                                field_path + [6],
                                entry.field[1].type_name.rsplit(".", 1)[-1],
                            )
                        )
                else:
                    pending.append(
                        (field.type_name, source_name, raw, lines, locations, field_path + [6], None)
                    )
        for number, nested in enumerate(item.nested_type):
            message(nested, name, path + [3, number], context)
        for number, enum in enumerate(item.enum_type):
            enum_type(enum, name, path + [4, number], context)
        synthetic_oneofs = {}
        for field in item.field:
            if field.proto3_optional:
                if not field.HasField("oneof_index"):
                    raise ValueError(
                        f"proto3 optional field lacks its compiler oneof index: {name}.{field.name}"
                    )
                synthetic_oneofs.setdefault(field.oneof_index, []).append(field)
        for number, oneof in enumerate(item.oneof_decl):
            if number in synthetic_oneofs:
                members = [
                    field
                    for field in item.field
                    if field.HasField("oneof_index") and field.oneof_index == number
                ]
                if (
                    len(members) != 1
                    or members != synthetic_oneofs[number]
                    or tuple(path + [8, number, 1]) in locations
                ):
                    raise ValueError(f"ambiguous proto3 optional synthetic oneof: {name}.{oneof.name}")
                # protoc synthesizes this descriptor node to encode field
                # presence. It has no source token and must never be exposed
                # as a user-authored declaration or fabricated navigation hit.
                continue
            register(
                oneof.name,
                "oneof",
                name + "." + oneof.name,
                source_name,
                raw,
                lines,
                locations,
                path + [8, number, 1],
            )
        for number, field in enumerate(item.extension):
            extension(field, name, path + [6, number], context)

    def enum_type(item, prefix, path, context):
        _, source_name, raw, lines, locations = context
        name = prefix + "." + item.name
        register(item.name, "enum", name, source_name, raw, lines, locations, path + [1])
        check_options(item.options, name, path + [3], context)
        for number, value in enumerate(item.value):
            register(
                value.name,
                "enum-value",
                name + "." + value.name,
                source_name,
                raw,
                lines,
                locations,
                path + [2, number, 1],
            )
            check_options(value.options, name + "." + value.name, path + [2, number, 3], context)

    for descriptor in descriptors.file:
        filename, source_name = source_for(descriptor.name)
        raw = filename.read_bytes()
        if not source_name.startswith("@toolchain/") and frozen.get(source_name) != sha(raw):
            raise ValueError(f"Protobuf import is outside the frozen input snapshot: {source_name}")
        text = raw.decode("utf-8")
        offsets = [0]
        for line in raw.splitlines(keepends=True):
            offsets.append(offsets[-1] + len(line))
        locations = {tuple(loc.path): loc for loc in descriptor.source_code_info.location}
        files[source_name] = {"text": text, "hash": sha(raw), "language": "protobuf"}
        prefix = "." + descriptor.package if descriptor.package else ""
        context = (descriptor, source_name, raw, offsets, locations)
        check_options(descriptor.options, descriptor.name, [8], context)
        for number, item in enumerate(descriptor.message_type):
            message(item, prefix, [4, number], context)
        for number, item in enumerate(descriptor.enum_type):
            enum_type(item, prefix, [5, number], context)
        for number, service in enumerate(descriptor.service):
            name = prefix + "." + service.name
            register(service.name, "service", name, source_name, raw, offsets, locations, [6, number, 1])
            check_options(service.options, name, [6, number, 3], context)
            for index, method in enumerate(service.method):
                register(
                    method.name,
                    "rpc",
                    name + "." + method.name,
                    source_name,
                    raw,
                    offsets,
                    locations,
                    [6, number, 2, index, 1],
                )
                check_options(method.options, name + "." + method.name, [6, number, 2, index, 4], context)
                for field_number, type_name in ((2, method.input_type), (3, method.output_type)):
                    pending.append(
                        (
                            type_name,
                            source_name,
                            raw,
                            offsets,
                            locations,
                            [6, number, 2, index, field_number],
                            None,
                        )
                    )
        for number, field in enumerate(descriptor.extension):
            extension(field, prefix, [7, number], context)
    for target, source_name, raw, lines, locations, source_path, embedded in pending:
        identity = by_name.get(target)
        if identity is None:
            raise ValueError(f"Protobuf type reference has no frozen definition: {source_name}:{target}")
        loc = locations.get(tuple(source_path))
        if loc is None:
            raise ValueError(f"protoc omitted a type reference source span: {source_name}:{target}")
        start, end = location(raw, lines, loc)
        if embedded:
            token = embedded.encode("utf-8")
            matches = [
                start + offset
                for offset in range(end - start - len(token) + 1)
                if raw[start + offset : start + offset + len(token)] == token
            ]
            if len(matches) != 1:
                raise ValueError(
                    f"map value type is not uniquely located inside protoc's type span: {source_name}"
                )
            start, end = matches[0], matches[0] + len(token)
        written = raw[start:end].decode("utf-8")
        if not written or not target.endswith("." + written.lstrip(".")):
            raise ValueError(f"Protobuf type span contradicts descriptor: {source_name}:{target}:{written}")
        occurrences.append(
            {"file": source_name, "start": start, "end": end, "symbol": identity, "role": "reference"}
        )
    for extendee, number, source_name, raw, lines, locations, source_path in pending_options:
        identity = extension_numbers.get((extendee, number))
        if identity is None:
            raise ValueError(
                f"Protobuf option has no frozen extension declaration: {source_name}:{extendee}:{number}"
            )
        loc = locations[source_path]
        start, end = location(raw, lines, loc)
        token = symbols[identity]["name"].encode("utf-8")
        matches = [
            start + offset
            for offset in range(end - start - len(token) + 1)
            if raw[start + offset : start + offset + len(token)] == token
        ]
        if len(matches) != 1:
            raise ValueError(
                f"Protobuf option name is not unique in protoc's source span: {source_name}:{number}"
            )
        start, end = matches[0], matches[0] + len(token)
        occurrences.append(
            {"file": source_name, "start": start, "end": end, "symbol": identity, "role": "reference"}
        )
    for name in names:
        if name not in files:
            raise ValueError(f"protoc omitted requested frozen source: {name}")
        compiled.append(name)
    return {
        "version": 1,
        "backend": f"protoc/{config['version'].split()[-1]}-descriptor/1",
        "files": files,
        "compiled": compiled,
        "symbols": list(symbols.values()),
        "guides": [],
        "occurrences": occurrences,
        "dynamic": [],
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {"protobuf": {"definition": "complete", "references": "complete"}},
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"Protobuf index failed: {error}", file=sys.stderr)
        sys.exit(1)
