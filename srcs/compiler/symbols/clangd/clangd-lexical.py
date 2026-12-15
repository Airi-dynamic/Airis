"""Compiler lexical positions only; all semantic answers still come from clangd."""

import ctypes
import json
import re
import sys

from clang import cindex

# Bind to the exact library authenticated by the host. Package metadata is
# neither necessary for source-built bindings nor proof of the loaded engine.
cindex.Config.set_library_file(sys.argv[4])


class CXString(ctypes.Structure):
    _fields_ = [("data", ctypes.c_void_p), ("private_flags", ctypes.c_uint)]


native = ctypes.CDLL(sys.argv[4])
native.clang_getClangVersion.restype = CXString
native.clang_getCString.argtypes = [CXString]
native.clang_getCString.restype = ctypes.c_char_p
native.clang_disposeString.argtypes = [CXString]
raw_version = native.clang_getClangVersion()
version_text = native.clang_getCString(raw_version).decode("utf-8")
native.clang_disposeString(raw_version)
match = re.search(r"\bclang version (\d+\.\d+\.\d+)\b", version_text)
version = match.group(1) if match else None
if version != sys.argv[2]:
    raise RuntimeError("actual libclang lexical version differs from the project lock")
filename = sys.argv[1]
index = cindex.Index.create()
# No ambient dependency lookup is needed to lex a frozen file. Missing includes
# are intentionally immaterial here; parsing diagnostics are obtained from the
# actual clangd compilation context by the caller, never from this TU.
unit = index.parse(
    filename,
    args=[
        "-x",
        sys.argv[3],
        "-std=gnu++17" if sys.argv[3] == "c++" else "-std=gnu11",
        "-nostdinc",
        "-nostdinc++",
    ],
    options=cindex.TranslationUnit.PARSE_SKIP_FUNCTION_BODIES,
)
source = unit.get_file(filename)
with open(filename, "rb") as stream:
    size = len(stream.read())
extent = cindex.SourceRange.from_locations(
    cindex.SourceLocation.from_offset(unit, source, 0), cindex.SourceLocation.from_offset(unit, source, size)
)
tokens = []
for token in unit.get_tokens(extent=extent):
    if token.kind not in (cindex.TokenKind.IDENTIFIER, cindex.TokenKind.LITERAL):
        continue
    tokens.append(
        {
            "start": token.extent.start.offset,
            "end": token.extent.end.offset,
            "kind": "lexical-identifier" if token.kind == cindex.TokenKind.IDENTIFIER else "lexical-literal",
        }
    )
print(json.dumps({"version": version, "tokens": tokens}, separators=(",", ":")))
