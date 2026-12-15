/** LRU of compressed payloads. The limit applies to unheld plus held bytes;
 * only live consumers may temporarily exceed it. Trim again on release. */
export class ByteCache {
  private values = new Map<string, Uint8Array>();
  sizeBytes = 0;
  constructor(
    readonly maxBytes = 32 * 2 ** 20,
    private protectedKey = (_key: string) => false,
  ) {}
  has(key: string): boolean {
    return this.values.has(key);
  }
  get(key: string): Uint8Array | undefined {
    const value = this.values.get(key);
    if (value) {
      this.values.delete(key);
      this.values.set(key, value);
    }
    return value;
  }
  set(key: string, value: Uint8Array): void {
    this.sizeBytes -= this.values.get(key)?.byteLength ?? 0;
    this.values.delete(key);
    this.values.set(key, value);
    this.sizeBytes += value.byteLength;
    this.trim();
  }
  trim(): void {
    for (const [key, value] of this.values) {
      if (this.sizeBytes <= this.maxBytes) break;
      if (this.protectedKey(key)) continue;
      this.values.delete(key);
      this.sizeBytes -= value.byteLength;
    }
  }
  clear(): void {
    this.values.clear();
    this.sizeBytes = 0;
  }
}
