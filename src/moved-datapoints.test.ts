/**
 * The datapoints a release renamed, through the real start: the tree of the version before goes in, js-controller has
 * made the new object from the manifest already, and what the user attached has to hang on the new id afterwards.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

const data = vi.hoisted(() => ({ dir: "" }));

vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("./lib/adapter-fake.js");
  class Adapter extends FakeAdapter {
    public constructor() {
      super({ namespace: "beszel.0" });
    }
  }
  return {
    Adapter,
    getAbsoluteInstanceDataDir: () => data.dir,
    I18n: {
      init: () => Promise.resolve(),
      getTranslatedObject: (key: string) => ({ en: key }),
      translate: (key: string) => key,
    },
  };
});

import { type FakeAdapter, FakeTermination } from "./lib/adapter-fake";
import { BeszelAdapter } from "./main";

type Tested = FakeAdapter & { onReady(): Promise<void>; makeClient: () => unknown };

const OLD = "beszel.0.info.systemsAllUp";
const NEW = "beszel.0.info.systemsAllOnline";

const manifest = JSON.parse(readFileSync(join(__dirname, "../io-package.json"), "utf8")) as {
  common: { messages: Array<{ text: Record<string, string> }> };
  instanceObjects: Array<{ _id: string; type: string; common: Record<string, unknown>; native: object }>;
};

/** A Hub that lists nothing, so the start writes nothing over the values of a test. */
function emptyHub(): unknown {
  const none = (): Promise<never[]> => Promise.resolve([]);
  return {
    getSystems: none,
    getContainers: none,
    getZfsPoolDetails: none,
    getSmartDevices: none,
    getSystemdServices: none,
    getNetworkMonitors: none,
    getLatestStats: () => Promise.resolve(new Map()),
    getLatestMonitorProbes: () => Promise.resolve(new Map()),
    getSystemDetails: () => Promise.resolve(new Map()),
    invalidateToken: () => {},
    cancelAll: () => {},
  };
}

/** An installation as js-controller leaves it right before the adapter of this version starts. */
function installation(): Tested {
  const adapter = new BeszelAdapter() as unknown as Tested;
  Object.assign(adapter.config, { url: "http://192.168.1.5:8090", username: "a@b.c", password: "secret" });
  adapter.makeClient = emptyHub;
  for (const { _id, type, common, native } of manifest.instanceObjects) {
    adapter.objects.set(`beszel.0.${_id}`, structuredClone({ type, common, native }));
    if ("def" in common) {
      // Without a quality that marks it as a default (js-controller 8.0.4 `adapter.js` 9083/9195).
      adapter.states.set(`beszel.0.${_id}`, { val: common.def, ack: true, q: 0, ts: 9000, lc: 9000 });
    }
  }
  return adapter;
}

/**
 * The datapoint of the version before, with a recording, a room and an alias on it.
 *
 * @param adapter the installation it stands in
 */
function addRetired(adapter: Tested): void {
  adapter.objects.set(OLD, {
    type: "state",
    common: {
      name: "All systems online",
      type: "boolean",
      role: "indicator",
      read: true,
      write: false,
      def: false,
      custom: { "history.0": { enabled: true, retention: 0 } },
    },
    native: {},
  });
  adapter.states.set(OLD, { val: true, ack: true, q: 0, ts: 5000, lc: 4000 });
  adapter.objects.set("enum.rooms.rack", { type: "enum", common: { name: "Rack", members: [OLD, "hue.0.lamp"] } });
  adapter.objects.set("alias.0.servers", {
    type: "state",
    common: { name: "Servers", type: "boolean", role: "indicator", read: true, write: false, alias: { id: OLD } },
    native: {},
  });
}

beforeEach(() => {
  data.dir = mkdtempSync(join(tmpdir(), "beszel-moves-"));
});
afterEach(() => {
  rmSync(data.dir, { recursive: true, force: true });
});

