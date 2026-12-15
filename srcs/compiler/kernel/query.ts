import { canonical, immutable, certifyImmutable } from "./value.ts";
import { captureCanonicalQueryResult } from "./query-value.ts";
import { captureInput } from "./input.ts";
import type { InputValue, World } from "./input.ts";
export type { InputValue, World } from "./input.ts";
export interface Dependency {
  readonly kind: "input" | "query";
  readonly key: string;
  readonly digest: string;
}
export interface QueryCacheDecision {
  readonly key: string | null;
  readonly implementation: string | null;
  readonly status: "miss" | "reused";
  readonly reason:
    | "uncached"
    | "forced"
    | "record-unavailable"
    | "invalid-record"
    | "object-unavailable"
    | "invalid-encoding"
    | "invalid-representation"
    | "restore-unavailable"
    | "inflight"
    | "validated";
}
export interface QueryTrace {
  readonly query: string;
  readonly version: number;
  readonly key: string;
  readonly resultDigest: string | null;
  readonly cache: QueryCacheDecision | null;
  readonly event: "start" | "computed" | "reused" | "failed";
  readonly dependencies: readonly Dependency[];
  readonly elapsedMs: number | null;
}
export interface MemoRequest<T> {
  readonly signal?: AbortSignal;
  readonly query: string;
  readonly version: number;
  readonly parameters: unknown;
  readonly dependencies: readonly Dependency[];
  readonly observeCache?: (decision: QueryCacheDecision) => void;
  /** Optional cold capture. Only this request's live issuer can open a token;
   * serialized values and other requests cannot manufacture its authority. */
  readonly capturedResult?: {
    compute(): Promise<object>;
    open(
      token: object,
      validate: (value: unknown) => value is T,
    ): {
      readonly bytes: string;
      readonly value: T;
    };
  };
  compute(): Promise<T>;
  validate(value: unknown): value is T;
}
export interface MemoStore {
  get<T>(request: MemoRequest<T>): Promise<{
    readonly value: T;
    readonly digest: string;
    readonly reused: boolean;
    readonly capture?: object;
  }>;
}
export interface Query<P, D, R> {
  readonly name: string;
  readonly version: number;
  dependencies(context: QueryContext, parameters: P): Promise<D>;
  compute(dependencies: D, parameters: P): R | Promise<R>;
  validate(value: unknown): value is R;
}
export interface QueryContext {
  input(key: string): Promise<InputValue>;
  query<P, D, R>(definition: Query<P, D, R>, parameters: P): Promise<R>;
}
interface Result {
  readonly value: unknown;
  readonly digest: string;
}

/** One run belongs to one immutable world. Planning records every observed input;
 * compute receives resolved values, not a filesystem or mutable global context.
 * The existing CAS keys by result digests, so unchanged query results stop
 * invalidation at the next consumer even when an upstream input changed. */
export class QueryRun {
  private readonly pending = new Map<string, Promise<Result>>();
  private readonly inputs = new Map<string, Promise<InputValue>>();
  private readonly definitions = new Map<string, object>();
  private readonly waiting = new Map<string, Set<string>>();
  private readonly world: World;
  private readonly store: MemoStore;
  private readonly signal?: AbortSignal;
  private readonly now?: () => number;
  private readonly trace: (event: QueryTrace) => void;

