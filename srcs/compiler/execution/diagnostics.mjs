/** Error data survives worker/host boundaries; presentation belongs to the caller. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const stages = {
  bootstrap: "加载编译器",
  arguments: "解析参数",
  resources: "分配构建资源",
  lock: "取得构建锁",
  capture: "读取输入与历史绑定",
  setup: "准备编译依赖",
  render: "编译文档",
  highlight: "代码高亮",
  index: "生成搜索索引",
  root: "生成站点入口",
  commit: "验证并提交产物",
  publication: "发布已在本地提交的产物",
  verify: "验证产物",
  cleanup: "清理构建资源",
  dev: "开发服务器",
  report: "保存构建报告",
};
const fields = [
  "code",
  "errno",
  "syscall",
  "path",
  "file",
  "line",
  "column",
  "reason",
  "diagnostic",
  "details",
  "exitCode",
  // Semantic failures are structured evidence, not presentation-only strings.
  // Context wrapping and worker transport must preserve the scheduling frontier
  // and native RPC/compilation errors for accurate resume and release decisions.
  "semanticBudget",
  "readerFailure",
  "lspFailure",
  "indexWaitFailure",
  "variantDifference",
  "compilationFailure",
  "compilationDifference",
];
function textOf(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    try {
      return String(value);
    } catch {
      return "无法显示抛出的值";
    }
  }
}

export function serializeError(value, seen = new Set()) {
  if (!(value instanceof Error) && !(value && typeof value === "object" && typeof value.message === "string"))
    return { name: "Error", message: textOf(value) };
  if (seen.has(value)) return { name: "Error", message: "错误原因包含循环引用" };
  seen.add(value);
  const result = { name: value.name ?? "Error", message: value.message || textOf(value), stack: value.stack };
  for (const key of fields) if (value[key] !== undefined) result[key] = value[key];
  if (value.cause !== undefined) result.cause = serializeError(value.cause, seen);
  if (Array.isArray(value.errors)) result.errors = value.errors.map((error) => serializeError(error, seen));
  seen.delete(value);
  return result;
}

export function deserializeError(value) {
  // Old workers sent a stack as a string. Keep it as a stack, not another Error's message.
  if (typeof value === "string") {
    const error = new Error(value.split("\n")[0].replace(/^(?:\w*Error):\s*/, ""));
    if (/\n\s+at /u.test(value)) error.stack = value;
    return error;
  }
  const data = value && typeof value === "object" ? value : serializeError(value);
  const options = data.cause === undefined ? undefined : { cause: deserializeError(data.cause) };
  const error = Array.isArray(data.errors)
    ? new AggregateError(data.errors.map(deserializeError), data.message, options)
    : new Error(data.message ?? textOf(value), options);
  error.name = data.name ?? "Error";
  if (data.stack) error.stack = data.stack;
  for (const key of fields) if (data[key] !== undefined) error[key] = data[key];
  return error;
}

export function withDiagnosticContext(error, context) {
  if (error?.name === "AbortError") return error;
  const result = deserializeError(serializeError(error));
  result.diagnostic = { ...context, ...result.diagnostic };
  return result;
}

export async function inDiagnosticContext(context, operation) {
  try {
    return await operation();
  } catch (error) {
    throw withDiagnosticContext(error, context);
  }
}

/** All cleanup runs; cleanup failures never replace the failure that caused it. */
export async function finishWithCleanup(primary, operations, { onFailure } = {}) {
  const failures = [];
  for (const operation of operations) {
    try {
      await operation();
    } catch (error) {
      failures.push(withDiagnosticContext(error, { stage: "cleanup" }));
    }
  }
  if (failures.length && !primary && onFailure) {
    await onFailure(new AggregateError(failures, "提交后构建资源清理失败"));
    return;
  }
  if (failures.length)
    throw new AggregateError(
      primary ? [primary, ...failures] : failures,
      primary ? (primary.message ?? textOf(primary)) : "构建资源清理失败",
    );
}

