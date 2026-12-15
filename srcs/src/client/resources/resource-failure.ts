/** Only persistent absence/integrity failures can indicate a retired page. */
export class ResourceFailure extends Error {
  constructor(
    message: string,
    readonly reason: "missing" | "integrity",
    readonly url: string,
  ) {
    super(message);
    this.name = "ResourceFailure";
  }
}
export function reportResourceFailure(error: unknown): void {
  if (!(error instanceof ResourceFailure)) return;
  if (typeof document === "undefined") {
    if (typeof postMessage === "function")
      postMessage({ event: "resource-unavailable", reason: error.reason, url: error.url });
    return;
  }
  dispatchEvent(
    new CustomEvent("airi:resource-unavailable", { detail: { reason: error.reason, url: error.url } }),
  );
}
