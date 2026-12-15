import { canonical, immutable } from "./value.ts";
import { assertInputRecord, captureInput } from "./input.ts";
import type { InputValue, World } from "./input.ts";

export type Capability =
  | { readonly status: "available"; readonly input?: string }
  | { readonly status: "unavailable" | "unsupported" | "failed"; readonly reason: string };
export interface CompileRequest {
  readonly document: string;
  readonly generation: string;
  readonly source: string;
  readonly capabilities: Readonly<Record<string, Capability>>;
  /** Invocation-owned serializable resources. Other World keys remain host reads. */
  readonly inputs?: Readonly<Record<string, InputValue>>;
}
export interface EnvironmentEvent {
  readonly generation: string;
  readonly key: string;
  readonly status: "present" | "missing" | "failed";
  readonly digest: string | null;
}

/** Capability declarations describe this invocation, never inferred results.
 * The host supplies reads from its existing immutable snapshot and owns clocks,
 * filesystem access and generation checks. QueryRun owns read deduplication. */
export class FrozenEnvironment implements World {
  readonly request: CompileRequest;
  private readonly reader: World;
  private readonly signal?: AbortSignal;
  private readonly check: () => void;
  private readonly observe: (event: EnvironmentEvent) => void;
  constructor(
    request: CompileRequest,
    reader: World,
    options: {
      signal?: AbortSignal;
      assertCurrent?: () => void;
      observe?: (event: EnvironmentEvent) => void;
    } = {},
  ) {
    if (
      !request ||
      typeof request.document !== "string" ||
      !request.document ||
      typeof request.generation !== "string" ||
      !request.generation ||
      typeof request.source !== "string" ||
      !request.capabilities ||
      typeof request.capabilities !== "object" ||
      Array.isArray(request.capabilities)
    )
      throw Error("invalid compile request");
    for (const [name, capability] of Object.entries(request.capabilities)) {
      if (
        !name ||
        !capability ||
        !["available", "unavailable", "unsupported", "failed"].includes(capability.status) ||
        (capability.status !== "available" && (typeof capability.reason !== "string" || !capability.reason))
      )
        throw Error("invalid compile capability: " + name);
    }
    const inputs = request.inputs ?? {};
    if (typeof inputs !== "object" || inputs === null || Array.isArray(inputs))
      throw Error("invalid compile inputs");
    assertInputRecord(inputs);
    const capturedInputs: Record<string, InputValue> = Object.create(null);
    for (const [key, input] of Object.entries(inputs)) {
      if (!key) throw Error("invalid compile input key");
      capturedInputs[key] = captureInput(input, key);
    }
    for (const [name, capability] of Object.entries(request.capabilities))
      if (
        capability.status === "available" &&
        capability.input !== undefined &&
        (typeof capability.input !== "string" || !capturedInputs[capability.input]?.present)
      )
        throw Error("available capability has no frozen input: " + name);
    // Own the resource table once; repeated reads reuse captured immutable
    // values. Host resources outside this table retain their World contract.
    this.request = immutable({
      document: request.document,
      generation: request.generation,
      source: request.source,
      capabilities: JSON.parse(canonical(request.capabilities)),
      inputs: capturedInputs,
    }) as CompileRequest;
    this.reader = reader;
    this.signal = options.signal;
    this.check = options.assertCurrent ?? (() => {});
    this.observe = options.observe ?? (() => {});
  }
  assertCurrent(): void {
    this.signal?.throwIfAborted();
    this.check();
  }
  requireCapability(name: string): void {
    this.assertCurrent();
    const capability = this.request.capabilities[name] ?? {
      status: "unavailable",
      reason: "not supplied by this compilation environment",
    };
    if (capability.status !== "available")
      throw Object.assign(Error(name + ": " + capability.reason), {
        code: "COMPILER_CAPABILITY_" + capability.status.toUpperCase(),
        details: { capability: name, status: capability.status, document: this.request.document },
      });
  }
  async read(key: string): Promise<InputValue> {
    this.assertCurrent();
    if (typeof key !== "string" || !key) throw Error("invalid frozen input key");
    try {
      const owned = Object.hasOwn(this.request.inputs!, key);
      const input = owned ? this.request.inputs![key] : await this.reader.read(key);
      this.assertCurrent();
      // Own provider values. Do not freeze a mutable object still owned by a host.
      const captured = owned ? input : captureInput(input, key);
      this.observe({
        generation: this.request.generation,
        key,
        status: captured.present ? "present" : "missing",
        digest: captured.digest,
      });
      return captured;
    } catch (error) {
      this.observe({ generation: this.request.generation, key, status: "failed", digest: null });
      throw error;
    }
  }
}
