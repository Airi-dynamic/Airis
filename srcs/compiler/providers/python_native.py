"""Native semantic providers. Input/output are JSON; never execute project source."""

import ast
import hashlib
import json
import sys
from pathlib import Path


def digest(value):
    return hashlib.sha256(value.encode("utf-8") if isinstance(value, str) else value).hexdigest()


def python_toolchain():
    import jedi
    import parso

    def package_tree(package):
        root = Path(package.__file__).resolve(strict=True).parent
        pieces = []
        for source in sorted(root.rglob("*.py")):
            if source.is_symlink():
                raise ValueError(f"semantic package contains a mutable symlink: {source}")
            pieces.append(source.relative_to(root).as_posix().encode("utf-8") + b"\0")
            pieces.append(bytes.fromhex(digest(source.read_bytes())))
        return digest(b"".join(pieces))

    return {
        "python": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "jedi": jedi.__version__,
        "jediSha256": package_tree(jedi),
        "parso": parso.__version__,
        "parsoSha256": package_tree(parso),
    }


def verify_python_toolchain(request):
    expected = request.get("toolchain")
    if expected is not None and python_toolchain() != expected:
        raise ValueError("Python Jedi/Parso semantic toolchain differs from frozen request")


class Sources:
    def __init__(self, root):
        self.root = Path(root).resolve(strict=True)
        self.files = {}
        self.paths = {}
        self.lines = {}
        self.bytes = {}
        self.checkpoints = {}

    def add(self, filename, language):
        physical = Path(filename).resolve(strict=True)
        if physical in self.paths:
            return self.paths[physical]
        data = physical.read_bytes()
        if len(data) > 64 * 1024 * 1024:
            raise ValueError(f"source exceeds budget: {physical}")
        text = data.decode("utf-8")
        try:
            name = physical.relative_to(self.root).as_posix()
        except ValueError:
            name = f"@dependencies/{digest(data)}/{physical.name}"
        self.paths[physical] = name
        self.files[name] = {"text": text, "hash": digest(data), "language": language}
        self.bytes[name] = data
        lines = text.splitlines(keepends=True)
        offsets, offset = [], 0
        for line in lines:
            offsets.append(offset)
            offset += len(line.encode("utf-8"))
        self.lines[name] = (lines, offsets)
        checkpoints = []
        for line in lines:
            positions, offset = [0], 0
            for at in range(0, len(line), 256):
                offset += len(line[at : at + 256].encode("utf-8"))
                positions.append(offset)
            checkpoints.append(positions)
        self.checkpoints[name] = checkpoints
        return name

    def position(self, filename, line, column, name):
        key = self.add(filename, "python")
        lines, offsets = self.lines[key]
        if line < 1 or line > len(lines):
            raise ValueError("invalid native source line")
        # Jedi uses Unicode codepoints, not LSP UTF-16 or UTF-8 bytes.
        if column < 0 or column > len(lines[line - 1]):
            raise ValueError("invalid native source column")
        checkpoint = column // 256
        start = (
            offsets[line - 1]
            + self.checkpoints[key][line - 1][checkpoint]
            + len(lines[line - 1][checkpoint * 256 : column].encode("utf-8"))
        )
        data = self.bytes[key]
        end = start + len(name.encode("utf-8"))
        if data[start:end] != name.encode("utf-8"):
            raise ValueError(f"native position does not match source: {key}:{line}:{column}")
        return {"file": key, "start": start, "end": end}


