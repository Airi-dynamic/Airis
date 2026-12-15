#!/usr/bin/env node
import { ensureProgress } from "../platform/task-progress.mjs";
await ensureProgress(import.meta.url, "来源维护");
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { atomicWrite } from "./storage/store.mjs";
import { runCompilerCli } from "./execution/diagnostics.mjs";
import { maintainSources, sourceDocuments } from "./authoring/maintenance/source-maintenance.mjs";
import {
  nextSourceTasks,
  sourceTaskDetail,
  resolveSourceTask,
} from "./authoring/maintenance/source-maintenance-tasks.mjs";
import { createSourceSession } from "./source/metadata/source-metadata-files.mjs";
import { repairSourceComments } from "./authoring/comments/source-comment-maintenance.mjs";
import {
  createSourceTransitionPlan,
  validateSourceTransitions,
} from "./authoring/maintenance/source-epoch-transition.mjs";
import { bindingProjects } from "./symbols/symbols-contract.mjs";
import { prepareSourceRepositories } from "./source/inputs/project-source-preparation.mjs";

async function prepareRegisteredSourceInputs(root, scope, { publishedOnly, transitions }) {
  if (!process.env.AIRI_DOCS_ASSEMBLED_SITE) return;
  const inventory = await sourceDocuments(root, scope, { publishedOnly });
  const session = await createSourceSession(root);
  try {
    const projects = new Set(
      validateSourceTransitions(session, transitions).flatMap(({ from, to }) => [from, to]),
    );
    for (const file of inventory.files) {
      const collection = path.relative(path.join(root, "docs"), path.dirname(file));
      const binding = session.lock.collections[collection]?.documents[path.basename(file)];
      if (binding) for (const id of bindingProjects(binding)) projects.add(id);
    }
    await prepareSourceRepositories(
      root,
      [...projects]
        .filter((id) => session.lock.projects[id] && session.lock.projects[id].kind !== "local")
        .sort(),
      { capture: true },
    );
  } finally {
    session.close();
  }
}

