import { terminalLogin } from "./login";

export async function acquireReaderLink(signal: AbortSignal) {
  const progress = document.getElementById("boot-progress-line");
  const input = document.querySelector<HTMLInputElement>("#boot-command-input");
  if (!progress || !input || signal.aborted) return;
  const commandLine = document.getElementById("boot-cursor-line");
  const transcript = document.createElement("div");
  const openCommand = input.value;
  // Real reader logs arrive before the progress line. Keep the presentation
  // at the tail of scrollback until it hands the terminal back to the reader.
  progress.after(transcript);
  commandLine?.classList.add("sat-session-busy");
  try {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      terminalLogin(
        (node) => transcript.append(node),
        () => resolve(),
        signal,
        true,
      );
    });
    if (!signal.aborted) {
      const launch = document.createElement("div");
      launch.className = "sat-login-cmd";
      launch.textContent = "$ " + openCommand;
      transcript.append(launch);
    }
  } finally {
    progress.before(transcript);
    commandLine?.classList.remove("sat-session-busy");
  }
}
