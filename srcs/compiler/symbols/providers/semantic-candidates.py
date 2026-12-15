"""Frozen grammar positions and declaration extents; no semantic answers are inferred here."""

import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path

import tree_sitter_language_pack
from tree_sitter_language_pack import get_parser


def analyze(request):
    language = request["language"]
    if language not in {"go", "rust", "java", "python", "typescript", "javascript", "vue"}:
        raise ValueError("unsupported semantic candidate language")
    grammar_name = language
    if importlib.metadata.version("tree-sitter-language-pack") != "0.13.0":
        raise ValueError("candidate grammar package version mismatch")
    library = Path(tree_sitter_language_pack.__file__).parent / "bindings" / (grammar_name + ".abi3.so")
    if hashlib.sha256(library.read_bytes()).hexdigest() != request["grammarSha256"]:
        raise ValueError("candidate grammar binary differs from lock")
    source = Path(request["file"]).read_bytes()
    if hashlib.sha256(source).hexdigest() != request["sourceSha256"]:
        raise ValueError("candidate source differs from frozen file")
    parser = get_parser(grammar_name)
    tree = parser.parse(source)
    candidates, declarations = {}, []
    last_start = line = column = 0
    declaration_types = {
        "function_definition",
        "function_declaration",
        "method_definition",
        "method_declaration",
        "function_item",
        "struct_item",
        "enum_item",
        "impl_item",
        "trait_item",
        "type_item",
        "class_definition",
        "class_declaration",
        "interface_declaration",
        "constructor_declaration",
        "type_declaration",
        "const_declaration",
        "var_declaration",
        "lexical_declaration",
        "assignment",
        "import_statement",
        "import_from_statement",
        "use_declaration",
    }
    if language == "go":
        # A definition can reach one member of a grouped const/var/type
        # declaration. Scheduling its whole group scans unrelated SDK APIs.
        # The native service still reads the complete frozen AST for answers.
        declaration_types.update({"const_spec", "var_spec", "type_spec", "type_alias"})

    def visit(node, base=0):
        nonlocal last_start, line, column
        if "comment" in node.type:
            return
        if language == "rust" and node.prev_named_sibling is not None:
            sibling = node.prev_named_sibling
            while sibling is not None and sibling.type == "attribute_item":
                attribute = source[sibling.start_byte : sibling.end_byte].decode("utf-8")
                if attribute.replace(" ", "") in {"#[cfg(test)]", "#[test]"}:
                    return
                sibling = sibling.prev_named_sibling
        start, end = node.start_byte + base, node.end_byte + base
        if (
            language == "vue"
            and node.type == "raw_text"
            and node.parent.type in {"script_element", "interpolation"}
        ):
            ts_lib = Path(tree_sitter_language_pack.__file__).parent / "bindings/typescript.abi3.so"
            if hashlib.sha256(ts_lib.read_bytes()).hexdigest() != request["embeddedGrammarSha256"]:
                raise ValueError("Vue embedded TypeScript grammar differs from lock")
            embedded = get_parser("typescript").parse(source[start:end])
            visit(embedded.root_node, start)
            return
        if node.type in declaration_types:
            ranges = [[start, end]]
            if node.type in {
                "class_definition",
                "class_declaration",
                "struct_item",
                "impl_item",
                "trait_item",
                "interface_declaration",
                "type_declaration",
            }:

                def method_bodies(child):
                    if child.type in {
                        "function_definition",
                        "function_declaration",
                        "function_item",
                        "method_definition",
                        "method_declaration",
                        "constructor_declaration",
                    }:
                        body = child.child_by_field_name("body")
                        if body is not None:
                            yield [body.start_byte + base, body.end_byte + base]
                    else:
                        for descendant in child.children:
                            yield from method_bodies(descendant)

                # Tree order and stopping at each method give disjoint bodies.
                # Emit their complement once, including the final class suffix.
                ranges = []
                cursor = start
                for a, b in method_bodies(node):
                    if cursor < a:
                        ranges.append([cursor, a])
                    cursor = b
                if cursor < end:
                    ranges.append([cursor, end])
            signature_ranges = ranges
            if node.type in {
                "function_definition",
                "function_declaration",
                "function_item",
                "method_definition",
                "method_declaration",
                "constructor_declaration",
                "class_definition",
                "class_declaration",
                "struct_item",
                "impl_item",
                "trait_item",
                "interface_declaration",
            }:
                # A reachable dependency type is not permission to scan every
                # member of an SDK class. Individual reached members are queued.
                body = node.child_by_field_name("body")
                if body is not None:
                    signature_ranges = [[start, body.start_byte + base]]
            if language == "go" and node.type == "var_spec":
                value = node.child_by_field_name("value")
                if value is not None:
                    signature_ranges = [[start, value.start_byte + base]]
            declarations.append(
                {
                    "start": start,
                    "end": end,
                    "kind": node.type,
                    "ranges": ranges,
                    "signatureRanges": signature_ranges,
                }
            )
        go_literal = language == "go" and node.type in {
            "int_literal",
            "float_literal",
            "imaginary_literal",
            "rune_literal",
            "interpreted_string_literal",
            "raw_string_literal",
        }
        if go_literal or (
            not node.children
            and (
                "identifier" in node.type
                or node.type
                in {
                    "integer",
                    "float",
                    "integer_literal",
                    "float_literal",
                    "number",
                    "string_content",
                    "string_fragment",
                    "string_literal",
                    "raw_string_literal",
                    "true",
                    "false",
                    "self",
                    "this",
                }
            )
        ):
            if end > start:
                # Walk the byte gaps once. Embedded Vue offsets already refer
                # to the enclosing file. Keep LF and UTF-16 column semantics.
                breaks = source.count(b"\n", last_start, start)
                if breaks:
                    line += breaks
                    column = 0
                    last_start = source.rfind(b"\n", last_start, start) + 1
                column += len(source[last_start:start].decode("utf-8").encode("utf-16-le")) // 2
                last_start = start
                spelling = source[start:end].decode("utf-8").split("\n")[0]
                candidates[start] = {
                    "line": line,
                    "character": column,
                    "length": len(spelling.encode("utf-16-le")) // 2,
                    "start": start,
                    "end": end,
                    "kind": node.type,
                }
        for child in node.children:
            visit(child, base)

    visit(tree.root_node)
    return {
        "version": 1,
        "candidates": list(candidates.values()),
        "declarations": declarations,
        "syntaxError": tree.root_node.has_error,
    }


if __name__ == "__main__":
    for request_line in sys.stdin.buffer:
        print(json.dumps(analyze(json.loads(request_line)), separators=(",", ":")), flush=True)
