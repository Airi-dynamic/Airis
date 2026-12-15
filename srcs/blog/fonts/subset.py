# /// script
# requires-python = ">=3.11"
# dependencies = ["fonttools==4.69.1", "brotli==1.2.1"]
# ///
"""Partition staged Blog faces without touching the reader's original fonts.

The archive uses the two brand weights. A post adds more characters and a
sparse selection of the variable fallback fonts. Keep each original URL for
unseen characters (settings, search, future live content), with disjoint CSS
ranges so the browser need not fetch both faces for the same glyph.
"""

import hashlib
import io
import json
import re
import sys
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont


def ranges(points):
    spans = []
    for point in sorted(points):
        if spans and spans[-1][1] + 1 == point:
            spans[-1][1] = point
        else:
            spans.append([point, point])
    return ", ".join(f"U+{a:X}" if a == b else f"U+{a:X}-{b:X}" for a, b in spans)


def face_for(rule, file, points):
    body = re.sub(r"unicode-range:[^;]+;", "", rule).rstrip("} \n")
    body = re.sub(r"\./fonts/[\w.-]+\.woff2", "./fonts/" + file, body)
    return body + "\n  unicode-range: " + ranges(points) + ";\n}"


def compact(font, points):
    # Preserve hinting, OpenType features, weights and the original metrics.
    options = subset.Options()
    options.layout_features = ["*"]
    options.recalc_timestamp = False
    selection = subset.Subsetter(options=options)
    selection.populate(unicodes=points)
    selection.subset(font)
    out = io.BytesIO()
    font.save(out)
    return out.getvalue()


def shell_text(site):
    # The reader warms its settings panel during startup. Include the staged
    # shell and Blog overrides along with visible card metadata, without a
    # second hand-maintained list of UI strings.
    files = [
        site / "blog/site-profile.mjs",
        site / "blog/boot-copy.ts",
        site / "src/client/app.ts",
        site / "src/client/reader/reader-sidebar.ts",
        site / "src/client/reader/shortcuts.ts",
    ]
    for folder in (site / "src/components", site / "blog"):
        files.extend(folder.glob("*.tsx"))
    return "".join(ui_text(path) for path in files)


def ui_text(path):
    # These are hints for priority only. Omit comments from the estimate.
    # Every other codepoint remains reachable through its original face.
    return re.sub(r"/\*.*?\*/|^\s*//[^\n]*", "", path.read_text(), flags=re.S | re.M)


def reader_text(site):
    # Include lazily rendered labels from every reader module. New tools
    # should not need to register another list of strings for the font build.
    for path in (site / "src").rglob("*"):
        if path.suffix in (".ts", ".tsx", ".mjs"):
            yield ui_text(path)
    for path in (site / "src/styles").rglob("*.css"):
        yield from re.findall(r"\bcontent:\s*([^;]+);", path.read_text())


def cached_faces(folder):
    try:
        manifest = json.loads((folder / "manifest.json").read_text())
        return {item["file"]: item["sha256"] for item in manifest["assets"]}
    except (OSError, ValueError, KeyError, TypeError):
        return {}


def main():
    site = Path(sys.argv[1])
    root = site / "src/styles/fonts"
    manifest = root / "manifest.json"
    data = json.loads(manifest.read_text())
    usage = json.load(sys.stdin)
    previous = Path(sys.argv[2])
    cache = cached_faces(previous)
    recipe = hashlib.sha256(Path(__file__).read_bytes()).digest()
    archive = set(map(ord, usage["archive"] + shell_text(site))) | set(range(32, 127))
    article = set(map(ord, usage["article"])) | archive
    controls = set(map(ord, "".join(reader_text(site)))) - article
    rounds = [
        f["file"] for f in data["assets"] if f["file"].startswith("blog-chill-round-") and f["kind"] == "font"
    ]
    common = set.intersection(*(set(TTFont(root / f).getBestCmap()) for f in rounds))
    files = {f["sha256"]: f["file"] for f in data["assets"]}
    changes = {}

    def partition(match):
        rule = match.group()
        src = re.search(r"\./fonts/([\w.-]+\.woff2)", rule)
        if not src:
            return rule
        file = src[1]
        primary = file in rounds
        if not primary and "Reader Noto Sans SC" not in rule:
            return rule
        path = root / file
        font = TTFont(path, recalcTimestamp=False)
        covered = set(font.getBestCmap())
        # Preserve the original unicode-range assignment of neighbouring
        # subsets even when their physical fonts also contain common glyphs.
        declared = re.search(r"unicode-range:([^;]+);", rule)
        if declared:
            allowed = set()
            for start, end in re.findall(r"U\+([0-9a-f]+)(?:-([0-9a-f]+))?", declared[1], re.I):
                allowed.update(range(int(start, 16), int(end or start, 16) + 1))
            covered &= allowed
        if primary:
            # The last slice is small even if an unanticipated character
            # appears: a single glyph must not pull both full brand weights.
            groups = (archive, article - archive, controls, covered - article - controls)
        else:
            covered -= common
            groups = (article, controls)
        rules = []
        for group in groups:
            points = covered & group
            if not points:
                continue
            # A new post only invalidates the faces whose glyph sets change.
            # Reuse bytes from the previous build after checking its digest.
            key = hashlib.sha256(recipe + path.read_bytes() + ranges(points).encode()).hexdigest()
            name = f"blog-{key[:24]}.woff2"
            part = None
            if name in cache:
                try:
                    saved = (previous / name).read_bytes()
                    if hashlib.sha256(saved).hexdigest() == cache[name]:
                        part = saved
                except OSError:
                    pass
            if part is None:
                part = compact(TTFont(path, recalcTimestamp=False), points)
            if len(part) >= path.stat().st_size:
                continue
            # Neighbouring Noto faces can share a glyph (e.g. U+2212).
            # The delivery manifest owns each byte sequence exactly once.
            digest = hashlib.sha256(part).hexdigest()
            if digest not in files:
                files[digest] = name
                data["assets"].append({"kind": "font", "file": name, "sha256": digest, "bytes": len(part)})
                (root / name).write_bytes(part)
            rules.append(face_for(rule, files[digest], points))
            covered -= points
        if covered:
            rules.append(face_for(rule, file, covered))
        return "\n".join(rules)

    for path in (site / "src/styles/reader-fonts.css", site / "blog/reader.css"):
        changes[path] = re.sub(r"@font-face\s*\{[^}]+\}", partition, path.read_text())
    for path, value in changes.items():
        path.write_text(value)
    manifest.write_text(json.dumps(data))


if __name__ == "__main__":
    main()
