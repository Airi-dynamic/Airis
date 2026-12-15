import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { parseBuildOptions, requireBuildScope } from "../../compiler/execution/build-options.mjs";
import {
  buildAndPublish,
  publicationScope,
  validatePublicationBuildScope,
} from "../../compiler/publication-command.mjs";
import { buildFrozenMinimap } from "../../scripts/build-frozen-minimap.mjs";

test("Public build and publication scopes require a selector or explicit all", async () => {
  assert.throws(() => requireBuildScope(parseBuildOptions([])), /--all/);
  for (const args of [["--all"], ["--collection", "guide/main"], ["--document", "guide/main/a.md"]])
    assert.doesNotThrow(() => requireBuildScope(parseBuildOptions(args)));
  assert.throws(() => parseBuildOptions(["--all", "--collection", "guide/main"]), /cannot be combined/);
  assert.throws(() => parseBuildOptions(["--all", "--document", "guide/main/a.md"]), /cannot be combined/);
  for (const args of [[], ["--pre"], ["--dry-run"], ["--all", "-c", "guide/main"]])
    assert.throws(() => publicationScope(args), /--all/);
  assert.deepEqual(publicationScope(["-c", "guide/main", "--dry-run"]), {
    all: false,
    collections: ["guide/main"],
  });
  assert.doesNotThrow(() => validatePublicationBuildScope(parseBuildOptions(["--all"]), ["--all"]));
  assert.throws(
    () => validatePublicationBuildScope(parseBuildOptions(["--collection", "guide/main"]), ["--all"]),
    /相同的集合/,
  );
  let started = false;
  await assert.rejects(
    buildAndPublish({
      build: async () => {
        started = true;
      },
    }),
    /--all/,
  );
  assert.equal(started, false);
  await assert.rejects(buildFrozenMinimap({ root: "/nonexistent", args: [] }), /须指定/);
});

test("Python upload requires an explicit scope", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import contextlib, io, sys
sys.path.insert(0, 'srcs/ops')
import upload_to_s3 as upload
parser = upload.argument_parser()
for argv in ([], ['--pre'], ['--dry-run'], ['--all', '-c', 'guide/main']):
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            parser.parse_args(argv)
        except SystemExit as error:
            assert error.code == 2
        else:
            raise AssertionError(argv)
assert parser.parse_args(['--all']).all
assert parser.parse_args(['-c', 'guide/main', '-c', 'reference/tools']).collections == ['guide/main', 'reference/tools']
assert parser.parse_args(['--delete-target', 'pre']).delete_target == 'pre'
`,
    ],
    { cwd: root, encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.status, 0, result.stderr);
});

test("Only an explicit all publication inventories the namespace", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const result = spawnSync(
    "python3",
    [
      "-c",
      `
import contextlib, io, sys
sys.path.insert(0, 'srcs/ops')
import upload_to_s3 as upload
import publication_manifest as manifest
upload._load_credentials = lambda: ('test-ak', 'test-sk')
upload._create_client = lambda *args: object()
upload._compression_policy = lambda *args, **kwargs: False
upload._publication_scope = lambda requested, **kwargs: requested or ['guide/main', 'reference/tools']
manifest.committed_inputs = lambda upload: {}
manifest.committed_plan = lambda upload, collections, **kwargs: {'objects': [{'key': 'guide/main/index.html'}]}
manifest.transfer = lambda *args, **kwargs: (0, 0, 0)
manifest.release_replaced_publication = lambda upload, plan, **kwargs: set()
calls = []
def cleanup(client, keep, **kwargs):
    calls.append(kwargs)
    return {}
upload._clean_remote = cleanup
for args, sweeps in ((['--collection', 'guide/main'], False), (['--all'], True)):
    calls.clear()
    sys.argv = ['upload_to_s3.py', *args, '--dry-run']
    with contextlib.redirect_stdout(io.StringIO()):
        upload._main()
    assert bool(calls) is sweeps, calls
    if sweeps:
        assert calls[0]['dry_run'] is True
        assert calls[0]['collections'] == ['guide/main', 'reference/tools']

`,
    ],
    { cwd: root, encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.status, 0, result.stderr);
});
