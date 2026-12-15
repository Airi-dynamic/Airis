"""Frozen MySQL AST roles. Unsupported dialect syntax fails; no lexical fallback receipt."""

import hashlib
import json
import logging
import re
import sys
from pathlib import Path

import sqlglot
from sqlglot import Dialect, exp
from sqlglot.errors import ErrorLevel

PARSER_VERSION = "27.29.0"
SYNTAX_VERSION = "MySQL dialect / SQLGlot 27.29.0 audited subset"
NODES = set(
    """AddConstraint Alias Alter AlterColumn Anonymous AutoIncrementColumnConstraint
AutoIncrementProperty Boolean CharacterSetProperty CollateProperty Column ColumnConstraint
ColumnDef ColumnPosition CommentColumnConstraint Constraint Create CurrentTimestamp DataType
DataTypeParam DefaultColumnConstraint Drop EQ EngineProperty ForeignKey From Identifier
IndexColumnConstraint IndexParameters Insert Join Literal Neg NotNullColumnConstraint Null
OnUpdateColumnConstraint Ordered PrimaryKey PrimaryKeyColumnConstraint Properties Reference
Schema SchemaCommentProperty Select Semicolon Table TableAlias Tuple UniqueColumnConstraint
Update Values Var Where""".split()
)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def package_digest(directory):
    package = Path(directory)
    parts = []
    for file in sorted(package.rglob("*.py")):
        parts.append(
            str(file.relative_to(package)).encode() + b"\0" + hashlib.sha256(file.read_bytes()).digest()
        )
    return sha(b"".join(parts))