def python_index(request):
    import jedi

    verify_python_toolchain(request)

    sources = Sources(request["directory"])
    module_paths = []
    for name in request.get("modulePaths", []):
        if not isinstance(name, str) or not name or name.startswith("/") or "\\" in name:
            raise ValueError(f"invalid Python module search path: {name!r}")
        parts = name.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ValueError(f"invalid Python module search path: {name!r}")
        physical = (sources.root / name).resolve(strict=True)
        physical.relative_to(sources.root)
        if not physical.is_dir():
            raise ValueError(f"Python module search path is not a directory: {name}")
        module_paths.append(str(physical))
    project = jedi.Project(
        path=str(sources.root),
        load_unsafe_extensions=False,
        smart_sys_path=False,
        added_sys_path=[str(sources.root), *module_paths],
    )
    source_errors = {}
    for item in request.get("sourceErrors", []):
        if not isinstance(item, dict) or set(item) != {
            "file",
            "line",
            "name",
            "reason",
            "target",
            "targetHash",
        }:
            raise ValueError("Python source error needs exact source, absent target, hash and reason")
        key = (item["file"], item["line"], item["name"])
        if key in source_errors or not isinstance(item["reason"], str) or not item["reason"].strip():
            raise ValueError(f"duplicate or empty Python source error: {key}")
        target = item["target"]
        if (
            not isinstance(target, str)
            or not target.endswith(".py")
            or any(part in ("", ".", "..") for part in target.split("/"))
        ):
            raise ValueError(f"invalid Python source-error target: {target!r}")
        physical = (sources.root / target).resolve(strict=True)
        physical.relative_to(sources.root)
        target_name = sources.add(physical, "python")
        if sources.files[target_name]["hash"] != item["targetHash"]:
            raise ValueError(f"changed Python source-error target: {target}")
        source_errors[key] = item
    used_errors = set()
    symbols, occurrences, unresolved, compiled, dynamic, invalid = (
        {},
        [],
        [],
        [],
        [],
        [],
    )
    invalid_imports = {}
    pydantic_fields = {}
    for source_name in sorted(request["files"]):
        source_path = (sources.root / source_name).resolve(strict=True)
        source_path.relative_to(sources.root)
        source_key = sources.add(source_path, "python")
        tree = ast.parse(sources.files[source_key]["text"], filename=str(source_path))
        imports_basemodel = any(
            isinstance(node, ast.ImportFrom)
            and node.module == "pydantic"
            and any(alias.name == "BaseModel" and alias.asname is None for alias in node.names)
            for node in tree.body
        )
        if not imports_basemodel:
            continue
        source_script = jedi.Script(
            code=sources.files[source_key]["text"],
            path=str(source_path),
            project=project,
        )
        for class_node in tree.body:
            if not isinstance(class_node, ast.ClassDef):
                continue
            base = next(
                (item for item in class_node.bases if isinstance(item, ast.Name) and item.id == "BaseModel"),
                None,
            )
            if base is None:
                continue
            base_definitions = source_script.goto(base.lineno, base.col_offset, follow_imports=True)
            if len(base_definitions) != 1 or base_definitions[0].full_name != "pydantic.main.BaseModel":
                continue
            for field in class_node.body:
                if not isinstance(field, ast.AnnAssign) or not isinstance(field.target, ast.Name):
                    continue
                raw_line = sources.lines[source_key][0][field.target.lineno - 1]
                field_column = len(raw_line.encode("utf-8")[: field.target.col_offset].decode("utf-8"))
                target = sources.position(source_path, field.target.lineno, field_column, field.target.id)
                pydantic_fields[(source_path, class_node.lineno, class_node.name, field.target.id)] = target
    pending_fields = []
    for name in sorted(request["files"]):
        filename = (sources.root / name).resolve(strict=True)
        filename.relative_to(sources.root)
        key = sources.add(filename, "python")
        script = jedi.Script(code=sources.files[key]["text"], path=str(filename), project=project)
        errors = script.get_syntax_errors()
        if errors:
            raise ValueError(f"Python syntax diagnostics: {name}: {errors}")
        # Missing imports are dependency failures, not dynamic-language coverage.
        text_lines = sources.files[key]["text"].splitlines()
        source_tree = ast.parse(sources.files[key]["text"], filename=str(filename))
        parents = {child: node for node in ast.walk(source_tree) for child in ast.iter_child_nodes(node)}
        attributes = {
            (
                node.end_lineno,
                node.end_col_offset - len(node.attr.encode("utf-8")),
                node.attr,
            ): node
            for node in ast.walk(source_tree)
            if isinstance(node, ast.Attribute)
        }
        keywords = {
            (node.lineno, node.col_offset, node.arg): node
            for node in ast.walk(source_tree)
            if isinstance(node, ast.keyword) and node.arg is not None
        }
        response_properties, forwarding_classes = {}, set()
        for class_node in source_tree.body:
            if not isinstance(class_node, ast.ClassDef):
                continue
            request_method = next(
                (
                    method
                    for method in class_node.body
                    if isinstance(method, ast.FunctionDef) and method.name == "_request"
                ),
                None,
            )
            if request_method is None or not isinstance(request_method.returns, ast.Attribute):
                continue
            forwarded = request_method.args.kwarg
            if forwarded is not None and any(
                isinstance(node, ast.Return)
                and isinstance(node.value, ast.Call)
                and isinstance(node.value.func, ast.Attribute)
                and isinstance(node.value.func.value, ast.Name)
                and node.value.func.value.id == "requests"
                and node.value.func.attr == "request"
                and any(
                    keyword.arg is None
                    and isinstance(keyword.value, ast.Name)
                    and keyword.value.id == forwarded.arg
                    for keyword in node.value.keywords
                )
                for node in request_method.body
            ):
                forwarding_classes.add(class_node)
            annotation = request_method.returns
            if (
                not isinstance(annotation.value, ast.Name)
                or annotation.value.id != "requests"
                or annotation.attr != "Response"
            ):
                continue
            source_line = text_lines[annotation.end_lineno - 1]
            byte_column = annotation.end_col_offset - len("Response")
            column = len(source_line.encode("utf-8")[:byte_column].decode("utf-8"))
            resolved = script.goto(annotation.end_lineno, column, follow_imports=True)
            if (
                len(resolved) != 1
                or resolved[0].full_name != "requests.models.Response"
                or resolved[0].module_path is None
            ):
                continue
            response_path = Path(resolved[0].module_path).resolve(strict=True)
            response_key = sources.add(response_path, "python")
            response_tree = ast.parse(sources.files[response_key]["text"], filename=str(response_path))
            response_class = next(
                (
                    node
                    for node in response_tree.body
                    if isinstance(node, ast.ClassDef)
                    and node.name == "Response"
                    and node.lineno == resolved[0].line
                ),
                None,
            )
            if response_class is None:
                continue
            properties = {}
            for method in response_class.body:
                if not isinstance(method, ast.FunctionDef) or not any(
                    isinstance(decorator, ast.Name) and decorator.id == "property"
                    for decorator in method.decorator_list
                ):
                    continue
                line = sources.lines[response_key][0][method.lineno - 1]
                marker = f"def {method.name}"
                start = line.find(marker)
                if start < 0:
                    raise ValueError(f"Python property has no source token: {response_path}:{method.lineno}")
                properties[method.name] = sources.position(
                    response_path, method.lineno, start + 4, method.name
                )
            response_properties[class_node] = properties
        for node in ast.walk(source_tree):
            if not isinstance(node, (ast.Import, ast.ImportFrom)):
                continue
            for alias in node.names:
                if alias.name == "*":
                    raise ValueError(
                        f"wildcard import requires an explicit semantic adapter extension: {name}:{node.lineno}"
                    )
                prefix = text_lines[alias.lineno - 1].encode("utf-8")[: alias.col_offset].decode("utf-8")
                column = (
                    len(prefix) + len(alias.name.rsplit(".", 1)[0]) + 1 if "." in alias.name else len(prefix)
                )
                if not script.goto(
                    alias.lineno,
                    column,
                    follow_imports=True,
                    follow_builtin_imports=True,
                ):
                    error_key = (name, alias.lineno, alias.name)
                    defect = source_errors.get(error_key)
                    if defect is None:
                        raise ValueError(
                            f"missing Python semantic import: {name}:{alias.lineno}: {alias.name}"
                        )
                    if not isinstance(node, ast.ImportFrom) or node.module != defect["target"][:-3].replace(
                        "/", "."
                    ):
                        raise ValueError(f"source-error declaration does not match its import: {error_key}")
                    target_text = sources.files[defect["target"]]["text"]
                    target_ast = ast.parse(target_text, filename=defect["target"])
                    for target_node in ast.walk(target_ast):
                        if (
                            isinstance(target_node, ast.Name)
                            and isinstance(target_node.ctx, ast.Store)
                            and target_node.id == alias.name
                        ):
                            raise ValueError(f"declared missing name exists in target source: {error_key}")
                        if (
                            isinstance(
                                target_node,
                                (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef),
                            )
                            and target_node.name == alias.name
                        ):
                            raise ValueError(f"declared missing name exists in target source: {error_key}")
                        if isinstance(target_node, (ast.Import, ast.ImportFrom)) and any(
                            (a.asname or a.name.split(".")[0]) == alias.name for a in target_node.names
                        ):
                            raise ValueError(
                                f"declared missing name is imported by target source: {error_key}"
                            )
                        if isinstance(target_node, (ast.Call, ast.ImportFrom)) and (
                            isinstance(target_node, ast.ImportFrom)
                            and any(a.name == "*" for a in target_node.names)
                            or isinstance(target_node, ast.Call)
                            and isinstance(target_node.func, ast.Name)
                            and target_node.func.id in ("exec", "eval", "setattr", "globals", "locals")
                        ):
                            raise ValueError(f"dynamic target module cannot prove name absence: {error_key}")
                        if (
                            isinstance(target_node, (ast.FunctionDef, ast.AsyncFunctionDef))
                            and target_node.name == "__getattr__"
                        ):
                            raise ValueError(f"dynamic target module cannot prove name absence: {error_key}")
                    reason = defect["reason"]
                    location = sources.position(filename, alias.lineno, column, alias.name.rsplit(".", 1)[-1])
                    invalid.append(
                        {
                            **location,
                            "reason": reason,
                            "guideKey": "missing-historical-import",
                        }
                    )
                    invalid_imports[(name, location["start"])] = reason
                    used_errors.add(error_key)
        broken_names = {
            item["name"]: item["reason"]
            for error_key, item in source_errors.items()
            if error_key in used_errors and error_key[0] == name
        }

        def broken_role_reason(
            occurrence,
            *,
            attributes=attributes,
            broken_names=broken_names,
            parents=parents,
            text_lines=text_lines,
        ):
            if occurrence.name in broken_names:
                return (
                    f"Reference depends on a proven absent historical import: {broken_names[occurrence.name]}"
                )
            line = text_lines[occurrence.line - 1]
            byte_column = len(line[: occurrence.column].encode("utf-8"))
            node = attributes.get((occurrence.line, byte_column, occurrence.name))
            if node is None or not isinstance(node.value, ast.Name):
                return None
            parent = parents.get(node)
            while parent is not None and not isinstance(parent, (ast.FunctionDef, ast.AsyncFunctionDef)):
                parent = parents.get(parent)
            if parent is None:
                return None
            for argument in (
                *parent.args.posonlyargs,
                *parent.args.args,
                *parent.args.kwonlyargs,
            ):
                if argument.arg != node.value.id or not isinstance(argument.annotation, ast.Name):
                    continue
                reason = broken_names.get(argument.annotation.id)
                if reason is not None:
                    return f"Attribute of {argument.arg} depends on absent annotated type {argument.annotation.id}: {reason}"
            return None

        def pydantic_field_target(
            occurrence, *, keywords=keywords, parents=parents, script=script, text_lines=text_lines
        ):
            byte_column = len(text_lines[occurrence.line - 1][: occurrence.column].encode("utf-8"))
            keyword = keywords.get((occurrence.line, byte_column, occurrence.name))
            call = parents.get(keyword) if keyword is not None else None
            if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name):
                return None
            call_column = len(
                text_lines[call.func.lineno - 1].encode("utf-8")[: call.func.col_offset].decode("utf-8")
            )
            definitions = script.goto(call.func.lineno, call_column, follow_imports=True)
            if len(definitions) != 1 or definitions[0].type != "class" or definitions[0].module_path is None:
                return None
            definition = definitions[0]
            return pydantic_fields.get(
                (
                    Path(definition.module_path).resolve(strict=True),
                    definition.line,
                    definition.name,
                    occurrence.name,
                )
            )

        def typed_response_target(
            occurrence,
            *,
            attributes=attributes,
            parents=parents,
            response_properties=response_properties,
            text_lines=text_lines,
        ):
            byte_column = len(text_lines[occurrence.line - 1][: occurrence.column].encode("utf-8"))
            node = attributes.get((occurrence.line, byte_column, occurrence.name))
            if node is None or not isinstance(node.value, ast.Name):
                return None
            function = parents.get(node)
            while function is not None and not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
                function = parents.get(function)
            class_node = parents.get(function) if function is not None else None
            if not isinstance(class_node, ast.ClassDef):
                return None
            target = response_properties.get(class_node, {}).get(occurrence.name)
            if target is None:
                return None
            stores = [
                candidate
                for candidate in ast.walk(function)
                if isinstance(candidate, ast.Name)
                and candidate.id == node.value.id
                and isinstance(candidate.ctx, ast.Store)
            ]
            if len(stores) != 1:
                return None
            assignment = parents.get(stores[0])
            if not isinstance(assignment, ast.Assign) or assignment.lineno >= node.lineno:
                return None
            call = assignment.value
            if (
                not isinstance(call, ast.Call)
                or not isinstance(call.func, ast.Attribute)
                or call.func.attr != "_request"
                or not isinstance(call.func.value, ast.Name)
                or call.func.value.id != "self"
            ):
                return None
            return target

        def runtime_xml_text(node, *, parents=parents):
            if (
                not isinstance(node, ast.Attribute)
                or node.attr != "text"
                or not isinstance(node.value, ast.Name)
                or node.value.id != "xret"
            ):
                return False
            function = parents.get(node)
            while function is not None and not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
                function = parents.get(function)
            if function is None:
                return False

            def unique_binding(identifier, *, parents=parents):
                bindings = [
                    candidate
                    for candidate in ast.walk(function)
                    if isinstance(candidate, ast.Name)
                    and candidate.id == identifier
                    and isinstance(candidate.ctx, ast.Store)
                ]
                return parents.get(bindings[0]) if len(bindings) == 1 else None

            assignment = unique_binding("xret")
            if not isinstance(assignment, ast.Assign) or not isinstance(assignment.value, ast.Call):
                return False
            finder = assignment.value.func
            if (
                not isinstance(finder, ast.Attribute)
                or finder.attr != "find"
                or not isinstance(finder.value, ast.Name)
            ):
                return False
            element_binding = unique_binding(finder.value.id)
            if not isinstance(element_binding, ast.For) or not isinstance(element_binding.iter, ast.Name):
                return False
            collection_binding = unique_binding(element_binding.iter.id)
            if not isinstance(collection_binding, ast.Assign) or not isinstance(
                collection_binding.value, ast.Call
            ):
                return False
            collector = collection_binding.value.func
            if (
                not isinstance(collector, ast.Attribute)
                or collector.attr != "findall"
                or not isinstance(collector.value, ast.Name)
            ):
                return False
            source_binding = unique_binding(collector.value.id)
            if not isinstance(source_binding, ast.Assign) or not isinstance(source_binding.value, ast.Call):
                return False
            parser = source_binding.value.func
            return (
                isinstance(parser, ast.Attribute)
                and isinstance(parser.value, ast.Name)
                and parser.value.id == "ET"
                and parser.attr == "fromstring"
            )

        def runtime_role_reason(
            occurrence,
            *,
            attributes=attributes,
            forwarding_classes=forwarding_classes,
            keywords=keywords,
            parents=parents,
            source_tree=source_tree,
            text_lines=text_lines,
        ):
            byte_column = len(text_lines[occurrence.line - 1][: occurrence.column].encode("utf-8"))
            keyword = keywords.get((occurrence.line, byte_column, occurrence.name))
            call = parents.get(keyword) if keyword is not None else None
            if (
                isinstance(call, ast.Call)
                and keyword.arg in ("stdout", "stderr")
                and isinstance(call.func, ast.Name)
                and call.func.id == "runCmd"
            ):
                wrapper = next(
                    (
                        node
                        for node in source_tree.body
                        if isinstance(node, ast.FunctionDef) and node.name == "runCmd"
                    ),
                    None,
                )
                forwarded = wrapper.args.kwarg if wrapper is not None else None
                if forwarded is not None and any(
                    isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute)
                    and isinstance(node.func.value, ast.Name)
                    and node.func.value.id == "subprocess"
                    and node.func.attr == "run"
                    and any(
                        item.arg is None
                        and isinstance(item.value, ast.Name)
                        and item.value.id == forwarded.arg
                        for item in node.keywords
                    )
                    for node in ast.walk(wrapper)
                ):
                    return (
                        f"Keyword {occurrence.name} is accepted by runCmd(**kwargs) and forwarded to subprocess.run; it is not a declared runCmd parameter",
                        "forwarded-keyword",
                    )
            if (
                isinstance(call, ast.Call)
                and keyword.arg == "headers"
                and isinstance(call.func, ast.Attribute)
                and call.func.attr == "put"
                and isinstance(call.func.value, ast.Name)
            ):
                receiver = call.func.value.id
                direct = receiver == "requests" and any(
                    isinstance(node, ast.Import) and any(alias.name == "requests" for alias in node.names)
                    for node in source_tree.body
                )
                function = parents.get(call)
                while function is not None and not isinstance(
                    function, (ast.FunctionDef, ast.AsyncFunctionDef)
                ):
                    function = parents.get(function)
                session = function is not None and any(
                    isinstance(node, ast.Assign)
                    and any(isinstance(target, ast.Name) and target.id == receiver for target in node.targets)
                    and node.lineno < call.lineno
                    and isinstance(node.value, ast.Call)
                    and isinstance(node.value.func, ast.Attribute)
                    and isinstance(node.value.func.value, ast.Name)
                    and node.value.func.value.id == "requests"
                    and node.value.func.attr == "session"
                    for node in ast.walk(function)
                )
                if direct or session:
                    return (
                        "The headers keyword is passed through the frozen Requests PUT API; HTTP header interpretation and validation occur during the request, not at a project-local parameter declaration",
                        "forwarded-keyword",
                    )
            if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute):
                function = parents.get(call)
                while function is not None and not isinstance(
                    function, (ast.FunctionDef, ast.AsyncFunctionDef)
                ):
                    function = parents.get(function)
                class_node = parents.get(function) if function is not None else None
                if (
                    class_node in forwarding_classes
                    and isinstance(call.func.value, ast.Name)
                    and call.func.value.id == "self"
                    and call.func.attr == "_request"
                ):
                    return (
                        f"Keyword {occurrence.name} is forwarded through _request(**kwargs) to requests.request; no local parameter declaration fixes its runtime binding",
                        "forwarded-keyword",
                    )
            node = attributes.get((occurrence.line, byte_column, occurrence.name))
            if node is None:
                return None
            if node.attr == "headers" and isinstance(node.value, ast.Name):
                function = parents.get(node)
                while function is not None and not isinstance(
                    function, (ast.FunctionDef, ast.AsyncFunctionDef)
                ):
                    function = parents.get(function)
                imported = any(
                    isinstance(candidate, ast.Import)
                    and any(alias.name == "requests" and alias.asname is None for alias in candidate.names)
                    for candidate in source_tree.body
                )
                stores = (
                    [
                        parents.get(candidate)
                        for candidate in ast.walk(function)
                        if isinstance(candidate, ast.Name)
                        and candidate.id == node.value.id
                        and isinstance(candidate.ctx, ast.Store)
                    ]
                    if function is not None
                    else []
                )
                if imported and len(stores) == 1 and isinstance(stores[0], ast.Assign):
                    call = stores[0].value
                    if (
                        stores[0].lineno < node.lineno
                        and isinstance(call, ast.Call)
                        and isinstance(call.func, ast.Attribute)
                        and isinstance(call.func.value, ast.Name)
                        and call.func.value.id == "requests"
                        and call.func.attr == "get"
                    ):
                        return (
                            "The sole local binding comes from requests.get; Response.headers is populated from runtime HTTP response metadata, and the response may be absent if the request fails",
                            "requests-response-headers",
                        )
            if node.attr == "startswith" and runtime_xml_text(node.value):
                return (
                    "Python str.startswith is a builtin method applied to XML element text; the text is determined by the runtime XML document",
                    "string-startswith",
                )
            if runtime_xml_text(node):
                return (
                    "ElementTree.find selects an optional element from runtime XML; its text is document data, not a project source declaration",
                    "xml-element-text",
                )
            return None

        compiled.append(key)
        for occurrence in script.get_names(all_scopes=True, definitions=True, references=True):
            location = sources.position(filename, occurrence.line, occurrence.column, occurrence.name)
            definitions = occurrence.goto(follow_imports=True, follow_builtin_imports=True)
            if not definitions:
                reason = invalid_imports.get((name, location["start"]))
                if reason is not None:
                    continue
                reason = broken_role_reason(occurrence)
                if reason is not None:
                    invalid.append(
                        {
                            **location,
                            "reason": reason,
                            "guideKey": "missing-historical-import",
                        }
                    )
                    continue
                target = pydantic_field_target(occurrence)
                if target is not None:
                    pending_fields.append((location, target))
                    continue
                target = typed_response_target(occurrence)
                if target is not None:
                    identity = digest(json.dumps(["python-typed-property/1", target], sort_keys=True))
                    if identity not in symbols:
                        symbols[identity] = {
                            "id": identity,
                            "name": occurrence.name,
                            "kind": "property",
                            "definitions": [target],
                            "language": "python",
                            "status": "static",
                        }
                        occurrences.append({**target, "symbol": identity, "role": "definition"})
                    occurrences.append({**location, "symbol": identity, "role": "reference"})
                    continue
                runtime = runtime_role_reason(occurrence)
                if runtime is not None:
                    reason, guide_key = runtime
                    dynamic.append({**location, "reason": reason, "guideKey": guide_key})
                    continue
                unresolved.append(location)
                continue
            for definition in definitions:
                builtin = definition.in_builtin_module()
                if builtin:
                    decls = []
                elif definition.type == "module":
                    decls = [
                        {
                            "file": sources.add(definition.module_path, "python"),
                            "start": 0,
                            "end": 0,
                        }
                    ]
                else:
                    if definition.line is None or definition.column is None:
                        if occurrence.name in ("__name__", "__file__") and definition.module_path == filename:
                            dynamic.append(
                                {
                                    "file": location["file"],
                                    "start": location["start"],
                                    "end": location["end"],
                                    "reason": (
                                        "Python initializes each module's __name__ at runtime; it has no source declaration"
                                        if occurrence.name == "__name__"
                                        else "The module loader supplies __file__ at runtime; it has no project source declaration and may be absent"
                                    ),
                                    "guideKey": "module-name",
                                }
                            )
                            continue
                        raise ValueError(
                            f"Python definition lacks source coordinates: {name}:{occurrence.line}:{occurrence.column} "
                            f"name={occurrence.name} "
                            f"{definition.full_name} {definition.type} {definition.module_path}"
                        )
                    decls = [
                        sources.position(
                            definition.module_path,
                            definition.line,
                            definition.column,
                            definition.name,
                        )
                    ]
                identity = digest(
                    json.dumps(
                        ["jedi/1", definition.full_name, definition.type, decls],
                        sort_keys=True,
                    )
                )
                symbols[identity] = {
                    "id": identity,
                    "name": definition.name,
                    "kind": definition.type,
                    "definitions": decls,
                    "language": "python",
                    "status": "builtin" if builtin else "static",
                }
                occurrences.append(
                    {
                        **location,
                        "symbol": identity,
                        "role": "definition" if location in decls else "reference",
                    }
                )
    for location, target in pending_fields:
        candidates = [
            symbol
            for symbol in symbols.values()
            if target in symbol["definitions"] and symbol["kind"] == "statement"
        ]
        if len(candidates) != 1:
            unresolved.append(location)
            continue
        occurrences.append({**location, "symbol": candidates[0]["id"], "role": "reference"})
    unused_errors = set(source_errors) - used_errors
    if unused_errors:
        raise ValueError(f"stale Python source-error declaration: {sorted(unused_errors)}")
    guides = []
    if dynamic or invalid:
        guide_file = request.get("guides")
        expected_hash = request.get("guidesSha256")
        if not guide_file or not expected_hash:
            raise ValueError("Python dynamic and invalid roles require an exact guide corpus")
        guide_path = Path(guide_file)
        guide_bytes = guide_path.read_bytes()
        if digest(guide_bytes) != expected_hash:
            raise ValueError("Python guide corpus differs from frozen configuration")
        corpus = json.loads(guide_bytes)
        if (
            corpus.get("schema") != 1
            or corpus.get("language") != "python"
            or corpus.get("syntaxVersion") != "Python 3.11.16 / Jedi 0.19.2 audited historical subset"
            or set(corpus.get("guides", {}))
            != {
                "module-name",
                "forwarded-keyword",
                "xml-element-text",
                "string-startswith",
                "missing-historical-import",
                "requests-response-headers",
            }
        ):
            raise ValueError("unsupported or incomplete Python guide corpus")
        guide_ids = {}
        for key, card in sorted(corpus["guides"].items()):
            if (
                not isinstance(card.get("titleZh"), str)
                or not card["titleZh"]
                or not isinstance(card.get("bodyZh"), str)
                or len(card["bodyZh"]) < 80
                or not isinstance(card.get("sources"), list)
                or not card["sources"]
            ):
                raise ValueError(f"incomplete Python knowledge card: {key}")
            identity = digest(
                json.dumps(
                    [corpus["syntaxVersion"], key, card],
                    ensure_ascii=False,
                    sort_keys=True,
                )
            )
            guide_ids[key] = identity
            guides.append({"id": identity, "language": "python", **card})
        for role in [*dynamic, *invalid]:
            key = role["guideKey"]
            occurrences.append(
                {
                    "file": role["file"],
                    "start": role["start"],
                    "end": role["end"],
                    "guide": guide_ids[key],
                    "role": "guide",
                }
            )
        if digest(guide_path.read_bytes()) != expected_hash:
            raise ValueError("Python guide corpus changed during prebuild")
    verify_python_toolchain(request)
    return {
        "version": 1,
        "backend": f"jedi/{jedi.__version__}/1",
        "files": sources.files,
        "physicalFiles": {name: str(physical) for physical, name in sources.paths.items()},
        "symbols": list(symbols.values()),
        "guides": guides,
        "occurrences": occurrences,
        "compiled": compiled,
        "unresolved": unresolved,
        "dynamic": dynamic,
        "invalid": invalid,
        "diagnostics": [],
        "capabilities": {
            "python": {
                "definition": "complete",
                "references": "dynamic" if dynamic or invalid else "complete",
                "explain": "complete" if dynamic or invalid else "none",
            }
        },
    }


