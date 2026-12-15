/** Observation is a UI fact, never a domain proof or completion receipt. */
export interface MeterOptions {
  unit: string;
  total?: number | null;
  closed?: boolean;
  primary?: boolean;
}
export interface Meter {
  add(amount?: number): void;
  set(completed: number, options?: { total?: number | null; closed?: boolean }): void;
  seal(total?: number): void;
}
export interface TaskOptions {
  label?: string;
  action?: string;
  actionId?: string;
  object?: string;
  capability?: "unknown" | "measured" | "aggregate" | "opaque" | "waiting";
  reason?: string;
  parent?: string;
  kind?: string;
  total?: number | null;
  unit?: string;
  waitingReason?: string;
}
export interface Task {
  id: string;
  readonly ended: boolean;
  update(values: Record<string, unknown>): void;
  current(object: string, action?: string): void;
  opaque(reason: string, object?: string): void;
  meter(key: string, options: MeterOptions): Meter;
  phase<T>(
    label: string | TaskOptions,
    operation: (task: Task) => T | Promise<T>,
    options?: TaskOptions,
  ): Promise<T>;
  waiting<T>(reason: string, object: string, operation: (task: Task) => T | Promise<T>): Promise<T>;
  end(status?: string, values?: Record<string, unknown>): void;
}
export function task(label: string | TaskOptions, options?: TaskOptions): Task;
export function withTask<T>(
  label: string | TaskOptions,
  operation: (task: Task) => T | Promise<T>,
  options?: TaskOptions,
): Promise<T>;
export function setObservationPhase(phase: Task | undefined): void;
export function progressEnabled(): boolean;
export function currentObservation(): Task | undefined;
export function progressContext(): {
  sink?: (event: Record<string, unknown>) => void;
  parent?: string;
  reporter?: Task;
  synchronous?: boolean;
};
export function emitProgress(event: Record<string, unknown>): void;
export function withProgressSink<T>(
  sink: (event: Record<string, unknown>) => void,
  parent: string | undefined,
  operation: () => T,
): T;
export function withObservationContext<T>(
  sink: (event: Record<string, unknown>) => void,
  parent: string | undefined,
  operation: () => T,
  synchronous?: boolean,
): Promise<Awaited<T>>;
export function taskLog(message: string, options?: { newline?: boolean }): void;
export function taskDiagnostic(message: string, details?: Record<string, unknown>): void;
export function ensureProgress(entry: string, stage: string): Promise<void>;
export function requestTracker(label: string): {
  observe<T>(promise: Promise<T>, method: string): Promise<T>;
  close(): void;
};