  constructor(
    world: World,
    store: MemoStore,
    options: { signal?: AbortSignal; trace?: (event: QueryTrace) => void; now?: () => number } = {},
  ) {
    this.world = world;
    this.store = store;
    this.signal = options.signal;
    this.now = options.now;
    this.trace = options.trace ?? (() => {});
  }
  async get<P, D, R>(definition: Query<P, D, R>, parameters: P): Promise<R> {
    return (await this.evaluate(definition, parameters, [])).value as R;
  }
  async getWithIdentity<P, D, R>(
    definition: Query<P, D, R>,
    parameters: P,
  ): Promise<{ readonly value: R; readonly digest: string }> {
    const result = await this.evaluate(definition, parameters, []);
    return Object.freeze({ value: result.value as R, digest: result.digest });
  }
  private evaluate<P, D, R>(
    definition: Query<P, D, R>,
    parameters: P,
    ancestors: readonly string[],
  ): Promise<Result> {
    this.signal?.throwIfAborted();
    // Capture before the first await: the caller still owns its mutable input.
    // Freezing that original object would be an observable side effect, while
    // retaining it would let an edit poison a memo stored under the old key.
    parameters = immutable(JSON.parse(canonical(parameters))) as P;
    if (!definition.name || !Number.isSafeInteger(definition.version) || definition.version < 1)
      throw Error("query requires a name and positive schema version");
    const registered = this.definitions.get(definition.name);
    if (registered && registered !== definition)
      throw Error("conflicting query definition: " + definition.name);
    this.definitions.set(definition.name, definition);
    const key = canonical([definition.name, definition.version, parameters]);
    if (ancestors.includes(key)) throw Error("cyclic compiler query: " + definition.name);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const dependencies: Dependency[] = [];
    let planning = true;
    const checkPlanning = () => {
      if (!planning) throw Error("query dependencies used after planning: " + definition.name);
    };
    const started = this.now?.();
    let cache: QueryCacheDecision | null = null;
    let resultDigest: string | null = null;
    const emit = (event: QueryTrace["event"]) =>
      this.trace({
        query: definition.name,
        version: definition.version,
        key,
        resultDigest,
        cache,
        event,
        dependencies: dependencies.slice(),
        elapsedMs: started === undefined ? null : this.now!() - started,
      });
    const context: QueryContext = {
      input: async (inputKey) => {
        checkPlanning();
        this.signal?.throwIfAborted();
        let promise = this.inputs.get(inputKey);
        if (!promise) {
          promise = Promise.resolve()
            .then(() => this.world.read(inputKey))
            .then((input) => captureInput(input, inputKey))
            .catch((error) => {
              this.inputs.delete(inputKey);
              throw error;
            });
          this.inputs.set(inputKey, promise);
        }
        const input = await promise;
        checkPlanning();
        dependencies.push({ kind: "input", key: inputKey, digest: canonical([input.present, input.digest]) });
        return input;
      },
      query: async (child, childParameters) => {
        checkPlanning();
        const childKey = canonical([child.name, child.version, childParameters]);
        const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
          if (from === target) return true;
          if (seen.has(from)) return false;
          seen.add(from);
          return [...(this.waiting.get(from) ?? [])].some((next) => reaches(next, target, seen));
        };
        if (reaches(childKey, key)) throw Error("cyclic compiler query: " + child.name);
        if (!this.waiting.has(key)) this.waiting.set(key, new Set());
        this.waiting.get(key)!.add(childKey);
        const result = await this.evaluate(child, childParameters, [...ancestors, key]);
        checkPlanning();
        dependencies.push({ kind: "query", key: childKey, digest: result.digest });
        return result.value as never;
      },
    };
    const promise = Promise.resolve()
      .then(async () => {
        emit("start");
        const values = await definition.dependencies(context, parameters);
        planning = false;
        this.signal?.throwIfAborted();
        const ordered = [...new Map(dependencies.map((d) => [canonical(d), d]))]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([, dependency]) => dependency);
        const computeValue = async () => {
          this.signal?.throwIfAborted();
          const value = await definition.compute(values, parameters);
          this.signal?.throwIfAborted();
          if (!definition.validate(value)) throw Error("query output failed validation: " + definition.name);
          return value;
        };
        const captures = new Map<object, { readonly bytes: string; readonly value: R }>();
        let live = true;
        const assertCaptureLive = () => {
          if (!live) throw Error("canonical query capture is closed: " + definition.name);
        };
        try {
          const result = await this.store.get({
            signal: this.signal,
            query: definition.name,
            version: definition.version,
            parameters,
            dependencies: ordered,
            observeCache: (decision) => {
              cache = Object.freeze({ ...decision });
            },
            validate: definition.validate,
            capturedResult: Object.freeze({
              compute: async () => {
                assertCaptureLive();
                const raw = await computeValue();
                assertCaptureLive();
                // Validate the exact immutable value represented by the bytes
                // that the CompilerSession will publish.
                const { bytes, value } = captureCanonicalQueryResult(raw);
                if (!definition.validate(value))
                  throw Error("normalized query output failed validation: " + definition.name);
                const token = Object.freeze({});
                captures.set(token, Object.freeze({ bytes, value }));
                return token;
              },
              open: (token: object, validate: (value: unknown) => value is R) => {
                assertCaptureLive();
                const captured = captures.get(token);
                if (!captured || validate !== definition.validate)
                  throw Error("foreign canonical query capture: " + definition.name);
                return captured;
              },
            }),
            compute: async () => {
              const value = await computeValue();
              canonical(value);
              return value;
            },
          });
          this.signal?.throwIfAborted();
          const captured = result.capture && captures.get(result.capture);
          let value: R;
          if (captured && captured.value === result.value) value = captured.value;
          else {
            if (!definition.validate(result.value))
              throw Error("cached query output failed validation: " + definition.name);
            value = certifyImmutable(result.value);
          }
          resultDigest = result.digest;
          emit(result.reused ? "reused" : "computed");
          return { value, digest: result.digest };
        } finally {
          // Publication has drained. Keep the accepted model, not a second
          // full encoded string for the lifetime of this QueryRun.
          live = false;
          captures.clear();
        }
      })
      .catch((error) => {
        this.pending.delete(key);
        emit("failed");
        throw error;
      })
      .finally(() => {
        planning = false;
        this.waiting.delete(key);
      });
    this.pending.set(key, promise);
    return promise;
  }
}
