import { KnownStates, type KnownStatesAdapter } from "./known-states";

type Write = [id: string, val: unknown];

/** An adapter whose writes a test can hold back and whose database a test can fill. */
class Database implements KnownStatesAdapter {
  public readonly namespace = "beszel.0";
  public readonly stored: Record<string, ioBroker.State | null> = {};
  public readonly writes: Write[] = [];
  public reads = 0;
  /** Set: every write waits for {@link release}. */
  public held: (() => void)[] | undefined;
  public failNext = false;

  public getStatesAsync(): Promise<Record<string, ioBroker.State | null>> {
    this.reads++;
    return Promise.resolve(structuredClone(this.stored));
  }

  public async setState(id: string, state: ioBroker.SettableState): Promise<void> {
    const waiting = this.held;
    if (waiting) {
      await new Promise<void>(resolve => waiting.push(resolve));
    }
    if (this.failNext) {
      this.failNext = false;
      throw new Error("db closed");
    }
    this.writes.push([id, state.val]);
  }

  public async release(): Promise<void> {
    while (this.held && this.held.length > 0) {
      this.held.shift()?.();
      await new Promise(resolve => setImmediate(resolve));
    }
  }
}

const state = (val: ioBroker.StateValue, more: Partial<ioBroker.State> = {}): ioBroker.State => ({
  val,
  ack: true,
  ts: 1,
  lc: 1,
  from: "system.adapter.beszel.0",
  ...more,
});

describe("KnownStates", () => {
  let db: Database;
  let states: KnownStates;
  beforeEach(() => {
    db = new Database();
    states = new KnownStates(db);
  });

  it("writes only what differs from the one bulk read at the start", async () => {
    Object.assign(db.stored, {
      "beszel.0.a": state(1),
      "beszel.0.unconfirmed": state(1, { ack: false }),
      "beszel.0.doubtful": state(1, { q: 0x40 }),
      "beszel.0.empty": null,
    });
    await states.load();
    for (const id of ["a", "unconfirmed", "doubtful", "empty", "new"]) {
      await states.put(id, 1);
      await states.put(id, 1);
    }
    expect(db.writes.map(([id]) => id)).toEqual(["unconfirmed", "doubtful", "empty", "new"]);
    expect(db.reads).toBe(1);
  });

  it("writes an empty value over one, and leaves an empty one alone", async () => {
    await states.put("a", 5);
    await states.put("a", null);
    await states.put("a", null);
    expect(db.writes).toEqual([
      ["a", 5],
      ["a", null],
    ]);
  });

  it("of two values of one moment the last one stands, even when it is the one stored before", async () => {
    await states.put("online", false);
    db.held = [];
    const both = Promise.all([states.put("online", true), states.put("online", false)]);
    await db.release();
    await both;
    expect(db.writes.at(-1)).toEqual(["online", false]);
    expect(db.writes).toHaveLength(3);
  });

  it("writes again after a write that failed, and the one waiting behind it still goes out", async () => {
    await states.put("a", 1);
    db.failNext = true;
    const failed = states.put("a", 2);
    const next = states.put("a", 1);
    await expect(failed).rejects.toThrow("db closed");
    await next;
    expect(db.writes).toEqual([
      ["a", 1],
      ["a", 1],
    ]);
  });

  it("forgets a deleted object with everything below it, not its neighbour", async () => {
    for (const id of ["gpu", "gpu.0.usage", "gpu2"]) {
      await states.put(id, 1);
    }
    states.forgetUnder("gpu");
    db.writes.length = 0;
    for (const id of ["gpu", "gpu.0.usage", "gpu2"]) {
      await states.put(id, 1);
    }
    expect(db.writes.map(([id]) => id)).toEqual(["gpu", "gpu.0.usage"]);
  });

  it("forgets a value whose first write is still under way", async () => {
    db.held = [];
    const first = states.put("a", 1);
    states.forgetUnder("a");
    const again = states.put("a", 1);
    await db.release();
    await Promise.all([first, again]);
    expect(db.writes).toHaveLength(2);
  });

  it("idle settles only once every write in line is through", async () => {
    db.held = [];
    void states.put("a", 1);
    void states.put("a", 2);
    let idle = false;
    const waiting = states.idle().then(() => (idle = true));
    await new Promise(resolve => setImmediate(resolve));
    expect(idle).toBe(false);
    await db.release();
    await waiting;
    expect(db.writes).toHaveLength(2);
  });

  it("idle survives a write that fails", async () => {
    db.failNext = true;
    states.put("a", 1).catch(() => undefined);
    await states.idle();
    expect(db.writes).toEqual([]);
  });
});
