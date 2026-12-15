import { bootCopy } from "../../shared/reader/boot-copy";
/** Incremental, user-visible startup telemetry for the read-only document terminal. */
let lastLine = "";
let currentStep = "reader";

const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

export function bootStamp(): string {
  // performance.now() starts at navigation, so it includes HTML parsing before this bundle executes.
  return (performance.now() / 1000).toFixed(3).padStart(7, " ");
}

export function appendBootLine(text: string, detail = false): void {
  const output = byId("boot-output");
  const anchor = byId("boot-progress-line");
  if (!output || !anchor || !text || text === lastLine) return;
  const line = document.createElement("code");
  line.className = `boot-output-line${detail ? " boot-output-detail" : ""}`;
  line.textContent = text;
  output.insertBefore(line, anchor);
  lastLine = text;
  requestAnimationFrame(() => {
    output.closest<HTMLElement>(".terminal-scroll")?.scrollTo({ top: output.scrollHeight });
  });
}

export function updateBootProgress(stage: string, finished = false): void {
  const stageNode = byId("boot-progress-stage");
  const bar = byId("boot-progress-bar");
  if (bar) bar.textContent = finished ? "—" : "…";
  if (stageNode) stageNode.textContent = stage;
}

export function setBootStage(unit: string, status: string, detail?: string): void {
  currentStep = unit;
  appendBootLine(`[${bootStamp()}] ${unit.padEnd(18, " ")} ${status}`);
  if (detail) appendBootLine(detail, true);
  updateBootProgress(status);
  const headerStage = byId("boot-header-stage");
  if (headerStage) headerStage.textContent = "loader";
  const live = byId("boot-live-message");
  if (live) {
    live.dataset.runtime = "client";
    live.dataset.stage = status;
  }
}

export function failedBootStep(): string {
  return currentStep;
}

export function reportBootInventory(content: HTMLElement): void {
  const counts = {
    headings: content.querySelectorAll("h1,h2,h3,h4,h5,h6").length,
    contexts: content.querySelectorAll("[data-context-card],[data-context-phase]").length,
    dsl: content.querySelectorAll("[data-dsl]").length,
    diagrams: content.querySelectorAll("[data-diagram]").length,
    code: content.querySelectorAll("pre").length,
  };
  appendBootLine(
    `[${bootStamp()}] inventory          heading=${counts.headings} context=${counts.contexts} dsl=${counts.dsl} diagram=${counts.diagrams} code=${counts.code}`,
  );
}

function reportBootStep(name: string, completed: boolean, duration: number): void {
  appendBootLine(
    `[${bootStamp()}] ${name.padEnd(18, " ")} ${completed ? "" : bootCopy.stepFailed + " "} ${duration.toFixed(1).padStart(7, " ")} ms`,
  );
  if (new URL(location.href).searchParams.has("reader-timing"))
    console.debug("[reader timing] boot-step", JSON.stringify({ name, completed, duration }));
}

export function measureBootStep<T>(name: string, task: () => T): T {
  currentStep = name;
  const start = `docs-boot:${name}:start`;
  const end = `docs-boot:${name}:end`;
  const startedAt = performance.now();
  let completed = false;
  performance.mark(start);
  try {
    const result = task();
    completed = true;
    return result;
  } finally {
    if (!completed) currentStep = name;
    const duration = performance.now() - startedAt;
    performance.mark(end);
    performance.measure(`docs-boot:${name}`, start, end);
    performance.clearMarks(start);
    performance.clearMarks(end);
    reportBootStep(name, completed, duration);
  }
}

export async function measureBootStepAsync<T>(name: string, task: () => Promise<T>): Promise<T> {
  currentStep = name;
  const start = `docs-boot:${name}:start`;
  const end = `docs-boot:${name}:end`;
  const startedAt = performance.now();
  let completed = false;
  performance.mark(start);
  try {
    const result = await task();
    completed = true;
    return result;
  } finally {
    if (!completed) currentStep = name;
    const duration = performance.now() - startedAt;
    performance.mark(end);
    performance.measure(`docs-boot:${name}`, start, end);
    performance.clearMarks(start);
    performance.clearMarks(end);
    reportBootStep(name, completed, duration);
  }
}

export function stopBootHeartbeat(): void {
  const runtimeWindow = window as Window & { __airiBootHeartbeat?: number };
  if (runtimeWindow.__airiBootHeartbeat) window.clearInterval(runtimeWindow.__airiBootHeartbeat);
  delete runtimeWindow.__airiBootHeartbeat;
}
