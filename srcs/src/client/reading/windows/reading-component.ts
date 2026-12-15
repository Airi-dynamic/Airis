/** A candidate belongs to its reader transaction until commit. Release must
 * discard cancelled candidates without disposing instances already installed. */
export type PreparedReadingComponents = {
  validate(): void;
  commit(root: HTMLElement): void;
  release(): void;
};

/** A mounted complete component remains owned by its live controller. A
 * reader candidate borrows only its current layout certificate and flow box. */
export type RetainedReadingComponent = {
  matches(candidate: HTMLElement): boolean;
  validate(): void;
};

/** A private candidate can be rebuilt for the same destination when its real
 * layout inputs change. User cancellation and retired generations stay aborts. */
export class ReadingComponentLayoutChanged extends DOMException {
  readonly readingComponentLayoutChanged = true;
  constructor(message: string) {
    super(message, "AbortError");
  }
}

/** Optional component runtimes have their own module instances. The explicit
 * marker, rather than constructor identity, carries this preparation result. */
export const isReadingComponentLayoutChanged = (error: unknown): boolean =>
  error instanceof DOMException &&
  error.name === "AbortError" &&
  "readingComponentLayoutChanged" in error &&
  error.readingComponentLayoutChanged === true;
