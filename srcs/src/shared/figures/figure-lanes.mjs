/** Preserve first-fit lane order while finding the earliest available lane
 * through endpoint minima. Dense overlap no longer scans every occupied lane
 * for every interval. The caller keeps its authored sorting and footprints. */
export class FigureLanes {
  #capacity = 1;
  #count = 0;
  #ends = [Infinity, Infinity];

  get count() {
    return this.#count;
  }

  find(start, strict = false) {
    const available = (end) => (strict ? end < start : end <= start);
    if (!available(this.#ends[1])) return this.#count;
    let at = 1;
    while (at < this.#capacity) at = available(this.#ends[at * 2]) ? at * 2 : at * 2 + 1;
    return at - this.#capacity;
  }

  place(start, end, strict = false) {
    const lane = this.find(start, strict);
    if (lane === this.#count) {
      this.#count++;
      if (lane === this.#capacity) {
        const capacity = this.#capacity * 2,
          ends = Array(capacity * 2).fill(Infinity);
        for (let index = 0; index < this.#capacity; index++)
          ends[capacity + index] = this.#ends[this.#capacity + index];
        for (let at = capacity - 1; at > 0; at--) ends[at] = Math.min(ends[at * 2], ends[at * 2 + 1]);
        this.#capacity = capacity;
        this.#ends = ends;
      }
    }
    let at = this.#capacity + lane;
    this.#ends[at] = end;
    while (at > 1) {
      at = Math.floor(at / 2);
      this.#ends[at] = Math.min(this.#ends[at * 2], this.#ends[at * 2 + 1]);
    }
    return lane;
  }
}
