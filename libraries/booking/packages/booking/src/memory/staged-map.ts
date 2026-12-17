/** Command-local writes over a map, avoiding a full store copy for each insert. */
export class StagedMap<K, V> extends Map<K, V> {
  private readonly base: Map<K, V>;

  constructor(base: Map<K, V>) {
    super();
    this.base = base;
  }

  override get(key: K): V | undefined {
    return super.has(key) ? super.get(key) : this.base.get(key);
  }

  override has(key: K): boolean {
    return super.has(key) || this.base.has(key);
  }

  *visibleValues(): Iterable<V> {
    for (const [key, value] of this.base) {
      yield super.has(key) ? super.get(key)! : value;
    }
    for (const [key, value] of this) {
      if (!this.base.has(key)) yield value;
    }
  }

  /** Publishes only successful command writes; the enclosing lock excludes other writers. */
  commit(): Map<K, V> {
    for (const [key, value] of this) this.base.set(key, value);
    return this.base;
  }
}

/** Includes the committed entries when reading through a command savepoint. */
export function visibleValues<K, V>(map: Map<K, V>): Iterable<V> {
  return map instanceof StagedMap ? map.visibleValues() : map.values();
}
