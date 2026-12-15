import { spawn } from "node:child_process";
import path from "node:path";
import { publicationPython } from "./publication-python.mjs";

/** The child owns a complete CAS projection and reader before asking to
 * release the output writer. It waits for our acknowledgement before I/O. */
export async function runPublicationProcess(argv, cwd, environment, { onCaptured, onDelivery } = {}) {
  const uploader = ["publish-transport.py", "upload_to_s3.py"].includes(path.basename(argv[0]));
  const needsClient =
    !argv.includes("--dry-run") ||
    argv.includes("--delete-target") ||
    (argv.includes("--all") && environment?.AIRI_PUBLICATION_STAGE_ONLY !== "1");
  const python = uploader && needsClient ? await publicationPython(cwd) : "python3";
  return new Promise((resolve, reject) => {
    const child = spawn(python, argv, {
      cwd,
      stdio: onDelivery
        ? ["inherit", "inherit", "inherit", onCaptured ? "pipe" : "ignore", "pipe"]
        : onCaptured
          ? ["inherit", "inherit", "inherit", "pipe"]
          : "inherit",
      env: {
        ...process.env,
        ...environment,
        ...(uploader ? { AIRI_PUBLICATION_NODE: process.execPath } : {}),
        ...(python !== "python3" ? { PYTHONDONTWRITEBYTECODE: "1" } : {}),
        ...(onCaptured ? { AIRI_PUBLICATION_HANDOFF_FD: "3" } : {}),
        ...(onDelivery ? { AIRI_PUBLICATION_METRICS_FD: "4" } : {}),
      },
    });
    let primary,
      pending = Promise.resolve(),
      received = false,
      buffer = "";
    const fail = (error) => {
      primary ??= error;
      child.kill("SIGTERM");
    };
    if (onCaptured) {
      const channel = child.stdio[3];
      channel.on("error", fail);
      channel.on("data", (bytes) => {
        buffer += bytes.toString("utf8");
        if (buffer.length > 4096) {
          fail(Error("invalid publication handoff size"));
          return;
        }
        if (!buffer.includes("\n")) return;
        if (received) {
          fail(Error("duplicate publication handoff"));
          return;
        }
        received = true;
        pending = Promise.resolve()
          .then(async () => {
            const message = JSON.parse(buffer);
            if (message.version !== 1 || typeof message.generation !== "string")
              throw Error("invalid publication handoff");
            await onCaptured(message);
            channel.write("1");
          })
          .catch(fail);
      });
    }
    // A separate, one-way channel. A diagnostic failure must never abort a
    // successful upload or be mistaken for the writer's handoff.
    let delivery = "";
    if (onDelivery) {
      child.stdio[4]
        .setEncoding("utf8")
        .on("data", (chunk) => {
          delivery += chunk;
        })
        .on("error", (error) => console.warn("[publish] 读取发布计量失败", error));
    }
    const interrupt = () => child.kill("SIGINT"),
      terminate = () => child.kill("SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    const cleanup = () => {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
    };
    child.once("error", (error) => {
      primary ??= error;
    });
    child.once("close", async (code, signal) => {
      cleanup();
      await pending;
      if (delivery) {
        try {
          onDelivery(JSON.parse(delivery));
        } catch (error) {
          console.warn("[publish] 解析发布计量失败", error);
        }
      }
      if (primary) reject(primary);
      else resolve(code ?? (signal ? 130 : 1));
    });
  });
}