def clang_index(request):
    from importlib.metadata import version

    from clang import cindex

    toolchain = request.get("toolchain")
    if (
        not isinstance(toolchain, dict)
        or set(toolchain) != {"package", "version", "bindingSha256", "librarySha256"}
        or toolchain["package"] != "libclang"
        or toolchain["version"] != "18.1.1"
    ):
        raise ValueError("C/C++ requires an exact libclang toolchain declaration")

    def verify_toolchain():
        binding = Path(cindex.__file__).resolve(strict=True)
        library = Path(cindex.conf.get_cindex_library()._name).resolve(strict=True)
        if (
            version("libclang") != toolchain["version"]
            or digest(binding.read_bytes()) != toolchain["bindingSha256"]
            or digest(library.read_bytes()) != toolchain["librarySha256"]
        ):
            raise ValueError("C/C++ libclang binding or native library differs from the frozen toolchain")

    verify_toolchain()
    sources = Sources(request["directory"])
    index = cindex.Index.create()
    symbols, occurrences, compiled, unresolved = {}, [], set(), []
    if not request.get("units"):
        raise ValueError("C/C++ requires exact, explicit compile units and arguments")

    def location(extent):
        if not extent.start.file or not extent.end.file or extent.start.file.name != extent.end.file.name:
            raise ValueError("non-contiguous macro location cannot be represented as a source token")
        key = sources.add(extent.start.file.name, "cpp")
        return {"file": key, "start": extent.start.offset, "end": extent.end.offset}

    for unit in request["units"]:
        filename = (sources.root / unit["file"]).resolve(strict=True)
        filename.relative_to(sources.root)
        args = unit["arguments"]
        if not isinstance(args, list) or not all(isinstance(arg, str) for arg in args):
            raise ValueError("compile arguments must be an explicit argv array without a compiler executable")
        if any(
            arg.startswith(("-fplugin", "-load", "@")) or arg in ("-Xclang", "-Xpreprocessor") for arg in args
        ):
            raise ValueError("compiler plugins/response files require an explicitly captured toolchain input")
        tu = index.parse(
            str(filename),
            args=["-working-directory", str(sources.root), *args],
            options=cindex.TranslationUnit.PARSE_DETAILED_PROCESSING_RECORD,
        )
        diagnostics = [str(d) for d in tu.diagnostics if d.severity >= cindex.Diagnostic.Error]
        if diagnostics:
            raise ValueError("C/C++ analysis failed:\n" + "\n".join(diagnostics))
        includes = {str(filename), *(inc.include.name for inc in tu.get_includes())}
        for physical in sorted(includes):
            key = sources.add(physical, "cpp")
            if not key.startswith("@dependencies/"):
                compiled.add(key)
            else:
                continue
            file = tu.get_file(physical)
            extent = cindex.SourceRange.from_locations(
                cindex.SourceLocation.from_offset(tu, file, 0),
                cindex.SourceLocation.from_offset(tu, file, len(sources.bytes[key])),
            )
            for token in tu.get_tokens(extent=extent):
                if token.kind != cindex.TokenKind.IDENTIFIER:
                    continue
                loc = location(token.extent)
                cursor = token.cursor
                target = cursor.referenced
                if target is None and (
                    cursor.kind.is_declaration() or cursor.kind == cindex.CursorKind.MACRO_DEFINITION
                ):
                    target = cursor
                if target is None:
                    unresolved.append(loc)
                    continue
                if not (target.kind.is_declaration() or target.kind == cindex.CursorKind.MACRO_DEFINITION):
                    unresolved.append(loc)
                    continue
                declaration = target.get_definition() or target
                # Token locations are native bindings; do not search for spelling in declaration text.
                point = declaration.location
                decls = []
                if point.file:
                    declfile = sources.add(point.file.name, "cpp")
                    raw = sources.bytes[declfile]
                    spelling = declaration.spelling.encode("utf-8")
                    end = point.offset + len(spelling)
                    # Operators/constructors/macros may have a non-name extent. Keep a point target.
                    if raw[point.offset : end] != spelling:
                        end = point.offset
                    decls = [{"file": declfile, "start": point.offset, "end": end}]
                usr = target.canonical.get_usr()
                identity = digest(
                    json.dumps(
                        ["clang/1", usr or [target.kind.name, target.spelling, decls]],
                        sort_keys=True,
                    )
                )
                record = symbols.setdefault(
                    identity,
                    {
                        "id": identity,
                        "name": target.spelling,
                        "kind": target.kind.name,
                        "definitions": [],
                        "language": "cpp",
                        "status": "static",
                    },
                )
                for decl in decls:
                    if decl not in record["definitions"]:
                        record["definitions"].append(decl)
                occurrences.append(
                    {
                        **loc,
                        "symbol": identity,
                        "role": "definition" if loc in decls else "reference",
                    }
                )
    needed = set(compiled)
    for symbol in symbols.values():
        needed.update(loc["file"] for loc in symbol["definitions"])
    sources.files = {name: file for name, file in sources.files.items() if name in needed}
    verify_toolchain()
    return {
        "version": 1,
        "backend": "libclang/18.1.1/1",
        "files": sources.files,
        "symbols": list(symbols.values()),
        "occurrences": occurrences,
        "compiled": sorted(compiled),
        "unresolved": unresolved,
        "diagnostics": [],
    }


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--toolchain"]:
            json.dump(python_toolchain(), sys.stdout, sort_keys=True)
            sys.exit(0)
        request = json.load(sys.stdin)
        backend = request.get("backend")
        if backend not in ("python", "clang"):
            raise ValueError("unknown native provider")
        output = python_index(request) if backend == "python" else clang_index(request)
        json.dump(output, sys.stdout, ensure_ascii=False, sort_keys=True)
    except Exception as error:
        import traceback

        traceback.print_exc()
        print(str(error), file=sys.stderr)
        sys.exit(1)