await runCompilerCli(async () => {
  const [operation, ...args] = process.argv.slice(2);
  const fromCaller = (file) => path.resolve(process.env.AIRI_DOCS_CALLER_ROOT || process.cwd(), String(file));
  if (
    ![
      "import",
      "scan",
      "reconcile",
      "verify",
      "maintain",
      "next",
      "resolve",
      "status",
      "plan-transition",
      "repair-comments",
    ].includes(operation)
  )
    throw Error(
      "usage: source-metadata-cli.mjs import|scan|reconcile|verify|maintain|next|resolve|status|plan-transition|repair-comments [docs/path] [--write] [--output=REPORT]",
    );
  const flags = new Map(),
    positional = [];
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const at = arg.indexOf("="),
      key = arg.slice(2, at < 0 ? undefined : at),
      value = at < 0 ? true : arg.slice(at + 1);
    if (
      ![
        "write",
        "force",
        "unit",
        "output",
        "owner",
        "individual",
        "limit",
        "budget",
        "cursor",
        "task",
        "offset",
        "request",
        "full",
        "include-unpublished",
        "transition",
        "from-project",
        "to-project",
        "prior-project",
      ].includes(key) ||
      flags.has(key)
    )
      throw Error(`invalid/duplicate option: ${arg}`);
    flags.set(key, value);
  }
  if (positional.length > 1) throw Error("one document/directory scope is accepted");
  if (flags.has("write") && !["import", "maintain", "repair-comments"].includes(operation))
    throw Error("--write is limited to import/maintain/repair-comments");
  if (flags.has("individual") && (operation !== "next" || flags.get("individual") !== true))
    throw Error("--individual is a switch for next");
  if (flags.has("transition") && !["maintain", "reconcile", "next"].includes(operation))
    throw Error("--transition is limited to maintain/reconcile/next; verify always checks the current epoch");
  const transitions = flags.has("transition")
    ? JSON.parse(await readFile(fromCaller(flags.get("transition")), "utf8"))
    : undefined;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  if (operation === "plan-transition") {
    if (!flags.get("from-project") || !flags.get("to-project") || flags.has("transition"))
      throw Error("plan-transition requires --from-project and --to-project, without --transition");
    const session = await createSourceSession(root);
    try {
      const manifest = createSourceTransitionPlan(
        session,
        flags.get("from-project"),
        flags.get("to-project"),
        {
          priorProject: flags.has("prior-project")
            ? JSON.parse(await readFile(fromCaller(flags.get("prior-project")), "utf8"))
            : undefined,
        },
      );
      if (flags.has("output"))
        await atomicWrite(fromCaller(flags.get("output")), JSON.stringify(manifest, null, 2));
      console.log(JSON.stringify(manifest, null, 2));
    } finally {
      session.close();
    }
    return;
  }
  if (flags.has("from-project") || flags.has("to-project") || flags.has("prior-project"))
    throw Error("project epoch options are limited to plan-transition");
  if (operation === "resolve") {
    if (!flags.get("request")) throw Error("resolve requires --request=JSON_FILE");
    const request = JSON.parse(await readFile(fromCaller(flags.get("request")), "utf8"));
    console.log(
      JSON.stringify(await resolveSourceTask(root, request, prepareRegisteredSourceInputs), null, 2),
    );
    return;
  }
  const scope = positional[0] ?? "docs";
  const publishedOnly = !flags.has("include-unpublished");
  if (operation === "repair-comments") {
    for (const key of flags.keys())
      if (!["write", "output", "full", "include-unpublished"].includes(key))
        throw Error("repair-comments does not accept --" + key);
    await prepareRegisteredSourceInputs(root, scope, { publishedOnly });
    const report = await repairSourceComments({
      root,
      scope,
      write: flags.has("write"),
      publishedOnly,
    });
    if (flags.has("output"))
      await atomicWrite(fromCaller(flags.get("output")), JSON.stringify(report, null, 2));
    const { results, ...summary } = report;
    console.log(
      JSON.stringify(
        flags.has("full") ? report : { ...summary, report: flags.get("output") ?? null },
        null,
        2,
      ),
    );
    if (report.blocked) process.exitCode = 1;
    return;
  }
  if (flags.has("write") || process.env.AIRI_DOCS_ASSEMBLED_SITE) {
    const { prepareSourceSafety } = await import("./source/verification/source-safety-preparation.mjs");
    await prepareSourceSafety(root, { capture: true });
  }
  await prepareRegisteredSourceInputs(root, scope, { publishedOnly, transitions });
  const report = await maintainSources({
    root,
    scope,
    write: flags.has("write"),
    force: flags.has("force"),
    select: flags.get("unit"),
    publishedOnly,
    transitions,
  });
  if (flags.has("output"))
    await atomicWrite(fromCaller(flags.get("output")), JSON.stringify(report, null, 2));
  if (operation === "next") {
    const options = Object.fromEntries(
      ["limit", "budget", "cursor", "offset"]
        .filter((k) => flags.has(k))
        .map((k) => [k, Number(flags.get(k))]),
    );
    options.owner = flags.get("owner");
    options.individual = flags.has("individual");
    console.log(
      JSON.stringify(
        flags.has("task")
          ? sourceTaskDetail(report, flags.get("task"), options)
          : await nextSourceTasks(root, report, options),
        null,
        2,
      ),
    );
    return;
  }
  const { results, tasks, ...summary } = report;
  const groups = new Map();
  for (const task of tasks) {
    const key = task.reason + ": " + (task.error?.split("\n")[0] ?? "");
    const group = groups.get(key) ?? { reason: key, count: 0, locations: [] };
    group.count++;
    if (group.locations.length < 3)
      group.locations.push({ id: task.id, document: task.document, unit: task.unit, ref: task.ref });
    groups.set(key, group);
  }
  console.log(
    JSON.stringify(
      flags.has("full")
        ? report
        : {
            operation,
            ...summary,
            taskCount: tasks.length,
            groupCount: groups.size,
            groups: [...groups.values()].slice(0, 10),
            report: flags.get("output") ?? null,
          },
      null,
      2,
    ),
  );
  if (operation === "verify" && !report.publicationReady) process.exitCode = 1;
});
