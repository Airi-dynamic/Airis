/** Cancellation requests release; completion means the owner has actually
 * finished cleanup or committed its prepared result. Consumers wait on that
 * boundary rather than polling frames or mistaking abort for completion. */
export class ReaderTask extends AbortController {
  readonly settled: Promise<void>;
  private finish!: () => void;
  constructor(readonly purpose: "reading" | "geometry" | "map" = "reading") {
    super();
    this.settled = new Promise((resolve) => {
      this.finish = resolve;
    });
  }
  complete(): void {
    this.finish();
  }
}
