/** The adapter methods {@link KnownStates} needs. */
export interface KnownStatesAdapter {
  /** e.g. "beszel.0" */
  namespace: string;
  /** Reads every own state matching a pattern. */
  getStatesAsync(pattern: string): Promise<Record<string, ioBroker.State | null | undefined>>;
  /** Writes an own state. */
  setState(id: string, state: ioBroker.SettableState): Promise<unknown>;
}

/** What decides whether a value has to be written — the fields js-controller compares as well. */
interface Held {
  val: ioBroker.StateValue;
  ack: boolean;
  q: number;
}

/**
 * The values of the adapter's own states: read once at the start, then known from its own writes. Every datapoint of
 * this adapter is read-only, so nobody else changes one, and comparing here costs no database read —
 * `setStateChangedAsync` makes one on every call.
 *
 * Writes of one state follow each other, and each compares when it is its turn: of an "on" and an "off" in the same
 * moment the second would else compare with the value before the first and stay away. Forgetting waits its turn too.
 */
export class KnownStates {
  private readonly held = new Map<string, Held>();
  /** The last one in line per state being written — settles with its turn and never rejects. */
  private readonly turns = new Map<string, Promise<void>>();

  /** @param adapter the adapter */
  public constructor(private readonly adapter: KnownStatesAdapter) {}

  /** Reads all own states with one call, so a restart writes nothing blindly. */
  public async load(): Promise<void> {
    const prefix = this.adapter.namespace.length + 1;
    for (const [id, state] of Object.entries(await this.adapter.getStatesAsync("*"))) {
      if (state) {
        this.held.set(id.slice(prefix), { val: state.val, ack: state.ack, q: state.q ?? 0 });
      }
    }
  }

  /**
   * The value a state holds, `undefined` when it has none.
   *
   * @param id State id, namespace-relative.
   */
  public get(id: string): ioBroker.StateValue | undefined {
    return this.held.get(id)?.val;
  }

  /**
   * Writes a value only when it differs from what the state holds.
   *
   * @param id State id, namespace-relative.
   * @param val The value.
   */
  public put(id: string, val: ioBroker.StateValue): Promise<void> {
    return this.inTurn(id, async () => {
      const held = this.held.get(id);
      if (held && held.val === val && held.ack && held.q === 0) {
        return;
      }
      try {
        await this.adapter.setState(id, { val, ack: true });
        this.held.set(id, { val, ack: true, q: 0 });
      } catch (err: unknown) {
        // Whether it reached the database is open — the next one writes.
        this.held.delete(id);
        throw err;
      }
    });
  }

  /**
   * An object is deleted, and js-controller deletes the values with it: a datapoint that comes back is written again.
   *
   * @param prefix Object id, namespace-relative; everything below it is forgotten too.
   */
  public forgetUnder(prefix: string): void {
    for (const id of new Set([...this.held.keys(), ...this.turns.keys()])) {
      if (id !== prefix && !id.startsWith(`${prefix}.`)) {
        continue;
      }
      if (this.turns.has(id)) {
        void this.inTurn(id, () => Promise.resolve(void this.held.delete(id))).catch(() => undefined);
      } else {
        this.held.delete(id);
      }
    }
  }

  /** Settles when no write is under way any more. */
  public async idle(): Promise<void> {
    while (this.turns.size > 0) {
      await Promise.all(this.turns.values());
    }
  }

  /**
   * @param id State id, namespace-relative.
   * @param task What is done once everything asked for this state before is done.
   */
  private async inTurn(id: string, task: () => Promise<void>): Promise<void> {
    const before = this.turns.get(id);
    let done: () => void = () => {};
    const turn = new Promise<void>(resolve => (done = resolve));
    this.turns.set(id, turn);
    try {
      if (before) {
        await before;
      }
      await task();
    } finally {
      if (this.turns.get(id) === turn) {
        this.turns.delete(id);
      }
      done();
    }
  }
}
