/** A capture-private archive has no other writers. This fixed 8 KiB Bloom
 * filter skips keys never submitted by its owner; false positives only add IO.
 * Add before enqueueing a write. Membership never certifies stored bytes. */
export class MinimapColdWrites {
  private bits = new Uint32Array(2048);
  mayHave(identity: string): boolean {
    for (let at = 0; at < 16; at += 4) {
      const bit = Number.parseInt(identity.slice(at, at + 4), 16);
      if (!(this.bits[bit >>> 5] & (1 << (bit & 31)))) return false;
    }
    return true;
  }
  add(identity: string): void {
    for (let at = 0; at < 16; at += 4) {
      const bit = Number.parseInt(identity.slice(at, at + 4), 16);
      this.bits[bit >>> 5] |= 1 << (bit & 31);
    }
  }
}
