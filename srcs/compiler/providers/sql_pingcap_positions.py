#!/usr/bin/env python3
"""Prove exact spans for PingCAP CREATE TABLE declarations; never infer SQL refs."""

import hashlib
import json
import sys
from pathlib import Path

import sqlglot
from sql_native import package_digest
from sqlglot.tokens import TokenType


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def identifier(tokens, at: int, source: str):
    if at >= len(tokens):
        raise ValueError("missing SQL identifier token")
    quoted = tokens[at].token_type == TokenType.UNKNOWN and tokens[at].text == "`"
    if quoted:
        if (
            at + 2 >= len(tokens)
            or tokens[at + 2].token_type != TokenType.UNKNOWN
            or tokens[at + 2].text != "`"
        ):
            raise ValueError("unclosed or nonliteral MySQL quoted identifier")
        token = tokens[at + 1]
        if tokens[at].end + 1 != token.start or token.end + 1 != tokens[at + 2].start:
            raise ValueError("quoted identifier tokens are not contiguous")
        next_at = at + 3
    else:
        token = tokens[at]
        next_at = at + 1
    if (not quoted and token.token_type != TokenType.VAR) or source[
        token.start : token.end + 1
    ] != token.text:
        raise ValueError(
            f"MySQL identifier has no exact source token: {token.token_type.name} {token.text!r} at {token.start}"
        )
    return token.text, token.start, token.end + 1, next_at


def create_body_segments(tokens, opening: int):
    if tokens[opening].token_type != TokenType.L_PAREN:
        raise ValueError("CREATE TABLE lacks a structural column list")
    depth, first, segments = 1, opening + 1, []
    for at in range(opening + 1, len(tokens)):
        kind = tokens[at].token_type
        if kind == TokenType.L_PAREN:
            depth += 1
        elif kind == TokenType.R_PAREN:
            depth -= 1
            if depth == 0:
                if first >= at:
                    raise ValueError("empty trailing CREATE TABLE item")
                segments.append(tokens[first:at])
                return segments
            if depth < 0:
                raise ValueError("CREATE TABLE parentheses underflow")
        elif kind == TokenType.COMMA and depth == 1:
            if first >= at:
                raise ValueError("empty CREATE TABLE item")
            segments.append(tokens[first:at])
            first = at + 1
    raise ValueError("CREATE TABLE column list is not closed")


def source_positions(source: str, declarations: list[dict]):
    tokens = sqlglot.Tokenizer(dialect="mysql").tokenize(source)
    prefix = [0]
    for char in source:
        prefix.append(prefix[-1] + len(char.encode("utf8")))
    openings = [
        at
        for at in range(len(tokens) - 1)
        if tokens[at].token_type == TokenType.CREATE and tokens[at + 1].token_type == TokenType.TABLE
    ]
    if len(openings) != len(declarations):
        raise ValueError("PingCAP CREATE TABLE count differs from MySQL token stream")
    output = []
    for opening, declaration in zip(openings, declarations, strict=True):
        name, start, end, next_at = identifier(tokens, opening + 2, source)
        if name != declaration["name"]:
            raise ValueError("PingCAP table name differs from source token")
        table = {"name": name, "start": prefix[start], "end": prefix[end], "columns": []}
        segments = create_body_segments(tokens, next_at)
        expected = declaration["columns"]
        if len(segments) < len(expected) or len({value.casefold() for value in expected}) != len(expected):
            raise ValueError("missing or ambiguous CREATE TABLE column declarations")
        for column_name, segment in zip(expected, segments, strict=False):
            actual, column_start, column_end, _ = identifier(segment, 0, source)
            if actual != column_name:
                raise ValueError(f"PingCAP column name differs from source token: {column_name}")
            table["columns"].append(
                {"name": actual, "start": prefix[column_start], "end": prefix[column_end]}
            )
        for segment in segments[len(expected) :]:
            head = segment[0]
            if head.token_type != TokenType.PRIMARY_KEY and not (
                head.token_type == TokenType.VAR
                and head.text.upper() in {"KEY", "INDEX", "CONSTRAINT", "FOREIGN"}
            ):
                raise ValueError(f"unaudited CREATE TABLE trailing item: {head.text}")
        output.append(table)
    return output


def main():
    request = json.load(sys.stdin)
    parser = request["parser"]
    if (
        sqlglot.__version__ != "27.29.0"
        or parser["version"] != "27.29.0"
        or package_digest(Path(sqlglot.__file__).parent) != parser["packageSha256"]
    ):
        raise ValueError("SQLGlot tokenizer package differs from frozen audit")
    results = []
    for file in request["files"]:
        source = file["source"]
        if digest(source.encode("utf8")) != file["sha256"]:
            raise ValueError(f"SQL source bytes changed: {file['file']}")
        try:
            tables = source_positions(source, file["tables"])
        except ValueError as error:
            raise ValueError(f"{file['file']}: {error}") from error
        results.append({"file": file["file"], "tables": tables})
    print(json.dumps(results, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"PingCAP SQL source positions failed: {error}", file=sys.stderr)
        sys.exit(1)