def index(request):
    parser = request["parser"]
    if (
        sqlglot.__version__ != PARSER_VERSION
        or parser.get("version") != PARSER_VERSION
        or package_digest(Path(sqlglot.__file__).parent) != parser.get("packageSha256")
    ):
        raise ValueError("MySQL parser package differs from frozen configuration")
    guide_path = Path(request["guides"])
    guide_bytes = guide_path.read_bytes()
    if sha(guide_bytes) != parser.get("guidesSha256"):
        raise ValueError("MySQL guide corpus differs from frozen configuration")
    corpus = json.loads(guide_bytes)
    if (
        corpus.get("schema") != 1
        or corpus.get("language") != "sql"
        or corpus.get("syntaxVersion") != SYNTAX_VERSION
    ):
        raise ValueError("unsupported MySQL guide corpus")
    expected_cards = {
        "CREATE",
        "ALTER",
        "INSERT",
        "SELECT",
        "UPDATE",
        "DROP",
        "JOIN",
        "FOREIGN",
        "SET",
        "ROLLBACK",
    }
    if set(corpus["guides"]) != expected_cards:
        raise ValueError("MySQL guide corpus does not cover the reviewed actions")
    guides, guide_ids = [], {}
    for key, card in sorted(corpus["guides"].items()):
        if not card.get("titleZh") or len(card.get("bodyZh", "")) < 80 or not card.get("sources"):
            raise ValueError(f"incomplete MySQL card: {key}")
        identity = sha(json.dumps([SYNTAX_VERSION, key, card], sort_keys=True, ensure_ascii=False).encode())
        guide_ids[key] = identity
        guides.append({"id": identity, "language": "sql", **card})
    root = Path(request["directory"]).resolve(strict=True)
    if not root.is_absolute():
        raise ValueError("MySQL workspace must be absolute")
    files, compiled, symbols, occurrences, dynamic = {}, [], [], [], []
    tokenizer = Dialect.get_or_raise("mysql").tokenizer_class()
    logging.getLogger("sqlglot").setLevel(logging.ERROR)

    def executable_comments(text):
        """Find bang comments outside strings and ordinary comments, preserving offsets."""
        found = []
        index = 0
        while index < len(text):
            char = text[index]
            if char in ("'", '"', "`"):
                quote = char
                index += 1
                while index < len(text):
                    if text[index] == "\\":
                        index += 2
                    elif text[index] == quote:
                        if index + 1 < len(text) and text[index + 1] == quote:
                            index += 2
                        else:
                            index += 1
                            break
                    else:
                        index += 1
                continue
            if char == "#" or (
                text.startswith("--", index) and (index + 2 == len(text) or text[index + 2].isspace())
            ):
                stop = text.find("\n", index)
                index = len(text) if stop < 0 else stop + 1
                continue
            if text.startswith("/*", index):
                stop = text.find("*/", index + 2)
                if stop < 0:
                    raise ValueError("unclosed MySQL comment")
                if text.startswith("/*!", index):
                    found.append((index, text[index : stop + 2]))
                index = stop + 2
                continue
            index += 1
        return found

    for name in sorted(request["files"]):
        if not name or name.startswith("/") or any(part in ("", ".", "..") for part in name.split("/")):
            raise ValueError(f"unsafe MySQL source path: {name}")
        file = (root / name).resolve(strict=True)
        file.relative_to(root)
        data = file.read_bytes()
        text = data.decode("utf-8")
        guarded = executable_comments(text)
        try:
            statements = sqlglot.parse(text, read="mysql", error_level=ErrorLevel.IMMEDIATE)
        except Exception as error:
            raise ValueError(f"{name}: MySQL dialect parse failed: {error}") from error
        types = {type(node).__name__ for statement in statements if statement for node in statement.walk()}
        unknown = types - NODES
        if unknown:
            raise ValueError(f"{name}: unaudited MySQL AST roles: {sorted(unknown)}")
        if "Command" in types:
            raise ValueError(f"{name}: SQLGlot Command passthrough is not a parsed statement")
        prefix = [0]
        for char in text:
            prefix.append(prefix[-1] + len(char.encode("utf-8")))
        for first, raw in guarded:
            versioned = re.fullmatch(
                r"/\*!\s*([0-9]{5,6})\s*(SET\b.*?)\s*\*/", raw, flags=re.IGNORECASE | re.DOTALL
            )
            rollback = re.fullmatch(r"/\*!\s*(rollback)\s*\*/", raw, flags=re.IGNORECASE)
            if versioned:
                guard, body = versioned.group(1), versioned.group(2)
                parsed = sqlglot.parse(body, read="mysql", error_level=ErrorLevel.IMMEDIATE)
                if len(parsed) != 1 or not isinstance(parsed[0], exp.Set):
                    raise ValueError(f"{name}: versioned MySQL comment is not exactly one SET statement")
                key = "SET"
                keyword_start = first + versioned.start(2)
                reason = f"MySQL version-guarded SET executes only when server version >= {guard}; session state is not frozen"
            elif rollback:
                key = "ROLLBACK"
                keyword_start = first + rollback.start(1)
                reason = "unversioned MySQL bang comment contains ROLLBACK; migration-tool handling and transaction state are not frozen"
            else:
                raise ValueError(f"{name}: unaudited MySQL executable comment: {raw[:80]}")
            occurrences.append(
                {
                    "file": name,
                    "start": prefix[keyword_start],
                    "end": prefix[keyword_start + len(key)],
                    "guide": guide_ids[key],
                    "role": "guide",
                }
            )
            dynamic.append({"file": name, "start": prefix[first], "reason": reason})

        def span(node, *, name=name, prefix=prefix):
            meta = node.meta
            first, last = meta.get("start"), meta.get("end")
            if (
                not isinstance(first, int)
                or not isinstance(last, int)
                or first < 0
                or last < first
                or last + 1 >= len(prefix)
            ):
                raise ValueError(f"{name}: MySQL node lacks a proven source position: {node}")
            return prefix[first], prefix[last + 1]

        def add_definition(node, kind, *, name=name):
            start, end = span(node)
            identity = sha(
                json.dumps(["sql-source-definition/1", name, start, end, kind], ensure_ascii=False).encode()
            )
            symbol = {
                "id": identity,
                "name": node.this,
                "kind": kind,
                "language": "sql",
                "status": "static",
                "definitions": [{"file": name, "start": start, "end": end}],
            }
            symbols.append(symbol)
            occurrences.append(
                {"file": name, "start": start, "end": end, "symbol": identity, "role": "definition"}
            )
            return node

        definition_nodes = set()
        for statement in statements:
            if not statement:
                continue
            if isinstance(statement, exp.Create) and str(statement.args.get("kind", "")).upper() == "TABLE":
                table = statement.this.this if isinstance(statement.this, exp.Schema) else statement.this
                if not isinstance(table, exp.Table) or not isinstance(table.this, exp.Identifier):
                    raise ValueError(f"{name}: CREATE TABLE name is not a literal identifier")
                definition_nodes.add(add_definition(table.this, "sql-table"))
            for node in statement.walk():
                if isinstance(node, exp.ColumnDef):
                    if not isinstance(node.this, exp.Identifier):
                        raise ValueError(f"{name}: computed column declaration needs review")
                    definition_nodes.add(add_definition(node.this, "sql-column"))
                elif isinstance(node, exp.Identifier) and node not in definition_nodes:
                    start, _ = span(node)
                    dynamic.append(
                        {
                            "file": name,
                            "start": start,
                            "reason": "SQL name resolution depends on the applied schema migrations, aliases and database state",
                        }
                    )
        for token in tokenizer.tokenize(text):
            key = token.text.upper()
            if key not in guide_ids:
                continue
            start, end = prefix[token.start], prefix[token.end + 1]
            occurrences.append(
                {"file": name, "start": start, "end": end, "guide": guide_ids[key], "role": "guide"}
            )
        files[name] = {"text": text, "hash": sha(data), "language": "sql"}
        compiled.append(name)
    if (
        package_digest(Path(sqlglot.__file__).parent) != parser["packageSha256"]
        or sha(guide_path.read_bytes()) != parser["guidesSha256"]
    ):
        raise ValueError("MySQL parser or guides changed during prebuild")
    return {
        "version": 1,
        "backend": "sqlglot-mysql/27.29.0",
        "files": files,
        "compiled": compiled,
        "symbols": symbols,
        "guides": guides,
        "occurrences": occurrences,
        "dynamic": dynamic,
        "unresolved": [],
        "diagnostics": [],
        "capabilities": {"sql": {"definition": "dynamic", "references": "dynamic", "explain": "complete"}},
    }


if __name__ == "__main__":
    try:
        print(json.dumps(index(json.load(sys.stdin)), ensure_ascii=False, separators=(",", ":")))
    except Exception as error:
        print(f"MySQL index failed: {error}", file=sys.stderr)
        sys.exit(1)