function advice(error, context) {
  const message = error.message ?? "";
  if (context.hint)
    return [
      context.code ?? error.code ?? (context.stage === "arguments" ? "INVALID_ARGUMENT" : "BUILD_FAILED"),
      context.hint,
    ];
  if (error.code === "CACHE_MAINTENANCE_BUSY" || /\bCACHE_MAINTENANCE_BUSY\b/u.test(message))
    return [
      "CACHE_MAINTENANCE_BUSY",
      "共享缓存维护与读取交接发生冲突；保留现有缓存和 lease，检查完整日志中的维护与读取调用。",
    ];
  if (
    /missing exact historical binding|missing historical document bindings|stale historical binding|per-document revision|default symbol project contradicts|source excerpts have no historical revision|unambiguous source revision/u.test(
      message,
    )
  )
    return [
      "HISTORICAL_BINDING",
      "核对该集合 collection.yaml 的 revisions 与 symbols.lock.json 文档绑定；手工核对，保留已经验证的项目索引配置。",
    ];
  if (/prebuilt|navigation.*(?:stale|incompatible)|missing exact project index/u.test(message))
    return [
      "SYMBOL_INDEX",
      '按 symbols.lock.json 的精确项目 ID 运行 make symbols ACTION=index PROJECTS="项目ID"；不要回退到 HEAD。',
    ];
  if (/excerpt|source range|source code lines/u.test(message))
    return ["SOURCE_EXCERPT", "核对 Context 的 source、lines 与冻结版本源码；逐条核对具体摘录。"];
  if (
    context.stage === "arguments" ||
    /unknown.*option|missing value|verify must|invalid.*option|unknown.*profile/u.test(message)
  )
    return ["INVALID_ARGUMENT", "检查命令参数和取值；运行 make help 查看支持的构建入口。"];
  if (
    error.code === "ERR_WORKER_OUT_OF_MEMORY" ||
    /\bERR_WORKER_OUT_OF_MEMORY\b|heap out of memory|Worker terminated due to reaching memory limit/iu.test(
      message,
    )
  )
    return ["WORKER_MEMORY", "使用 make build PROFILE=memory 降低并发，并检查可用内存与进程资源限制。"];
  if (/worker.*(?:exited|closed)|host exited/u.test(message))
    return ["WORKER_EXIT", "检查完整日志中的退出码或信号；若进程被系统终止，检查内存、资源限制及系统日志。"];
  if (error.code === "ENOENT")
    return [
      "INPUT_MISSING",
      "检查显示的路径是否存在，以及依赖是否安装；缺少 Node 依赖时运行 make build ACTION=install。",
    ];
  if (["EACCES", "EPERM"].includes(error.code))
    return ["FILE_PERMISSION", "检查该路径和父目录的读写权限、文件所有者及构建缓存目录权限。"];
  if (error.code === "ENOSPC")
    return ["DISK_FULL", "检查输出与缓存所在磁盘的剩余空间和 inode 数量，释放空间后重试。"];
  if (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "MODULE_NOT_FOUND")
    return [
      "DEPENDENCY_MISSING",
      "核对错误中缺失的模块路径；第三方依赖缺失时运行 make build ACTION=install。",
    ];
  if (error.name === "SyntaxError")
    return ["INVALID_SYNTAX", "按错误位置检查配置 JSON、源码或模块语法；完整日志保留原始解析错误。"];
  if (/verification failed|missing\/corrupt|digest mismatch|corrupt.*artifact/u.test(message))
    return [
      "OUTPUT_INVALID",
      "产物或缓存未通过校验。用原范围重跑 make build，再以集合范围和原输出目录用 BUILD_ARGS=--verify-only 核对。",
    ];
  if (/build.*lock|already.*build|another.*build/u.test(message))
    return ["BUILD_LOCK", "检查是否已有构建进程正在运行；不要删除仍被存活进程持有的构建锁。"];
  return [error.code ?? "BUILD_FAILED", "检查下方原因和完整日志；修正对应输入、配置或依赖后重试。"];
}

export function diagnosticRecords(error, context = {}) {
  const normalized = deserializeError(serializeError(error));
  const records = [];
  const visit = (item, inherited) => {
    const own = { ...inherited, ...item.diagnostic };
    if (Array.isArray(item.errors) && item.errors.length) {
      for (const child of item.errors) visit(child, own);
      return;
    }
    const location =
      /(?:^|\n)((?:\/|[A-Za-z]:[\\/])[^\n]+?\.(?:md|json|[cm]?js|ts|py))(?::(\d+)(?::(\d+))?)?(?=:|$)/u.exec(
        item.message,
      );
    own.file ??= item.file ?? item.path ?? location?.[1];
    own.line ??= item.line ?? (location?.[2] && Number(location[2]));
    own.column ??= item.column ?? (location?.[3] && Number(location[3]));
    const [code, hint] = advice(item, own);
    records.push({
      severity: "error",
      code,
      stage: own.stage ?? "unknown",
      collection: own.collection,
      ...(own.project !== undefined ? { project: own.project } : {}),
      ...(own.request !== undefined ? { request: own.request } : {}),
      ...(own.acceptedRoot !== undefined ? { acceptedRoot: own.acceptedRoot } : {}),
      backend: own.backend,
      buildContext: own.buildContext,
      rootCause: own.rootCause,
      file: own.file,
      line: own.line,
      column: own.column,
      message: item.message,
      hint,
      ...(item.cause ? { cause: serializeError(item.cause) } : {}),
    });
  };
  visit(normalized, context);
  return records;
}

