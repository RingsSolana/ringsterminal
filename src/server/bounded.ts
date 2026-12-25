// size-capped maps for keys that callers pick (mints, addresses...): never pruned, a plain Map grows with every new
// value until the process runs out of memory

// at most `cap` entries. writing a key moves it to the newest end, a new key past the cap drops the oldest written.
// reads don't reorder
export class BoundedMap<K, V> extends Map<K, V> {
  readonly cap: number;

  constructor(cap: number) {
    super();
    this.cap = Math.max(1, Math.floor(cap));
  }

  override set(key: K, value: V): this {
    if (super.has(key)) super.delete(key);
    super.set(key, value);
    while (super.size > this.cap) {
      const oldest = super.keys().next();
      if (oldest.done) break;
      super.delete(oldest.value);
    }
    return this;
  }
}