describe("info.systemsAllUp becomes info.systemsAllOnline", () => {
  it("takes everything the user attached to the object js-controller has made already", async () => {
    const adapter = installation();
    addRetired(adapter);

    await adapter.onReady();

    expect(adapter.objects.has(OLD)).toBe(false);
    expect(adapter.states.has(OLD)).toBe(false);
    const moved = adapter.objects.get(NEW) as { common: { custom?: Record<string, Record<string, unknown>> } };
    expect(moved.common.custom?.["history.0"]).toMatchObject({ enabled: true, retention: 0, aliasId: OLD });
    expect(adapter.objects.get("enum.rooms.rack")).toMatchObject({ common: { members: ["hue.0.lamp", NEW] } });
    expect(adapter.objects.get("alias.0.servers")).toMatchObject({ common: { alias: { id: NEW } } });
    expect(moved.common).toMatchObject({ name: { en: "systemsAllOnline" }, desc: { en: "descSystemsAllOnline" } });
  });

  it("gives the new datapoint the old value first, with its times — it stands there as an object without one", async () => {
    const adapter = installation();
    addRetired(adapter);
    expect(adapter.objects.has(NEW)).toBe(true);
    expect(adapter.states.has(NEW)).toBe(false);
    const written: unknown[] = [];
    const write = adapter.setState.bind(adapter);
    adapter.setState = (id: string, state: unknown, ack?: boolean) => {
      if (id === NEW || id === "info.systemsAllOnline") {
        written.push(state);
      }
      return write(id, state, ack);
    };

    await adapter.onReady();

    expect(written[0]).toMatchObject({ val: true, ack: true, q: 0, ts: 5000, lc: 4000 });
    // Then the adapter's own word: nothing has been read yet.
    expect(written[1]).toEqual({ val: false, ack: true });
    expect(adapter.states.get(NEW)).toMatchObject({ val: false, ack: true });
  });

  it.each([
    ["the Hub lists no system", {}],
    ["the settings are still empty", { url: "", username: "", password: "" }],
  ])("a fresh installation shows false, never nothing, while %s", async (_case, settings) => {
    const adapter = installation();
    Object.assign(adapter.config, settings);
    // Without settings the start ends here, as a settings error.
    await adapter.onReady().catch((err: unknown) => expect(err).toBeInstanceOf(FakeTermination));
    expect(adapter.states.get(NEW)).toMatchObject({ val: false, ack: true });
  });

  it("a fresh installation shows false, never nothing, while the Hub cannot be reached", async () => {
    const adapter = installation();
    adapter.makeClient = () => ({
      ...(emptyHub() as object),
      getSystems: () => Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })),
    });
    await adapter.onReady();
    expect(adapter.states.get(NEW)).toMatchObject({ val: false, ack: true });
  });

  it("completes a move the last process left unfinished", async () => {
    const adapter = installation();
    addRetired(adapter);
    const old = adapter.objects.get(OLD) as { native: Record<string, unknown> };
    old.native = { movingTo: NEW, movingFill: true };

    await adapter.onReady();

    expect(adapter.objects.has(OLD)).toBe(false);
    expect(adapter.objects.get("enum.rooms.rack")).toMatchObject({ common: { members: ["hue.0.lamp", NEW] } });
  });

  it("brings the room and the alias over in the next start when the last one ended after the delete", async () => {
    const stopped = installation();
    addRetired(stopped);
    const write = stopped.setForeignObject.bind(stopped);
    stopped.setForeignObject = (id: string, obj: unknown) =>
      id.startsWith("enum.") || id.startsWith("alias.") ? Promise.reject(new Error("db closed")) : write(id, obj);
    await stopped.onReady();
    expect(stopped.objects.has(OLD), "the old datapoint is gone already").toBe(false);
    expect(stopped.objects.get(NEW)).toHaveProperty("native.movedCarry.from", OLD);
    expect(stopped.objects.get("alias.0.servers")).toMatchObject({ common: { alias: { id: OLD } } });

    const next = installation();
    for (const [id, obj] of stopped.objects) {
      next.objects.set(id, structuredClone(obj));
    }
    await next.onReady();

    expect(next.objects.get("enum.rooms.rack")).toMatchObject({ common: { members: ["hue.0.lamp", NEW] } });
    expect(next.objects.get("alias.0.servers")).toMatchObject({ common: { alias: { id: NEW } } });
    expect(next.objects.get(NEW)).not.toHaveProperty("native.movedCarry.from");
  });

  it("completes a move this version no longer has on its own list", async () => {
    // An update that skips a version: the one in between began the move and is gone.
    const adapter = installation();
    const [from, to] = ["beszel.0.info.hubReachable", "beszel.0.info.connection"];
    adapter.objects.set(from, {
      type: "state",
      common: { name: "Hub", type: "boolean", role: "indicator", read: true, write: false },
      native: { movingTo: to, movingFill: true },
    });
    adapter.objects.set("enum.rooms.rack", { type: "enum", common: { name: "Rack", members: [from] } });

    await adapter.onReady();

    expect(adapter.objects.has(from)).toBe(false);
    expect(adapter.objects.get("enum.rooms.rack")).toMatchObject({ common: { members: [to] } });
  });

  it("leaves a fresh installation alone", async () => {
    const adapter = installation();

    await adapter.onReady();

    expect(adapter.objects.has(OLD)).toBe(false);
    expect(adapter.objects.has(NEW)).toBe(true);
    expect(adapter.lines.filter(({ message }) => message.includes("Moved"))).toEqual([]);
  });

  it("is announced before the update, with the old and the new id", () => {
    const texts = manifest.common.messages.map(({ text }) => Object.values(text));
    expect(texts[0]).toHaveLength(11);
    for (const text of texts[0]) {
      expect(text).toContain(`${OLD} → ${NEW}`);
    }
  });
});
