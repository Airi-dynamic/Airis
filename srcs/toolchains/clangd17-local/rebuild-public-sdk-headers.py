"""Install original public SDK headers and run their native type configuration.

No MySQL library is linked or claimed here. Navigation consumes these headers,
not a database client process. The original Connector CMake subdirectory owns
its configuration checks and public install list.
"""

import base64
import gzip
import hashlib
import json
import pathlib
import re
import shutil
import sys
import tarfile

ROOT = pathlib.Path(sys.argv[1]).resolve()
BASE = ROOT / ".cache/toolchains/analysis-deps-local"
CORE = ROOT / "srcs/toolchains/clangd17-local/build-analysis-deps.py"
CORE_SHA = "f5af55816f52f9d62554fc093b7e0aaebf1a161b05111d630d635ca2d243e9c1"
content = CORE.read_bytes()
if hashlib.sha256(content).hexdigest() != CORE_SHA:
    raise ValueError("unreviewed native dependency producer module")
scope = {"__name__": "native_dependency_producers"}
exec(compile(content, str(CORE), "exec"), scope)
sha, run, prepare = (scope[name] for name in ("sha", "run", "prepare"))
PREFIX, report = scope["PREFIX"], scope["report"]
BOOST_HEADERS_SHA = "c254cfd9268326829d9208012dfb91af209c9e81c03e05ad71e41ba68d243b95"

try:
    before_file = BASE / "extra-report.json"
    before_bytes = before_file.read_bytes()
    before = json.loads(before_bytes)
    if before.get("status") != "native-project-extra-dependencies-source-rebuilt" or before.get(
        "prefix"
    ) != str(PREFIX):
        raise ValueError("complete source-built base SDK required")
    for entry in before["outputs"]:
        file = PREFIX / entry["file"]
        if (
            not file.is_relative_to(PREFIX)
            or file.parent.resolve() != file.parent
            or sha(file) != entry["sha256"]
        ):
            raise ValueError("base SDK changed: " + str(file))
    report["baseManifest"] = {"file": str(before_file), "sha256": hashlib.sha256(before_bytes).hexdigest()}
    report["producerModule"] = {"file": str(CORE), "sha256": CORE_SHA}
    boost_archive = "boost-1.74-original-headers.tar.gz"
    boost = prepare("boost-public-headers", boost_archive, BOOST_HEADERS_SHA)
    connector = prepare("mysql-connector-cpp", *scope["source_pins"]("public")["mysql-connector-cpp"])
    outputs = []
    # The original archive is the install declaration, not a scan of a prefix
    # or a mutable prior extraction directory.
    with tarfile.open(ROOT / ".cache/native-sources" / boost_archive) as source:
        for member in source:
            parts = pathlib.PurePosixPath(member.name).parts[1:]
            if not member.isfile() or not parts or parts[0] != "boost":
                continue
            relative = pathlib.Path(*parts)
            destination = PREFIX / "include" / relative
            if destination.is_symlink() or destination.parent.resolve() != destination.parent:
                raise ValueError("redirected public header installation")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(boost / relative, destination)
            outputs.append(destination)
    installation = scope["CATALOGUE"]["installation"]
    version_pin = installation["versionHeader"]
    manifest_id = installation["installedHeaders"]["sha256"][:16]
    version_header = (
        ROOT / ".cache/toolchains/native-inputs" / ("include-" + manifest_id) / "mariadb/mariadb_version.h"
    )
    if version_header.is_file():
        version_bytes = version_header.read_bytes()
        version_origin = {"file": str(version_header)}
    else:
        # A site can supply this installed header from a frozen source archive.
        archive = version_pin["archive"]
        source_archive = (ROOT / archive["path"]).resolve()
        if not source_archive.is_relative_to(ROOT / "assets/symbol-dependencies"):
            raise ValueError("invalid SDK header source archive")
        archive_bytes = source_archive.read_bytes()
        archive_sha = archive["sha256"]
        if hashlib.sha256(archive_bytes).hexdigest() != archive_sha:
            raise ValueError("declared SDK header source archive differs")
        objects = json.loads(gzip.decompress(archive_bytes))["objects"]
        version_bytes = base64.b64decode(objects[version_pin["sha256"]])
        version_origin = {"sourceArchive": str(source_archive), "archiveSha256": archive_sha}
    version_sha = hashlib.sha256(version_bytes).hexdigest()
    if version_sha != version_pin["sha256"]:
        raise ValueError("MariaDB version header differs from the locked SDK input")
    version = version_bytes.decode()
    server_version = re.search(r'^#define MYSQL_SERVER_VERSION\s+"([^"]+)"', version, re.M)[1]
    version_id = re.search(r"^#define MYSQL_VERSION_ID\s+(\d+)", version, re.M)[1]
    report["headerConfiguration"] = {
        **version_origin,
        "sha256": version_sha,
        "serverVersion": server_version,
        "versionId": int(version_id),
        "libraryLinked": False,
    }
    wrapper = BASE / "mysql-public-cmake"
    wrapper.mkdir(exist_ok=True)
    driver_headers = [
        connector / "driver" / name for name in ("mysql_connection.h", "mysql_driver.h", "mysql_error.h")
    ]
    cmake = "\n".join(
        [
            "cmake_minimum_required(VERSION 3.16)",
            "project(mysql_public_headers LANGUAGES C CXX)",
            "include(CheckIncludeFiles)",
            "include(CheckTypeSize)",
            "include(CheckFunctionExists)",
            f"include([[{connector / 'VersionInfo.cmake'}]])",
            'set(EDIT_WARNING_MESSAGE "Please do not edit this file - it is generated by cmake. Edit its source file instead.")',
            f'set(MYSQL_VERSION "{server_version}")',
            f"set(MYSQL_NUM_VERSION {version_id})",
            "set(Boost_VERSION 107400)",
            f'configure_file([[{connector / "cppconn/version_info.h.cmake"}]] "${{CMAKE_BINARY_DIR}}/cppconn/version_info.h" @ONLY)',
            f'add_subdirectory([[{connector / "cppconn"}]] "${{CMAKE_BINARY_DIR}}/cppconn")',
            "install(FILES " + " ".join(f"[[{file}]]" for file in driver_headers) + " DESTINATION include)",
            "",
        ]
    )
    (wrapper / "CMakeLists.txt").write_text(cmake)
    report["configurationSourceSha256"] = sha(wrapper / "CMakeLists.txt")
    build = BASE / "build/mysql-public-headers"
    run(
        "configure-mysql-public-headers",
        ["cmake", "-S", wrapper, "-B", build, "-G", "Ninja", "-DCMAKE_INSTALL_PREFIX=" + str(PREFIX)],
    )
    run("install-mysql-public-headers", ["cmake", "--install", build])
    outputs.extend(pathlib.Path(name) for name in (build / "install_manifest.txt").read_text().splitlines())
    report["outputs"] = [
        {"file": str(file.relative_to(PREFIX)), "sha256": sha(file), "bytes": file.stat().st_size}
        for file in sorted(set(outputs))
    ]
    report["status"] = "native-public-sdk-headers-source-rebuilt"
except BaseException as error:
    report.update(status="failed", error=str(error))
    raise
finally:
    (BASE / "public-headers-report.json").write_text(json.dumps(report, indent=2) + "\n")
