"""Build the existing libclang 17.0.6 lexical engine from original source.
Only the native library and original Python bindings enter its immutable runtime.
No wheel, installed library or remote compiled output is copied.
"""

import ctypes
import hashlib
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

ROOT = pathlib.Path(sys.argv[1]).resolve()
JOBS = int(sys.argv[2])
BASE = ROOT / ".cache/toolchains/libclang1706-local"
SOURCE = BASE / "source"
ARCHIVE = ROOT / ".cache/native-sources/llvm-6009708b-build-source.tar.gz"
ARCHIVE_SHA = "b0151ce0bc58dce3db68903e3089c2a62893e8a461a8595ec58611914e1d3839"
report = {
    "version": 1,
    "accepted": False,
    "published": False,
    "phases": [],
    "upstreamCommit": "6009708b4367171ccdbf4b5905cb6a803753fe18",
    "upstreamArchiveSha256": "1b0dd2e445ebe7406f4982cb39de02f8c07f19e6ef2182e49164d9e6421dc9ec",
    "sourceArchiveSha256": ARCHIVE_SHA,
}
BASE.mkdir(parents=True, exist_ok=True)


def sha(file):
    with open(file, "rb") as stream:
        digest = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
        return digest.hexdigest()


def key(*values):
    return hashlib.sha256(json.dumps(values, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def run(label, args):
    print("[libclang-source] " + label, flush=True)
    began = time.monotonic()
    subprocess.run([str(a) for a in args], cwd=BASE, check=True)
    report["phases"].append(
        {
            "phase": label,
            "argv": [str(a) for a in args],
            "elapsedMs": round((time.monotonic() - began) * 1000),
        }
    )


try:
    if sha(ARCHIVE) != ARCHIVE_SHA:
        raise ValueError("filtered original LLVM source differs")
    SOURCE.mkdir(exist_ok=True)
    if SOURCE.resolve() != SOURCE:
        raise ValueError("redirected LLVM source")
    inventory = []
    with tarfile.open(ARCHIVE) as original:
        for entry in original:
            parts = pathlib.PurePosixPath(entry.name).parts
            if (
                not parts
                or parts[0] not in {"llvm", "clang", "cmake", "third-party"}
                or ".." in parts
                or not entry.isfile()
            ):
                raise ValueError("unexpected filtered original source")
            file = SOURCE.joinpath(*parts)
            if file.is_symlink() or file.parent.resolve() != file.parent:
                raise ValueError("redirected LLVM input")
            content = original.extractfile(entry).read()
            expected = hashlib.sha256(content).hexdigest()
            if not file.is_file() or sha(file) != expected:
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(content)
                file.chmod(entry.mode & 0o777)
            inventory.append([str(file.relative_to(SOURCE)), expected])
    report["sourceFiles"] = len(inventory)
    report["preparedSourcesSha256"] = key(inventory)
    tools = {
        name: {"file": str(pathlib.Path(shutil.which(name)).resolve()), "sha256": sha(shutil.which(name))}
        for name in ("cmake", "ninja", "cc", "c++", "python3")
    }
    report["tools"] = tools
    options = [
        "-G",
        "Ninja",
        "-DCMAKE_BUILD_TYPE=Release",
        "-DCMAKE_CXX_FLAGS=-include cstdint",
        "-DCMAKE_CXX_FLAGS_RELEASE=-O2 -DNDEBUG",
        "-DCMAKE_C_FLAGS_RELEASE=-O2 -DNDEBUG",
        "-DCMAKE_C_COMPILER=" + tools["cc"]["file"],
        "-DCMAKE_CXX_COMPILER=" + tools["c++"]["file"],
        "-DLLVM_ENABLE_PROJECTS=clang",
        "-DLLVM_TARGETS_TO_BUILD=X86",
        "-DLLVM_INCLUDE_TESTS=OFF",
        "-DCLANG_INCLUDE_TESTS=OFF",
        "-DLLVM_INCLUDE_EXAMPLES=OFF",
        "-DCLANG_BUILD_EXAMPLES=OFF",
        "-DLLVM_INCLUDE_DOCS=OFF",
        "-DCLANG_INCLUDE_DOCS=OFF",
        "-DLLVM_INCLUDE_BENCHMARKS=OFF",
        "-DLLVM_ENABLE_TERMINFO=OFF",
        "-DLLVM_ENABLE_ZSTD=OFF",
        "-DLLVM_PARALLEL_LINK_JOBS=1",
    ]
    report["recipe"] = key(report["preparedSourcesSha256"], tools, options)
    build = BASE / ("build-" + report["recipe"][:16])
    report["build"] = str(build)
    run("configure", [tools["cmake"]["file"], "-S", SOURCE / "llvm", "-B", build, *options])
    run(
        "compile-libclang",
        [tools["cmake"]["file"], "--build", build, "--parallel", JOBS, "--target", "libclang"],
    )
    for name, expected in inventory:
        if sha(SOURCE / name) != expected:
            raise ValueError("original source changed while building: " + name)
    library = (build / "lib" / ("libclang.dylib" if sys.platform == "darwin" else "libclang.so")).resolve()
    if not str(library).startswith(str(build) + os.sep):
        raise ValueError("redirected built library")

    class CXString(ctypes.Structure):
        _fields_ = [("data", ctypes.c_void_p), ("private_flags", ctypes.c_uint)]

    native = ctypes.CDLL(str(library))
    native.clang_getClangVersion.restype = CXString
    native.clang_getCString.argtypes = [CXString]
    native.clang_getCString.restype = ctypes.c_char_p
    native.clang_disposeString.argtypes = [CXString]
    version = native.clang_getClangVersion()
    version_text = native.clang_getCString(version).decode()
    native.clang_disposeString(version)
    if not re.search(r"\bclang version 17\.0\.6\b", version_text):
        raise ValueError("unexpected native lexical version: " + version_text)
    binding_root = SOURCE / "clang/bindings/python/clang"
    bindings = [[name, sha(binding_root / name)] for name in ("__init__.py", "cindex.py", "enumerations.py")]
    report["librarySha256"] = sha(library)
    report["bindingsSha256"] = key("libclang-python-bindings/1", bindings)
    report["nativeVersion"] = version_text
    identity = key("libclang-runtime/1", report["librarySha256"], report["bindingsSha256"])
    destination = BASE / ("runtime-" + identity[:16])
    if not destination.exists():
        stage = pathlib.Path(tempfile.mkdtemp(prefix="runtime-prepare-", dir=BASE))
        (stage / "clang/native").mkdir(parents=True)
        # The lexical consumer explicitly passes this path to ctypes on both
        # platforms; the normalized name does not imply an ELF file format.
        shutil.copyfile(library, stage / "clang/native/libclang.so")
        for name, _expected in bindings:
            shutil.copyfile(binding_root / name, stage / "clang" / name)
        stage.rename(destination)
    if destination.resolve() != destination or (destination / "clang/native/libclang.so").is_symlink():
        raise ValueError("redirected lexical runtime")
    if sha(destination / "clang/native/libclang.so") != report["librarySha256"] or any(
        sha(destination / "clang" / name) != expected for name, expected in bindings
    ):
        raise ValueError("existing lexical runtime differs")
    report.update(
        status="libclang-rebuilt-native-version-verified",
        directory=str(destination),
        libraryBytes=library.stat().st_size,
        bindings=bindings,
    )
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    if "stage" in locals() and stage.exists():
        shutil.rmtree(stage)
    (BASE / "build-report.json").write_text(json.dumps(report, indent=2) + "\n")