function diagnosticLocation({ file, line, column }) {
  if (!file) return "";
  return file + (line ? `:${line}${column ? `:${column}` : ""}` : "");
}

export function formatDiagnostics(error, context = {}, { maxGroups = 10, maxLocations = 3 } = {}) {
  const records = diagnosticRecords(error, context);
  const groups = new Map();
  for (const record of records) {
    const key = JSON.stringify([
      record.backend,
      record.buildContext,
      record.code,
      record.rootCause ?? record.cause?.message ?? record.message,
      record.stage,
      record.collection,
      record.project,
      record.acceptedRoot,
    ]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  const visible = [...groups.values()].slice(0, maxGroups);
  const output = visible
    .map((group) => {
      const record = group[0];
      const where = diagnosticLocation(record);
      const lines = [`[compiler:error] ${record.code}`, `阶段：${stages[record.stage] ?? record.stage}`];
      if (record.collection) lines.push(`集合：${record.collection}`);
      if (record.project) lines.push(`索引项目：${record.project}`);
      if (record.acceptedRoot) lines.push(`锁定索引：${record.acceptedRoot}`);
      if (record.backend) lines.push(`后端：${record.backend}`);
      if (record.buildContext) lines.push(`构建上下文：${record.buildContext}`);
      if (where) lines.push(`位置：${where}`);
      const locations = [...new Set(group.slice(1).map(diagnosticLocation))].filter(
        (location) => location && location !== where,
      );
      for (const location of locations.slice(0, Math.max(0, maxLocations - 1)))
        lines.push(`位置：${location}`);
      if (group.length > 1) lines.push(`本组共 ${group.length} 条错误（完整位置见报告）`);
      lines.push(`原因：${record.message}`);
      if (record.cause) lines.push(`底层原因：${record.cause.message}`);
      lines.push(`处理：${record.hint}`);
      return lines.join("\n");
    })
    .join("\n\n");
  return `${output}\n错误总数：${records.length}；根因组：${groups.size}；显示：${visible.length} 组（每组最多 ${maxLocations} 个位置）。`;
}

export async function reportCompilerFailure(
  error,
  { stage = "bootstrap", write = (text) => process.stderr.write(text), logDir } = {},
) {
  const context = { stage };
  try {
    const { taskDiagnostic } = await import("../../platform/task-progress.mjs");
    for (const record of diagnosticRecords(error, context))
      taskDiagnostic(record.message, {
        code: record.code,
        backend: record.backend,
        context: record.buildContext ?? record.stage,
        location: diagnosticLocation(record),
      });
  } catch {
    /* Bootstrap diagnostics must work without optional presentation. */
  }
  write(formatDiagnostics(error, context) + "\n");
  const directory =
    logDir ??
    process.env.AIRI_COMPILER_DIAGNOSTIC_DIR ??
    fileURLToPath(new URL("../../.cache/diagnostics/compiler/", import.meta.url));
  try {
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `failure-${Date.now()}-${randomUUID()}.json`);
    await writeFile(
      file,
      JSON.stringify(
        {
          version: 1,
          time: new Date().toISOString(),
          diagnostics: diagnosticRecords(error, context),
          error: serializeError(error),
        },
        null,
        2,
      ) + "\n",
    );
    write(`完整错误报告：${file}\n`);
    return file;
  } catch (loggingError) {
    write(`错误报告保存失败：${textOf(loggingError.message ?? loggingError)}\n`);
    write(JSON.stringify(serializeError(error), null, 2) + "\n");
  }
}

export async function runCompilerCli(operation, options = {}) {
  try {
    return await operation();
  } catch (error) {
    await reportCompilerFailure(error, options);
    process.exitCode =
      error?.name === "AbortError"
        ? 130
        : Number.isInteger(error?.exitCode) && error.exitCode > 0 && error.exitCode < 256
          ? error.exitCode
          : 1;
  }
}
