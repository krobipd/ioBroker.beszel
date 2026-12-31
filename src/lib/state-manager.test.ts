import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    // A placeholder value is shown behind the key: "containerCpu[nginx]".
    getTranslatedObject: vi.fn((key: string, ...args: (string | number)[]) => {
      const shown = args.length > 0 ? `${key}[${args.join(",")}]` : key;
      return { en: shown, de: `${shown}_de` };
    }),
    // `common.states` labels go through the plain-string path, not the object one.
    translate: vi.fn((key: string) => key),
  },
}));

import { I18n } from "@iobroker/adapter-core";
import {
  buildMetricDefs,
  bytesToGib,
  commonFor,
  bytesToMib,
  containerHealthLabel,
  containerHealthStates,
  systemStatusStates,
  zfsHealthStates,
  CONTAINER_HEALTH_LABELS,
  CONTAINER_HEALTH_UNKNOWN,
  DYNAMIC_CHANNEL_TOGGLES,
  DYNAMIC_CHANNEL_PATTERNS,
  DYNAMIC_LEAF_PATTERNS,
  scrubStates,
  smartStates,
  serviceStates,
  serviceSubStates,
  serviceStateLabel,
  serviceSubLabel,
  SERVICE_STATE_LABELS,
  SERVICE_SUB_LABELS,
  DYNAMIC_SUBCHANNEL_TOGGLES,
  HUB_NAMED_LEAVES,
  LEAF_COMMONS,
  type DynamicLeafId,
  leafCommon,
  osLabel,
  METRIC_DEPENDENCIES,
} from "./metric-registry";
import { deviceIcon } from "./device-icons";
import { KnownStates } from "./known-states";
import { StateManager } from "./state-manager";
import type { SystemExtras } from "./state-manager";
import type {
  AdapterConfig,
  BeszelSystem,
  BeszelContainer,
  MonitorProbeStat,
  NetworkMonitor,
  SystemStats,
} from "./types";

// ---------------------------------------------------------------------------
// Mock adapter
// ---------------------------------------------------------------------------

interface ObjectDef {
  type: string;
  common: Record<string, unknown>;
  native: Record<string, unknown>;
}

interface StateValue {
  val: unknown;
  ack: boolean;
}

interface MockAdapter {
  namespace: string;
  /** The user's two deletion options. */
  config: { deleteRecordedStates: boolean; deleteRecordedHistory: boolean };
  /** The recording instance `history.0`, running. */
  getForeignObjectAsync: (id: string) => Promise<unknown>;
  getForeignStateAsync: (id: string) => Promise<unknown>;
  sendToAsync: (instance: string, command: string, message: unknown) => Promise<unknown>;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  objects: Map<string, ObjectDef>;
  states: Map<string, StateValue>;
  log: {
    debug: (msg: string) => void;
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
  extendObject: (id: string, obj: Partial<ObjectDef>) => Promise<void>;
  /** The one bulk read of the values at the start. */
  getStatesAsync: () => Promise<Record<string, StateValue>>;
  setState: (id: string, state: StateValue) => Promise<void>;
  /** The only object read the manager makes (the startup snapshot). */
  getObjectListAsync: (params: {
    startkey: string;
    endkey: string;
  }) => Promise<{ rows: Array<{ id: string; value: ObjectDef }> } | null>;
  delObjectAsync: (id: string, opts?: { recursive: boolean }) => Promise<void>;
  /** Full replace by FULL id, unlike the merge `extendObject` does. */
  setForeignObject: (fullId: string, obj: ObjectDef) => Promise<void>;
  /** Every `delObjectAsync` call, in order — for tests that prove a sweep touched nothing. */
  delObjectCalls: string[];
  /** Every `setForeignObject` call (full ids), in order — the full write is the exception, not the rule. */
  setObjectCalls: string[];
}

function createMockAdapter(): MockAdapter {
  const objects = new Map<string, ObjectDef>();
  const states = new Map<string, StateValue>();
  const delObjectCalls: string[] = [];
  const setObjectCalls: string[] = [];

  return {
    namespace: "beszel.0",
    config: { deleteRecordedStates: true, deleteRecordedHistory: false },
    getForeignObjectAsync: (): Promise<unknown> => Promise.resolve({ common: { getHistory: true } }),
    getForeignStateAsync: (): Promise<unknown> => Promise.resolve({ val: true }),
    sendToAsync: (): Promise<unknown> => Promise.resolve({ success: true }),
    // The summary lines of the removal are the block's own matter (object-removal.test.ts).
    setTimeout: (): unknown => ({}),
    clearTimeout: (): void => {},
    objects,
    states,
    delObjectCalls,
    setObjectCalls,
    log: {
      debug: (): void => {},
      info: (): void => {},
      warn: (): void => {},
      error: (): void => {},
    },
    extendObject: (id: string, obj: Partial<ObjectDef>): Promise<void> => {
      const existing = objects.get(id) || { type: "", common: {}, native: {} };
      objects.set(id, {
        type: obj.type || existing.type,
        common: { ...existing.common, ...(obj.common || {}) },
        native: { ...existing.native, ...(obj.native || {}) },
      });
      return Promise.resolve();
    },
    getStatesAsync: (): Promise<Record<string, StateValue>> =>
      Promise.resolve(Object.fromEntries([...states].map(([id, state]) => [`beszel.0.${id}`, { ...state }]))),
    setState: (id: string, state: StateValue): Promise<void> => {
      states.set(id, state);
      return Promise.resolve();
    },
    // Object LIST: every type in one call. A read hands out a COPY — the store never
    // gives a caller its own object to mutate.
    getObjectListAsync: (params: {
      startkey: string;
      endkey: string;
    }): Promise<{ rows: Array<{ id: string; value: ObjectDef }> }> => {
      const rows: Array<{ id: string; value: ObjectDef }> = [];
      const prefix = params.startkey.replace("beszel.0.", "");
      for (const [key, value] of objects.entries()) {
        if (key.startsWith(prefix)) {
          rows.push({ id: `beszel.0.${key}`, value: structuredClone(value) });
        }
      }
      return Promise.resolve({ rows });
    },
    delObjectAsync: (anyId: string, opts?: { recursive: boolean }): Promise<void> => {
      // A full own id counts like a relative one, as in js-controller.
      const id = anyId.replace(/^beszel\.0\./, "");
      delObjectCalls.push(id);
      if (opts?.recursive) {
        for (const key of [...objects.keys()]) {
          if (key === id || key.startsWith(`${id}.`)) {
            objects.delete(key);
          }
        }
        for (const key of [...states.keys()]) {
          if (key === id || key.startsWith(`${id}.`)) {
            states.delete(key);
          }
        }
      } else {
        objects.delete(id);
        states.delete(id);
      }
      return Promise.resolve();
    },
    setForeignObject: (fullId: string, obj: ObjectDef): Promise<void> => {
      setObjectCalls.push(fullId);
      // The manager addresses the full id here (the fleet form for a state losing a key).
      objects.set(fullId.replace("beszel.0.", ""), {
        type: obj.type,
        common: { ...obj.common },
        native: { ...obj.native },
      });
      return Promise.resolve();
    },
  };
}

/**
 * A manager as a start makes it: nothing written yet, every value unknown.
 *
 * @param adapter The installation it stands in.
 */
function managerOf(adapter: MockAdapter): StateManager {
  return new StateManager(adapter as never, new KnownStates(adapter as never));
}

/**
 * A manager as a restart makes it: the stored values and objects are read first, as `onReady` does.
 *
 * @param adapter The installation it stands in.
 */
async function restartedOn(adapter: MockAdapter): Promise<StateManager> {
  const values = new KnownStates(adapter as never);
  await values.load();
  const manager = new StateManager(adapter as never, values);
  await manager.snapshotExistingStates();
  return manager;
}

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

/**
 * `sanitize` / `systemBaseName` are internals of the manager (nothing outside the class
 * calls them). The tests still pin their behaviour, and reach them through this single
 * shim instead of widening the class's public surface for the test's sake.
 *
 * @param m The manager under test.
 */
function internals(m: StateManager): {
  sanitize(name: unknown): string;
  systemBaseName(system: BeszelSystem): string;
} {
  return m as unknown as {
    sanitize(name: unknown): string;
    systemBaseName(system: BeszelSystem): string;
  };
}

/**
 * Every metric toggle the adapter acts on, DERIVED from the registry and the two cleanup
 * tables instead of listed by hand. The hand-written list is what let `metrics_diskIo`
 * slip past the fixtures when it was added (2026-09-05): the helper simply did not know
 * the switch, so "all metrics on" quietly meant "all but that one".
 */
const ALL_TOGGLES: (keyof AdapterConfig)[] = [
  ...new Set<keyof AdapterConfig>([
    ...buildMetricDefs().map(d => d.toggle),
    ...(Object.keys(METRIC_DEPENDENCIES) as (keyof AdapterConfig)[]),
    ...Object.values(DYNAMIC_CHANNEL_TOGGLES).flat(),
    ...Object.values(DYNAMIC_SUBCHANNEL_TOGGLES),
  ]),
];

/**
 * Config with every metric toggle set to the same value.
 *
 * @param value What all toggles get.
 * @param overrides Individual toggles (or connection fields) to differ.
 */
function metricsConfig(value: boolean, overrides: Partial<AdapterConfig> = {}): AdapterConfig {
  const cfg: Record<string, unknown> = {
    url: "http://localhost:8090",
    username: "test",
    password: "test",
    pollInterval: 60,
  };
  for (const toggle of ALL_TOGGLES) {
    cfg[toggle] = value;
  }
  return { ...(cfg as unknown as AdapterConfig), ...overrides };
}

/**
 * @param overrides Toggles to differ from "everything on".
 */
function allMetricsConfig(overrides: Partial<AdapterConfig> = {}): AdapterConfig {
  return metricsConfig(true, overrides);
}

function noMetricsConfig(): AdapterConfig {
  return metricsConfig(false);
}

const testSystem: BeszelSystem = {
  id: "sys001",
  name: "My Server",
  status: "up",
  host: "192.168.1.10",
  info: {
    u: 86400,
    v: "0.8.0",
    sv: [10, 1],
    la: [1.5, 2.0, 2.5],
  },
};

const testStats: SystemStats = {
  cpu: 45.2,
  mu: 4.5,
  m: 16.0,
  mp: 28.1,
  mb: 2.3,
  mz: 0.5,
  su: 0.1,
  s: 4.0,
  du: 120,
  d: 500,
  dp: 24,
  // Beszel 0.19.0 wire shape: the byte/s tuples are canonical (52.95 / 21.29 MiB/s and
  // 1.2 / 3.4 MiB/s). `ns/nr` never arrive from a Hub >= 0.19.0 (the migrator zeroes them);
  // `dr/dw` still do while the disk is busy, and the adapter ignores them next to `dio`.
  dio: [52428800, 20971520],
  b: [1258291, 3565158],
  t: { "Core 0": 65, "Core 1": 70, "Core 2": 60, SSD: 45 },
  la: [1.8, 2.1, 2.3],
  g: {
    gpu0: { n: "NVIDIA RTX 4090", u: 80, mu: 8704, mt: 24576, p: 350 },
  },
  efs: {
    "/data": { d: 1000, du: 400, r: 100, w: 50 },
  },
  bat: [85, 3], // 85 %, charge-state 3 = charging (agent/battery/battery.go enum)
  cpub: [30, 10, 5, 2, 53],
};

/** Every dynamic group populated at once — used by the refresh-table invariant test. */
function richStats(): SystemStats {
  return {
    ...testStats,
    cpus: [10, 20],
    ni: { eth0: [10, 20, 1000, 2000] as [number, number, number, number] },
    f: { cpu_fan: 950 },
    bats: { bat0: 88 },
    g: { gpu0: { n: "NVIDIA RTX 4090", u: 80, mu: 8704, mt: 24576, p: 350, pp: 380, e: { render: 40 } } },
  };
}

function richExtras(): SystemExtras {
  return {
    zfsPools: [
      {
        id: "z1",
        system: "sys-1",
        name: "tank",
        scrubState: "FINISHED",
        scrubProgress: "repaired 0B in 00:12:34",
        scrubErrors: 0,
        vdevs: [{ name: "mirror-0", state: "ONLINE", readErrors: 0, writeErrors: 0, checksumErrors: 1 }],
        datasets: [{ name: "tank/media", used: 1073741824, avail: 2147483648, mountpoint: "/tank/media" }],
      },
    ],
    smartDevices: [
      {
        id: "s1",
        system: "sys-1",
        name: "/dev/sda",
        state: "PASSED",
        model: "Samsung SSD 870",
        serial: "S123",
        firmware: "SVT01B6Q",
        type: "sat",
        temperature: 34,
        capacity: 1000204886016,
        hours: 12345,
        cycles: 87,
      },
    ],
    systemdServices: [
      {
        id: "u1",
        system: "sys-1",
        name: "ssh.service",
        state: 0,
        sub: 1,
        cpu: 0.4,
        cpuPeak: 2.1,
        memory: 10485760,
        memPeak: 20971520,
      },
    ],
  };
}

const testContainers: BeszelContainer[] = [
  {
    id: "c1",
    system: "sys001",
    name: "nginx",
    status: "running",
    health: 2,
    cpu: 1.5,
    memory: 128,
    image: "nginx:latest",
    net: 2048,
  },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("StateManager", () => {
  let adapter: MockAdapter;
  let manager: StateManager;

  beforeEach(() => {
    adapter = createMockAdapter();
    manager = managerOf(adapter);
  });

  // -----------------------------------------------------------------------
  // sanitize
  // -----------------------------------------------------------------------

  describe("sanitize", () => {
    it("should lowercase the input", () => {
      expect(internals(manager).sanitize("MyServer")).to.equal("myserver");
    });

    it("should replace non-alphanumeric characters with underscore", () => {
      expect(internals(manager).sanitize("my server!")).to.equal("my_server");
    });

    it("should collapse multiple non-alphanumeric to single underscore", () => {
      expect(internals(manager).sanitize("my---server")).to.equal("my_server");
    });

    it("should trim leading and trailing underscores", () => {
      expect(internals(manager).sanitize("---server---")).to.equal("server");
    });

    it("should truncate to 50 characters", () => {
      const longName = "a".repeat(60);
      expect(internals(manager).sanitize(longName)).to.have.lengthOf(50);
    });

    it("should handle empty string", () => {
      expect(internals(manager).sanitize("")).to.equal("");
    });

    it("should handle special characters", () => {
      expect(internals(manager).sanitize("Server (Rack #2)")).to.equal("server_rack_2");
    });

    it("should handle already clean names", () => {
      expect(internals(manager).sanitize("myserver01")).to.equal("myserver01");
    });

    it("should handle dots and slashes", () => {
      expect(internals(manager).sanitize("host.example.com/vm1")).to.equal("host_example_com_vm1");
    });

    it("should handle unicode characters", () => {
      expect(internals(manager).sanitize("Mein-Server-Ü")).to.equal("mein_server");
    });
  });

  // SM5 v0.4.3 — name-collision disambiguation
  describe("name collisions + prepareForPoll (SM5 v0.4.3)", () => {
    it("a colliding system gets a hash suffix of its id, the same on every poll", () => {
      const a: BeszelSystem = { id: "id001", name: "Server A", status: "up", host: "h", info: {} };
      const b: BeszelSystem = { id: "id002", name: "Server A", status: "up", host: "h", info: {} };
      manager.prepareForPoll([a, b]);
      const map = (manager as unknown as { resolvedSafeNames: Map<string, string> }).resolvedSafeNames;
      const suffixed = map.get("id002");
      expect(suffixed).to.match(/^server_a__[0-9a-f]{6}$/);
      manager.prepareForPoll([b, a]);
      expect(map.get("id002"), "stable across polls and list order").to.equal(suffixed);
    });

    it("prepareForPoll keeps bare name for unique systems (back-compat)", () => {
      const sys1: BeszelSystem = { id: "alpha", name: "Server A", status: "up", host: "1.1.1.1", info: {} };
      const sys2: BeszelSystem = { id: "beta", name: "Server B", status: "up", host: "1.1.1.2", info: {} };
      manager.prepareForPoll([sys1, sys2]);
      const map = (manager as unknown as { resolvedSafeNames: Map<string, string> }).resolvedSafeNames;
      expect(map.get("alpha")).to.equal("server_a");
      expect(map.get("beta")).to.equal("server_b");
    });

    it("prepareForPoll suffixes the LATER (id-sorted) collider, keeps the FIRST bare", () => {
      const sysA: BeszelSystem = { id: "zid", name: "Server X", status: "up", host: "1.1.1.1", info: {} };
      const sysB: BeszelSystem = { id: "aid", name: "Server X", status: "up", host: "1.1.1.2", info: {} };
      manager.prepareForPoll([sysA, sysB]);
      const map = (manager as unknown as { resolvedSafeNames: Map<string, string> }).resolvedSafeNames;
      expect(map.get("aid")).to.equal("server_x");
      expect(map.get("zid")).to.match(/^server_x__[0-9a-f]{6}$/);
    });

    it("a name without a usable letter or digit falls back to sys_<hash of the Hub id>", () => {
      const cyrillic: BeszelSystem = { id: "b1", name: "Сервер", status: "up", host: "h", info: {} };
      const chinese: BeszelSystem = { id: "b2", name: "服务器", status: "up", host: "h", info: {} };
      expect(internals(manager).systemBaseName(cyrillic)).to.match(/^sys_[0-9a-f]{6}$/);
      expect(internals(manager).systemBaseName(chinese)).to.match(/^sys_[0-9a-f]{6}$/);
      expect(internals(manager).systemBaseName(cyrillic)).to.not.equal(internals(manager).systemBaseName(chinese));
      expect(internals(manager).systemBaseName({ ...cyrillic, name: "Server" }), "a usable name stays").to.equal(
        "server",
      );
    });

    it("prepareForPoll gives such a system its fallback id and warns ONCE", () => {
      const warns: string[] = [];
      adapter.log.warn = (m: string): void => {
        warns.push(m);
      };
      const bad: BeszelSystem = { id: "b1", name: "!!!", status: "up", host: "h", info: {} };
      const good: BeszelSystem = { id: "g1", name: "Server", status: "up", host: "h", info: {} };
      manager.prepareForPoll([bad, good]);
      manager.prepareForPoll([bad, good]);
      const map = (manager as unknown as { resolvedSafeNames: Map<string, string> }).resolvedSafeNames;
      expect(map.get("b1")).to.match(/^sys_[0-9a-f]{6}$/);
      expect(map.get("g1")).to.equal("server");
      expect(warns.filter(w => w.includes("no letter or digit"))).to.have.lengthOf(1);
    });

    it("L5: warns once per collision base, not on every poll", () => {
      const warns: string[] = [];
      adapter.log.warn = (msg: string): void => {
        warns.push(msg);
      };
      const dupes: BeszelSystem[] = [
        { id: "aid", name: "Server X", status: "up", host: "1.1.1.1", info: {} },
        { id: "zid", name: "Server X", status: "up", host: "1.1.1.2", info: {} },
      ];
      manager.prepareForPoll(dupes);
      manager.prepareForPoll(dupes);
      manager.prepareForPoll(dupes);
      expect(warns.filter(w => w.includes("systems.server_x already belongs"))).to.have.lengthOf(1);
    });

    it("cleanupSystems keeps a suffixed collision system alive", async () => {
      // The suffixed name is NOT `sanitize(system.name)`, so without the explicit
      // carry-over of resolvedSafeNames the second collider looks stale and its
      // whole device tree gets deleted every poll (audit 2026-08-22: unguarded).
      const a: BeszelSystem = { id: "aid", name: "Server X", status: "up", host: "1.1.1.1", info: {} };
      const b: BeszelSystem = { id: "zid", name: "Server X", status: "up", host: "1.1.1.2", info: {} };
      manager.prepareForPoll([a, b]);
      await manager.updateSystem(a, undefined, [], allMetricsConfig());
      await manager.updateSystem(b, undefined, [], allMetricsConfig());
      const suffixed = [...adapter.objects.keys()].find(k => /^systems\.server_x__[0-9a-f]{6}$/.test(k));
      expect(suffixed, "the suffixed collider device must exist").to.not.be.undefined;

      await manager.cleanupSystems([a.name, b.name]);

      expect(adapter.objects.has("systems.server_x")).to.be.true;
      expect(adapter.objects.has(suffixed!)).to.be.true;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — device and basic states
  // -----------------------------------------------------------------------

  describe("updateSystem — device and basic states", () => {
    it("should create a device object with system name", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server");
      expect(obj).to.not.be.undefined;
      expect(obj!.type).to.equal("device");
      expect(obj!.common.name).to.equal("My Server");
    });

    it("should store system id and host in native", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server");
      expect(obj!.native.id).to.equal("sys001");
      expect(obj!.native.host).to.equal("192.168.1.10");
    });

    it("should create online state as true when status is up", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const state = adapter.states.get("systems.my_server.info.online");
      expect(state?.val).to.be.true;
      expect(state?.ack).to.be.true;
    });

    it("should create online state as false when status is down", async () => {
      const downSystem = { ...testSystem, status: "down" as const };
      await manager.updateSystem(downSystem, undefined, [], allMetricsConfig());
      const state = adapter.states.get("systems.my_server.info.online");
      expect(state?.val).to.be.false;
    });

    it("should set online false for paused status", async () => {
      const paused = { ...testSystem, status: "paused" as const };
      await manager.updateSystem(paused, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.online")?.val).to.be.false;
    });

    it("should create status state", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const state = adapter.states.get("systems.my_server.info.status");
      expect(state?.val).to.equal("up");
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — uptime metric
  // -----------------------------------------------------------------------

  describe("updateSystem — uptime", () => {
    it("should create the uptime state when metrics_uptime is enabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.uptime")?.val).to.equal(86400);
    });

    it("writes no second, formatted uptime — info.uptime_text is retired (v0.18.0)", async () => {
      // A text rendering of the same number was a second datapoint for nothing
      // (krobi 2026-09-15); the sweep in removeRetiredStates takes it off existing installs.
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.uptime_text")).to.be.false;
    });

    it("should NOT create the uptime state when metrics_uptime is disabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig({ metrics_uptime: false }));
      expect(adapter.states.has("systems.my_server.info.uptime")).to.be.false;
    });

    it("creates no uptime datapoint for a system that never reported one (pending)", async () => {
      const sys = { ...testSystem, status: "pending" as const, info: {} };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.be.false;
    });

    it("keeps the uptime of a system that is down — the Hub's record still carries it", async () => {
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.uptime")?.val).to.equal(86400);
    });

    it("an uptime of 0 is the Hub's blank Info{}, not a reading — no datapoint for it", async () => {
      // Since Hub 0.19.0 `u` is always on the wire; a system without a sample carries 0
      // (`u` is a uint64 uptime in seconds — a running agent never reports 0).
      const sys = { ...testSystem, info: { u: 0 } };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.equal(false);
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — agent version
  // -----------------------------------------------------------------------

  describe("updateSystem — agent version", () => {
    it("should create agent_version state when enabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.agent_version")?.val).to.equal("0.8.0");
    });

    it("should NOT create agent_version state when disabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig({ metrics_agentVersion: false }));
      expect(adapter.states.has("systems.my_server.info.agent_version")).to.be.false;
    });

    it("creates no agent-version datapoint for a system that never connected", async () => {
      const sys = { ...testSystem, status: "pending" as const, info: {} };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.agent_version")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — services
  // -----------------------------------------------------------------------

  describe("updateSystem — systemd services", () => {
    it("should create service states when enabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.services_total")?.val).to.equal(10);
      expect(adapter.states.get("systems.my_server.info.services_failed")?.val).to.equal(1);
    });

    it("should NOT create service states when disabled", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig({ metrics_services: false }));
      expect(adapter.states.has("systems.my_server.info.services_total")).to.be.false;
      expect(adapter.states.has("systems.my_server.info.services_failed")).to.be.false;
    });

    it("should handle missing services info", async () => {
      const sys = { ...testSystem, info: {} };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      // US5: services are now available-gated — a system without `sv` creates no
      // (perpetually-null) service states at all.
      expect(adapter.states.has("systems.my_server.info.services_total")).to.be.false;
      expect(adapter.states.has("systems.my_server.info.services_failed")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — CPU stats
  // -----------------------------------------------------------------------

  describe("updateSystem — CPU stats", () => {
    it("should create cpu_usage when metrics_cpu is enabled and stats available", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(45.2);
    });

    it("should NOT create cpu_usage when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_cpu: false }));
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.false;
    });

    it("should NOT create cpu_usage without stats", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.false;
    });

    it("should set correct role and unit for cpu_usage", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.cpu.usage");
      expect(obj?.common.role).to.equal("value");
      expect(obj?.common.unit).to.equal("%");
    });

    it("should clamp an out-of-range percent to [0, 100] (INFO hardening)", async () => {
      await manager.updateSystem(testSystem, { ...testStats, cpu: 150 }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(100);
      await manager.updateSystem(testSystem, { ...testStats, cpu: -5 }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(0);
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — CPU breakdown
  // -----------------------------------------------------------------------

  describe("updateSystem — CPU breakdown", () => {
    it("should create all CPU breakdown states", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.user")?.val).to.equal(30);
      expect(adapter.states.get("systems.my_server.cpu.system")?.val).to.equal(10);
      expect(adapter.states.get("systems.my_server.cpu.iowait")?.val).to.equal(5);
      expect(adapter.states.get("systems.my_server.cpu.steal")?.val).to.equal(2);
      expect(adapter.states.get("systems.my_server.cpu.idle")?.val).to.equal(53);
    });

    it("should NOT create CPU breakdown when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_cpuBreakdown: false }));
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.false;
    });

    it("should skip CPU breakdown when cpub has fewer than 5 elements", async () => {
      const partialStats = { ...testStats, cpub: [10, 20] };
      await manager.updateSystem(testSystem, partialStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.false;
    });

    it("should skip CPU breakdown when cpub is undefined", async () => {
      const noBreakdown = { ...testStats, cpub: undefined };
      await manager.updateSystem(testSystem, noBreakdown, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — load average
  // -----------------------------------------------------------------------

  describe("updateSystem — load average", () => {
    it("should use stats.la when available", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.load_1m")?.val).to.equal(1.8);
      expect(adapter.states.get("systems.my_server.cpu.load_5m")?.val).to.equal(2.1);
      expect(adapter.states.get("systems.my_server.cpu.load_15m")?.val).to.equal(2.3);
    });

    it("should fallback to system.info.la when stats have no la", async () => {
      const statsNoLa = { ...testStats, la: undefined };
      await manager.updateSystem(testSystem, statsNoLa, [], allMetricsConfig());
      // Falls back to system.info.la = [1.5, 2.0, 2.5]
      expect(adapter.states.get("systems.my_server.cpu.load_1m")?.val).to.equal(1.5);
      expect(adapter.states.get("systems.my_server.cpu.load_5m")?.val).to.equal(2.0);
      expect(adapter.states.get("systems.my_server.cpu.load_15m")?.val).to.equal(2.5);
    });

    it("should fallback to system.info.la when no stats at all", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.load_1m")?.val).to.equal(1.5);
    });

    it("should NOT create load avg states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_loadAvg: false }));
      expect(adapter.states.has("systems.my_server.cpu.load_1m")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — memory
  // -----------------------------------------------------------------------

  describe("updateSystem — memory", () => {
    it("should create memory states when enabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.memory.percent")?.val).to.equal(28.1);
      expect(adapter.states.get("systems.my_server.memory.used")?.val).to.equal(4.5);
      expect(adapter.states.get("systems.my_server.memory.total")?.val).to.equal(16.0);
    });

    it("should NOT create memory states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_memory: false }));
      expect(adapter.states.has("systems.my_server.memory.percent")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — memory details
  // -----------------------------------------------------------------------

  describe("updateSystem — memory details", () => {
    it("should create buffers and ZFS ARC states", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.memory.buffers")?.val).to.equal(2.3);
      expect(adapter.states.get("systems.my_server.memory.zfs_arc")?.val).to.equal(0.5);
    });

    it("should NOT create memory detail states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_memoryDetails: false }));
      expect(adapter.states.has("systems.my_server.memory.buffers")).to.be.false;
      expect(adapter.states.has("systems.my_server.memory.zfs_arc")).to.be.false;
    });

    it("creates no ZFS ARC datapoint on a machine without ZFS (mz absent) but keeps buffers", async () => {
      await manager.updateSystem(testSystem, { ...testStats, mz: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.memory.zfs_arc")).to.be.false;
      expect(adapter.states.get("systems.my_server.memory.buffers")?.val).to.equal(2.3);
    });

    it("removes an existing ZFS ARC datapoint once mz is gone on two consecutive polls", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, mz: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.memory.zfs_arc")).to.be.true;
      await manager.updateSystem(testSystem, { ...testStats, mz: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.memory.zfs_arc")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — swap
  // -----------------------------------------------------------------------

  describe("updateSystem — swap", () => {
    it("should create swap states when enabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.memory.swap_used")?.val).to.equal(0.1);
      expect(adapter.states.get("systems.my_server.memory.swap_total")?.val).to.equal(4.0);
    });

    it("writes 0 for unused swap — the Hub omits su while swap is configured but idle", async () => {
      await manager.updateSystem(testSystem, { ...testStats, su: undefined }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.memory.swap_used")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.memory.swap_total")?.val).to.equal(4.0);
    });

    it("reads memory and swap from the byte fields once the GB fields are gone (Beszel 0.21.1+)", async () => {
      const gib = 1024 ** 3;
      const stats = {
        ...testStats,
        m: undefined,
        mu: undefined,
        mb: undefined,
        mz: undefined,
        s: undefined,
        su: undefined,
        mem: [32 * gib, 12 * gib, 6 * gib, 2 * gib] as [number, number, number, number],
        swap: [8 * gib, 0] as [number, number],
      };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      const val = (id: string): unknown => adapter.states.get(`systems.my_server.memory.${id}`)?.val;
      expect(val("total")).to.equal(32);
      expect(val("used")).to.equal(12);
      expect(val("buffers")).to.equal(6);
      expect(val("zfs_arc")).to.equal(2);
      expect(val("swap_total")).to.equal(8);
      expect(val("swap_used")).to.equal(0);
    });

    it("creates no swap datapoints on a machine without swap (s absent)", async () => {
      await manager.updateSystem(testSystem, { ...testStats, s: undefined, su: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.memory.swap_used")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.swap_total")).to.be.false;
      // the memory channel still carries the other memory datapoints
      expect(adapter.objects.has("systems.my_server.memory")).to.be.true;
    });

    it("removes existing swap datapoints once swap is gone on two consecutive polls, keeping the memory channel", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const noSwap = { ...testStats, s: undefined, su: undefined };
      await manager.updateSystem(testSystem, noSwap, [], allMetricsConfig());
      await manager.updateSystem(testSystem, noSwap, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.memory.swap_used")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.swap_total")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory")).to.be.true;
      expect(adapter.states.get("systems.my_server.memory.percent")?.val).to.equal(28.1);
    });

    it("should NOT create swap states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_swap: false }));
      expect(adapter.states.has("systems.my_server.memory.swap_used")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — disk
  // -----------------------------------------------------------------------

  describe("updateSystem — disk", () => {
    it("should create disk states when enabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.percent")?.val).to.equal(24);
      expect(adapter.states.get("systems.my_server.disk.used")?.val).to.equal(120);
      expect(adapter.states.get("systems.my_server.disk.total")?.val).to.equal(500);
    });

    it("should NOT create disk states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_disk: false }));
      expect(adapter.states.has("systems.my_server.disk.percent")).to.be.false;
    });

    it("should handle null disk values", async () => {
      const stats = { ...testStats, dp: undefined, du: undefined, d: undefined };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.percent")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.disk.used")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.disk.total")?.val).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — disk speed
  // -----------------------------------------------------------------------

  describe("updateSystem — disk speed", () => {
    it("reads the canonical dio tuple (bytes/s) as MB/s", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.read")?.val).to.equal(50);
      expect(adapter.states.get("systems.my_server.disk.write")?.val).to.equal(20);
    });

    it("falls back to the deprecated dr/dw scalars of an older Hub when dio is absent", async () => {
      const stats: SystemStats = { ...testStats, dio: undefined, dr: 50.5, dw: 20.3 };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.read")?.val).to.equal(50.5);
      expect(adapter.states.get("systems.my_server.disk.write")?.val).to.equal(20.3);
    });

    it("prefers dio over a stale dr/dw pair when both are present", async () => {
      const stats: SystemStats = { ...testStats, dr: 50.5, dw: 20.3 };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.read")?.val).to.equal(50);
    });

    it("writes 0 for an idle disk — the Hub omits both dio and dr/dw when nothing moves", async () => {
      const stats: SystemStats = { ...testStats, dio: undefined };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.read")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.disk.write")?.val).to.equal(0);
    });

    it("should NOT create disk speed states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_diskSpeed: false }));
      expect(adapter.states.has("systems.my_server.disk.read")).to.be.false;
    });

    it("should set correct unit for disk speed", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.disk.read");
      expect(obj?.common.unit).to.equal("MB/s");
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — network
  // -----------------------------------------------------------------------

  describe("updateSystem — network", () => {
    it("reads the canonical bandwidth tuple b (bytes/s) as MB/s", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.network.sent")?.val).to.equal(1.2);
      expect(adapter.states.get("systems.my_server.network.recv")?.val).to.equal(3.4);
    });

    it("falls back to the deprecated ns/nr scalars of an older Hub when b is absent", async () => {
      const stats: SystemStats = { ...testStats, b: undefined, ns: 7.5, nr: 8.25 };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.network.sent")?.val).to.equal(7.5);
      expect(adapter.states.get("systems.my_server.network.recv")?.val).to.equal(8.25);
    });

    it("prefers b over a stale ns/nr pair when both are present", async () => {
      const stats: SystemStats = { ...testStats, ns: 99, nr: 99 };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.network.sent")?.val).to.equal(1.2);
    });

    it("writes 0 for an idle link — a Hub >= 0.19.0 omits b and never sends ns/nr", async () => {
      const stats: SystemStats = { ...testStats, b: undefined };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.network.sent")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.network.recv")?.val).to.equal(0);
    });

    it("should NOT create network states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_network: false }));
      expect(adapter.states.has("systems.my_server.network.sent")).to.be.false;
    });

    it("should set correct unit for network", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.network.sent");
      expect(obj?.common.unit).to.equal("MB/s");
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — temperature
  // -----------------------------------------------------------------------

  describe("updateSystem — temperature (avg top 3)", () => {
    it("should compute average of top 3 temperatures", async () => {
      // Temps: Core 0=65, Core 1=70, Core 2=60, SSD=45
      // Top 3: 70, 65, 60 → avg = 65.0
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(65);
    });

    it("should handle single sensor", async () => {
      const stats = { ...testStats, t: { CPU: 72.5 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(72.5);
    });

    it("should handle two sensors", async () => {
      const stats = { ...testStats, t: { A: 80, B: 60 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      // avg of top 2 (only 2 available): (80+60)/2 = 70
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(70);
    });

    it("creates no temperature datapoints on a machine without sensors (t absent)", async () => {
      const stats = { ...testStats, t: undefined };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature.max")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature")).to.be.false;
    });

    it("creates no temperature datapoints when the sensor map is empty", async () => {
      const stats = { ...testStats, t: {} };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.false;
    });

    it("removes an existing temperature datapoint once the sensors are gone on two consecutive polls", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(65);
      const gone = { ...testStats, t: undefined };
      // First sample without sensors: debounced — the state stays as it was.
      await manager.updateSystem(testSystem, gone, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(65);
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.true;
      // Second consecutive sample: the hardware is not there — the datapoint is removed,
      // the per-sensor group (four sensors) goes with the same debounce, and the now
      // empty `temperature` channel does not linger.
      await manager.updateSystem(testSystem, gone, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature.max")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature.sensors")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature")).to.be.false;
      expect(manager.takeChangeCounts().removed).to.equal(6);
    });

    it("keeps a temperature datapoint whose sensors are missing for a single sample only", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, t: undefined }, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, t: { CPU: 50 } }, [], allMetricsConfig());
      // Back to absent: the debounce starts over, nothing is removed on this sample.
      await manager.updateSystem(testSystem, { ...testStats, t: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.true;
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(50);
    });

    it("freezes the temperature datapoints of a system without a reading (down) instead of removing them", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.true;
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(65);
    });

    it("should NOT create temperature when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_temperature: false }));
      expect(adapter.states.has("systems.my_server.temperature.average")).to.be.false;
    });

    it("should round to one decimal place", async () => {
      // Temps: 71, 72, 73 → avg = 72.0
      const stats = { ...testStats, t: { A: 71, B: 72, C: 73 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(72);
    });

    it("should round fractional avg to one decimal", async () => {
      // Temps: 71, 72, 74 → avg = 72.333... → 72.3
      const stats = { ...testStats, t: { A: 71, B: 72, C: 74 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(72.3);
    });

    it("should set correct role and unit", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.temperature.average");
      expect(obj?.common.role).to.equal("value.temperature");
      expect(obj?.common.unit).to.equal("\u00b0C");
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — temperature details
  // -----------------------------------------------------------------------

  describe("updateSystem — temperature details", () => {
    it("should create per-sensor states under temperatures channel", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.temperature.sensors")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.temperature.sensors.core_0")?.val).to.equal(65);
      expect(adapter.states.get("systems.my_server.temperature.sensors.core_1")?.val).to.equal(70);
      expect(adapter.states.get("systems.my_server.temperature.sensors.core_2")?.val).to.equal(60);
      expect(adapter.states.get("systems.my_server.temperature.sensors.ssd")?.val).to.equal(45);
    });

    it("should NOT create temperature details when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_temperatureDetails: false }));
      expect(adapter.objects.has("systems.my_server.temperature.sensors")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — battery
  // -----------------------------------------------------------------------

  describe("updateSystem — battery", () => {
    it("should create battery states from stats (state 3 = charging → true)", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.percent")?.val).to.equal(85);
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.true;
    });

    it("reports charging=false while discharging (state 4) — not just any non-zero state", async () => {
      const onBattery = { ...testStats, bat: [60, 4] as [number, number] };
      await manager.updateSystem(testSystem, onBattery, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.percent")?.val).to.equal(60);
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.false;
    });

    it("reports charging=false when full (state 2)", async () => {
      const full = { ...testStats, bat: [100, 2] as [number, number] };
      await manager.updateSystem(testSystem, full, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.false;
    });

    it("should fallback to system.info.bat when stats have no bat", async () => {
      const sysWithBat = { ...testSystem, info: { ...testSystem.info, bat: [50, 0] as [number, number] } };
      const statsNoBat = { ...testStats, bat: undefined };
      await manager.updateSystem(sysWithBat, statsNoBat, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.percent")?.val).to.equal(50);
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.false;
    });

    it("creates no battery datapoints on a machine without a battery (bat absent)", async () => {
      const sysNoBat = { ...testSystem, info: {} };
      const statsNoBat = { ...testStats, bat: undefined };
      await manager.updateSystem(sysNoBat, statsNoBat, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.battery.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery.charging")).to.be.false;
    });

    it("still creates the battery datapoints from the systems record when the stats lack bat", async () => {
      const sysWithBat = { ...testSystem, info: { ...testSystem.info, bat: [40, 4] as [number, number] } };
      await manager.updateSystem(sysWithBat, { ...testStats, bat: undefined }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.percent")?.val).to.equal(40);
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.false;
    });

    it("removes existing battery datapoints once the battery is gone on two consecutive polls", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const sysNoBat = { ...testSystem, info: {} };
      const statsNoBat = { ...testStats, bat: undefined };
      await manager.updateSystem(sysNoBat, statsNoBat, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.battery.percent")).to.be.true;
      await manager.updateSystem(sysNoBat, statsNoBat, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.battery.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery.charging")).to.be.false;
      // …and the now empty battery channel goes with them (no per-battery group here).
      expect(adapter.objects.has("systems.my_server.battery")).to.be.false;
    });

    it("should NOT create battery states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_battery: false }));
      expect(adapter.states.has("systems.my_server.battery.percent")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — ZFS pools (v0.15.0, Beszel 0.19.0)
  describe("updateSystem — ZFS pools (v0.15.0, Beszel 0.19.0)", () => {
    // Shape as the Hub stores it (system_stats.stats.z, beszel v0.19.0 system.go ZfsPool):
    // GiB capacities, bytes/s throughput (omitzero → absent when idle), zpool health word.
    const zfsStats: SystemStats = {
      ...testStats,
      z: {
        tank: { d: 7452, du: 3100.25, rb: 5242880, wb: 1048576, h: "ONLINE" },
        "backup pool": { d: 1863, du: 1700, h: "DEGRADED" },
      },
    };

    it("creates one channel per pool with usage, throughput and health", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.zfs")?.type).to.equal("channel");
      expect(adapter.objects.get("systems.my_server.zfs.tank")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.zfs.tank.disk_total")?.val).to.equal(7452);
      expect(adapter.states.get("systems.my_server.zfs.tank.disk_used")?.val).to.equal(3100.25);
      expect(adapter.states.get("systems.my_server.zfs.tank.disk_percent")?.val).to.equal(42);
      expect(adapter.states.get("systems.my_server.zfs.tank.read_speed")?.val).to.equal(5);
      expect(adapter.states.get("systems.my_server.zfs.tank.write_speed")?.val).to.equal(1);
      expect(adapter.states.get("systems.my_server.zfs.tank.health")?.val).to.equal("ONLINE");
      expect(adapter.objects.get("systems.my_server.zfs.tank.read_speed")?.common.unit).to.equal("MB/s");
      expect(adapter.objects.get("systems.my_server.zfs.tank.disk_total")?.common.unit).to.equal("GB");
    });

    it("keeps the pool name from zpool as the channel name and marks it API-named", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig());
      const ch = adapter.objects.get("systems.my_server.zfs.backup_pool");
      expect(ch?.common.name).to.equal("backup pool");
      expect(ch?.native).to.deep.equal({ nameSource: "api" });
    });

    it("reads an idle pool as 0 MB/s (the Hub omits zero throughput) and passes DEGRADED through", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.zfs.backup_pool.read_speed")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.zfs.backup_pool.write_speed")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.zfs.backup_pool.health")?.val).to.equal("DEGRADED");
      expect(adapter.states.get("systems.my_server.zfs.backup_pool.disk_percent")?.val).to.equal(91);
    });

    it("gives the health state zpool's words as a states hint with role info.status", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig());
      const common = adapter.objects.get("systems.my_server.zfs.tank.health")?.common;
      expect(common?.role).to.equal("info.status");
      expect(common?.type).to.equal("string");
      // v0.16.0: the LABEL is translated (the mock answers with the key); the KEY stays
      // zpool's own word, which is what the state carries.
      expect((common as { states?: Record<string, string> } | undefined)?.states?.DEGRADED).to.equal("zfsDegraded");
    });

    it("does not create the group when the toggle is off", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig({ metrics_zfs: false }));
      expect(adapter.objects.has("systems.my_server.zfs")).to.be.false;
    });

    it("creates nothing on an older Beszel that never sends pools", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.zfs")).to.be.false;
    });

    it("prunes a pool that disappeared while another remains", async () => {
      await manager.updateSystem(testSystem, zfsStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.zfs.backup_pool")).to.be.true;
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, { ...zfsStats, z: { tank: zfsStats.z!.tank } }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.zfs.backup_pool")).to.be.true;
      await manager.updateSystem(testSystem, { ...zfsStats, z: { tank: zfsStats.z!.tank } }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.zfs.backup_pool")).to.be.false;
      expect(adapter.objects.has("systems.my_server.zfs.tank")).to.be.true;
    });
  });

  describe("updateSystem — Beszel 0.19.0 disk additions (v0.15.0)", () => {
    it("creates cumulative disk totals in GB from the device counters when the Hub sends them", async () => {
      await manager.updateSystem(
        testSystem,
        { ...testStats, diot: [53687091200, 10737418240] },
        [],
        allMetricsConfig({ metrics_diskIo: true }),
      );
      expect(adapter.states.get("systems.my_server.disk.total_read")?.val).to.equal(50);
      expect(adapter.states.get("systems.my_server.disk.total_write")?.val).to.equal(10);
      expect(adapter.objects.get("systems.my_server.disk.total_read")?.common.unit).to.equal("GB");
    });

    it("creates no totals on an older Beszel (field absent)", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_diskIo: true }));
      expect(adapter.states.has("systems.my_server.disk.total_read")).to.be.false;
      expect(adapter.states.has("systems.my_server.disk.total_write")).to.be.false;
    });

    it("adds per-filesystem totals only when the Hub sends the counters", async () => {
      const efs = { data: { d: 100, du: 50, r: 1, w: 2, tr: 3221225472, tw: 1073741824 } };
      await manager.updateSystem(testSystem, { ...testStats, efs }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.data.total_read")?.val).to.equal(3);
      expect(adapter.states.get("systems.my_server.filesystems.data.total_write")?.val).to.equal(1);
      const older = { old: { d: 100, du: 50, r: 1, w: 2 } };
      await manager.updateSystem(testSystem, { ...testStats, efs: older }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.filesystems.old.total_read")).to.be.false;
    });

    it("shows the root disk's custom name when the agent reports one", async () => {
      const system = { ...testSystem, info: { ...testSystem.info, rdn: "nvme0n1" } };
      await manager.updateSystem(system, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.disk.name")?.val).to.equal("nvme0n1");
      expect(adapter.objects.get("systems.my_server.disk.name")?.common.role).to.equal("text");
    });

    it("creates no name state when the agent has no custom root disk name", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.disk.name")).to.be.false;
    });
  });

  // updateSystem — fan speeds (v0.11.0, Beszel 0.18.8)
  // -----------------------------------------------------------------------

  describe("updateSystem — fan speeds (v0.11.0)", () => {
    // Keys as the agent builds them: `<chip>_<label-or-fanN>`, label may contain
    // spaces (beszel v0.18.8 agent/fans.go discoverHwmonFans).
    const fanStats: SystemStats = {
      ...testStats,
      f: { "nct6798_CPU Fan": 1250, nct6798_fan2: 800, coretemp_pump: 2100 },
    };

    it("creates a fans channel with one state per fan, in rpm", async () => {
      await manager.updateSystem(testSystem, fanStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.fans")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.fans.nct6798_cpu_fan")?.val).to.equal(1250);
      expect(adapter.states.get("systems.my_server.fans.nct6798_fan2")?.val).to.equal(800);
      expect(adapter.states.get("systems.my_server.fans.coretemp_pump")?.val).to.equal(2100);
      const common = adapter.objects.get("systems.my_server.fans.nct6798_cpu_fan")?.common;
      expect(common?.unit).to.equal("rpm");
      expect(common?.type).to.equal("number");
      expect(common?.write).to.be.false;
    });

    it("keeps the agent's fan label as the display name", async () => {
      await manager.updateSystem(testSystem, fanStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.fans.nct6798_cpu_fan")?.common.name).to.equal("nct6798_CPU Fan");
    });

    it("keeps a 0 rpm reading — a stopped fan is data, not a missing value", async () => {
      await manager.updateSystem(testSystem, { ...testStats, f: { case_fan: 0 } }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.fans.case_fan")?.val).to.equal(0);
    });

    it("does not create fan states when the toggle is off", async () => {
      await manager.updateSystem(testSystem, fanStats, [], allMetricsConfig({ metrics_fans: false }));
      expect(adapter.objects.has("systems.my_server.fans")).to.be.false;
    });

    it("creates nothing on an older Beszel that never sends the field", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.fans")).to.be.false;
    });

    it("prunes a fan that disappeared while others remain — on the second poll without it", async () => {
      await manager.updateSystem(testSystem, fanStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.fans.coretemp_pump")).to.be.true;
      await manager.updateSystem(testSystem, { ...testStats, f: { "nct6798_CPU Fan": 1300 } }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.fans.coretemp_pump"), "one missing sample keeps it").to.be.true;
      await manager.updateSystem(testSystem, { ...testStats, f: { "nct6798_CPU Fan": 1300 } }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.fans.coretemp_pump")).to.be.false;
      expect(adapter.states.get("systems.my_server.fans.nct6798_cpu_fan")?.val).to.equal(1300);
    });

    it("H2: all fans vanishing is debounced — pruned only on the second empty poll", async () => {
      await manager.updateSystem(testSystem, fanStats, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, f: {} }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.fans.nct6798_cpu_fan")).to.be.true; // debounced
      await manager.updateSystem(testSystem, { ...testStats, f: {} }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.fans.nct6798_cpu_fan")).to.be.false; // pruned
      expect(adapter.objects.has("systems.my_server.fans")).to.be.false; // empty parent gone too
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — per-battery charge (v0.11.0, Beszel 0.18.8)
  // -----------------------------------------------------------------------

  describe("updateSystem — per-battery charge (v0.11.0)", () => {
    const multiBat: SystemStats = { ...testStats, bats: { BAT0: 85, BAT1: 42 } };

    it("creates one percent state per battery under the battery channel", async () => {
      await manager.updateSystem(testSystem, multiBat, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.battery.batteries")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.battery.batteries.bat0")?.val).to.equal(85);
      expect(adapter.states.get("systems.my_server.battery.batteries.bat1")?.val).to.equal(42);
      const common = adapter.objects.get("systems.my_server.battery.batteries.bat0")?.common;
      expect(common?.unit).to.equal("%");
      expect(common?.role).to.equal("value.battery");
    });

    it("keeps the aggregate battery states alongside the per-battery ones", async () => {
      await manager.updateSystem(testSystem, multiBat, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.percent")?.val).to.equal(85);
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.true;
    });

    it("also creates the state for a SINGLE battery — no threshold that would delete it later", async () => {
      await manager.updateSystem(testSystem, { ...testStats, bats: { BAT0: 90 } }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.batteries.bat0")?.val).to.equal(90);
    });

    it("does not create per-battery states when the battery toggle is off", async () => {
      await manager.updateSystem(testSystem, multiBat, [], allMetricsConfig({ metrics_battery: false }));
      expect(adapter.objects.has("systems.my_server.battery.batteries")).to.be.false;
    });

    it("creates nothing on an older Beszel that never sends the field", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.battery.batteries")).to.be.false;
    });

    it("clamps an out-of-range percentage", async () => {
      await manager.updateSystem(testSystem, { ...testStats, bats: { BAT0: 140 } }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.batteries.bat0")?.val).to.equal(100);
    });

    it("prunes a battery that was removed while another remains", async () => {
      await manager.updateSystem(testSystem, multiBat, [], allMetricsConfig());
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, { ...testStats, bats: { BAT0: 80 } }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.battery.batteries.bat1")).to.be.true;
      await manager.updateSystem(testSystem, { ...testStats, bats: { BAT0: 80 } }, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.battery.batteries.bat1")).to.be.false;
      expect(adapter.states.get("systems.my_server.battery.batteries.bat0")?.val).to.equal(80);
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — GPU
  // -----------------------------------------------------------------------

  describe("updateSystem — GPU", () => {
    it("should create GPU channel and states", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.gpu")?.type).to.equal("channel");
      expect(adapter.objects.get("systems.my_server.gpu.gpu0")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.gpu.gpu0.usage")?.val).to.equal(80);
      expect(adapter.states.get("systems.my_server.gpu.gpu0.memory_used")?.val).to.equal(8704);
      expect(adapter.states.get("systems.my_server.gpu.gpu0.memory_total")?.val).to.equal(24576);
      expect(adapter.states.get("systems.my_server.gpu.gpu0.power")?.val).to.equal(350);
    });

    // `p` is `omitzero` from Hub 0.21.1 on; 0.19.0 to 0.21.0 sent the 0.
    describe.each([
      ["left out", {}],
      ["sent as 0", { p: 0 }],
    ])("a GPU power %s", (_how, power) => {
      const id = "systems.my_server.gpu.gpu0.power";
      const gpu = (p: object): SystemStats => ({ ...testStats, g: { gpu0: { n: "Apple M4", u: 0, ...p } } });

      it("creates no datapoint for a card that never reported any, until the first power above 0", async () => {
        await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
        await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
        expect(adapter.objects.has(id)).to.be.false;
        await manager.updateSystem(testSystem, gpu({ p: 0.5 }), [], allMetricsConfig());
        expect(adapter.states.get(id)?.val).to.equal(0.5);
      });

      it("reads 0 W on a card that reported a power before, and the datapoint stays", async () => {
        await manager.updateSystem(testSystem, gpu({ p: 12 }), [], allMetricsConfig());
        for (let poll = 0; poll < 3; poll++) {
          await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
          expect(adapter.states.get(id)?.val).to.equal(0);
        }
      });

      it("reads 0 W after a restart too", async () => {
        await manager.updateSystem(testSystem, gpu({ p: 12 }), [], allMetricsConfig());
        manager = await restartedOn(adapter);
        await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
        expect(adapter.states.get(id)?.val).to.equal(0);
      });

      it("keeps an empty datapoint of an older version empty until the first power above 0", async () => {
        // 0.19.0 created one for every card, and a Hub from 0.21.1 on left it without a value.
        await manager.updateSystem(testSystem, gpu({ p: 12 }), [], allMetricsConfig());
        adapter.states.set(id, { val: null, ack: true });
        manager = await restartedOn(adapter);
        for (let poll = 0; poll < 3; poll++) {
          await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
          expect(adapter.states.get(id)?.val).to.equal(null);
        }
        await manager.updateSystem(testSystem, gpu({ p: 0.5 }), [], allMetricsConfig());
        await manager.updateSystem(testSystem, gpu(power), [], allMetricsConfig());
        expect(adapter.states.get(id)?.val).to.equal(0);
      });
    });

    it("labels GPU memory in MB (agent reports MB, not GB)", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.memory_used")?.common.unit).to.equal("MB");
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.memory_total")?.common.unit).to.equal("MB");
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.power")?.common.unit).to.equal("W");
    });

    it("should NOT create GPU states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_gpu: false }));
      expect(adapter.objects.has("systems.my_server.gpu")).to.be.false;
    });
    // (An empty gpu map is covered by "does not create GPU channel when stats.g
    // is empty" further down — that one also asserts the CHANNEL stays absent,
    // which this weaker state-only variant did not.)
  });

  // -----------------------------------------------------------------------
  // v0.6.0 — peaks, disk-IO, per-core, per-interface, GPU details
  // -----------------------------------------------------------------------

  describe("updateSystem — v0.6.0 disk-IO scalars", () => {
    const statsV2: SystemStats = {
      ...testStats,
      dios: [10, 20, 35.5, 1.2, 2.4, 50],
    };
    const v2cfg = (extra: Partial<AdapterConfig> = {}): AdapterConfig =>
      allMetricsConfig({
        metrics_diskIo: true,
        ...extra,
      });

    it("creates disk I/O load states from dios (utilization + wait times)", async () => {
      await manager.updateSystem(testSystem, statsV2, [], v2cfg());
      expect(adapter.states.get("systems.my_server.disk.io_util")?.val).to.equal(35.5);
      expect(adapter.states.get("systems.my_server.disk.io_await_read")?.val).to.equal(1.2);
      expect(adapter.states.get("systems.my_server.disk.io_await_write")?.val).to.equal(2.4);
    });

    it("never creates the peak datapoints — the Hub only computes them for the 10m+ aggregates", async () => {
      // A 1m record cannot carry `cpum`/`mm`/`drm`/… (they are `cbor:"-"` and the
      // adapter reads 1m records only); nothing in the registry may produce them.
      await manager.updateSystem(testSystem, statsV2, [], v2cfg());
      for (const id of [
        "cpu.peak",
        "memory.peak",
        "disk.read_peak",
        "disk.write_peak",
        "network.sent_peak",
        "network.recv_peak",
      ]) {
        expect(adapter.objects.has(`systems.my_server.${id}`), id).to.be.false;
      }
    });

    it("does NOT create io states when the toggle is off", async () => {
      await manager.updateSystem(testSystem, statsV2, [], allMetricsConfig({ metrics_diskIo: false }));
      expect(adapter.states.has("systems.my_server.disk.io_util")).to.be.false;
    });

    it("does NOT create io states on an older Beszel that omits the fields", async () => {
      // testStats has no dios → available() gate skips them
      await manager.updateSystem(testSystem, testStats, [], v2cfg());
      expect(adapter.states.has("systems.my_server.disk.io_util")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // Metric dependency gating (category off → detail off) — v0.6.0
  // -----------------------------------------------------------------------

  describe("updateSystem — detail toggles inherit their category base", () => {
    const statsV2: SystemStats = { ...testStats, dios: [10, 20, 35.5, 1.2, 2.4, 50] };

    it("does NOT create a detail state when its category base is off (cpu off, cpuBreakdown on)", async () => {
      await manager.updateSystem(
        testSystem,
        statsV2,
        [],
        allMetricsConfig({ metrics_cpu: false, metrics_cpuBreakdown: true }),
      );
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.false;
    });

    it("does NOT create per-core states when cpu base is off", async () => {
      const stats = { ...statsV2, cpus: [10, 20] };
      await manager.updateSystem(
        testSystem,
        stats,
        [],
        allMetricsConfig({ metrics_cpu: false, metrics_cpuCores: true }),
      );
      expect(adapter.objects.has("systems.my_server.cpu.cores")).to.be.false;
    });

    it("does NOT create disk I/O states when disk base is off", async () => {
      await manager.updateSystem(
        testSystem,
        statsV2,
        [],
        allMetricsConfig({ metrics_disk: false, metrics_diskIo: true }),
      );
      expect(adapter.states.has("systems.my_server.disk.io_util")).to.be.false;
    });

    it("couples load average to the CPU base (cpu off → no load states)", async () => {
      await manager.updateSystem(
        testSystem,
        statsV2,
        [],
        allMetricsConfig({ metrics_cpu: false, metrics_loadAvg: true }),
      );
      expect(adapter.states.has("systems.my_server.cpu.load_1m")).to.be.false;
    });

    it("couples disk speed to the disk base (disk off → no read/write states)", async () => {
      await manager.updateSystem(
        testSystem,
        statsV2,
        [],
        allMetricsConfig({ metrics_disk: false, metrics_diskSpeed: true }),
      );
      expect(adapter.states.has("systems.my_server.disk.read")).to.be.false;
      expect(adapter.states.has("systems.my_server.disk.write")).to.be.false;
    });

    it("still creates the detail when the category base is on", async () => {
      await manager.updateSystem(
        testSystem,
        statsV2,
        [],
        allMetricsConfig({ metrics_cpu: true, metrics_cpuBreakdown: true }),
      );
      expect(adapter.states.get("systems.my_server.cpu.user")?.val).to.equal(30);
    });

    it("cleanupMetrics prunes a detail state when its category base is off", async () => {
      // Create cpu.user first (cpu on + cpuBreakdown on)
      await manager.updateSystem(testSystem, statsV2, [], allMetricsConfig({ metrics_cpuBreakdown: true }));
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.true;
      // Now the user disables the whole CPU category but leaves cpuBreakdown checked
      await manager.cleanupMetrics("my_server", allMetricsConfig({ metrics_cpu: false, metrics_cpuBreakdown: true }));
      expect(adapter.states.has("systems.my_server.cpu.user")).to.be.false;
    });
  });

  describe("updateSystem — per-core CPU (v0.6.0)", () => {
    it("creates one state per core under cpu.cores", async () => {
      const stats = { ...testStats, cpus: [12, 34, 56, 78] };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_cpuCores: true }));
      expect(adapter.objects.get("systems.my_server.cpu.cores")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.cpu.cores.core0")?.val).to.equal(12);
      expect(adapter.states.get("systems.my_server.cpu.cores.core3")?.val).to.equal(78);
    });

    it("does NOT create per-core states when disabled", async () => {
      const stats = { ...testStats, cpus: [12, 34] };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_cpuCores: false }));
      expect(adapter.objects.has("systems.my_server.cpu.cores")).to.be.false;
    });
  });

  describe("updateSystem — per-interface network (v0.6.0)", () => {
    it("creates up/down/total states per interface, normalized to MB/s + GB (US7)", async () => {
      // Raw bytes (ni = [4]uint64) → MiB/GiB: 10 MiB/s up, 5 MiB/s down, 2 GiB + 3 GiB totals.
      const stats = {
        ...testStats,
        ni: {
          eth0: [10 * 1024 * 1024, 5 * 1024 * 1024, 2 * 1024 ** 3, 3 * 1024 ** 3] as [number, number, number, number],
        },
      };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_networkInterfaces: true }));
      expect(adapter.objects.get("systems.my_server.network.interfaces.eth0")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.network.interfaces.eth0.up")?.val).to.equal(10);
      expect(adapter.states.get("systems.my_server.network.interfaces.eth0.down")?.val).to.equal(5);
      expect(adapter.states.get("systems.my_server.network.interfaces.eth0.total_up")?.val).to.equal(2);
      expect(adapter.states.get("systems.my_server.network.interfaces.eth0.total_down")?.val).to.equal(3);
      expect(adapter.objects.get("systems.my_server.network.interfaces.eth0.up")?.common.unit).to.equal("MB/s");
      expect(adapter.objects.get("systems.my_server.network.interfaces.eth0.total_up")?.common.unit).to.equal("GB");
    });

    it("does NOT create interface states when disabled", async () => {
      const stats = { ...testStats, ni: { eth0: [10, 20, 1000, 2000] as [number, number, number, number] } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_networkInterfaces: false }));
      expect(adapter.objects.has("systems.my_server.network.interfaces")).to.be.false;
    });
  });

  describe("updateSystem — GPU details (v0.6.0)", () => {
    it("creates package power + per-engine states when enabled", async () => {
      const stats = {
        ...testStats,
        g: { gpu0: { n: "Intel Arc", u: 30, pp: 18.5, e: { render: 40, video: 5 } } },
      };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.states.get("systems.my_server.gpu.gpu0.power_package")?.val).to.equal(18.5);
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.engines")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.gpu.gpu0.engines.render")?.val).to.equal(40);
      expect(adapter.states.get("systems.my_server.gpu.gpu0.engines.video")?.val).to.equal(5);
    });

    it("does NOT create GPU detail states when the detail toggle is off", async () => {
      const stats = {
        ...testStats,
        g: { gpu0: { n: "Intel Arc", u: 30, pp: 18.5, e: { render: 40 } } },
      };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpuDetails: false }));
      expect(adapter.states.has("systems.my_server.gpu.gpu0.power_package")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.engines")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — temperature max (F7 v0.6.0)
  // -----------------------------------------------------------------------

  describe("updateSystem — temperature max (F7)", () => {
    it("creates the hottest-sensor state alongside the average", async () => {
      // testStats.t = Core0=65, Core1=70, Core2=60, SSD=45 → max 70
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.max")?.val).to.equal(70);
    });

    it("rounds the max to one decimal", async () => {
      const stats = { ...testStats, t: { A: 71.25, B: 50 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.max")?.val).to.equal(71.3);
    });

    it("creates no max datapoint when there are no temperatures", async () => {
      const stats = { ...testStats, t: {} };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.max")).to.be.false;
    });

    it("is gated on the temperature toggle", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_temperature: false }));
      expect(adapter.states.has("systems.my_server.temperature.max")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — system info / hardware (F2 v0.6.0)
  // -----------------------------------------------------------------------

  describe("updateSystem — system info hardware (F2)", () => {
    const sysWithDetails: BeszelSystem = {
      ...testSystem,
      details: {
        hostname: "server-a",
        os: 1,
        os_name: "macOS 14.1",
        kernel: "23.1.0",
        cpu: "Apple M2",
        arch: "arm64",
        cores: 8,
        threads: 8,
        podman: false,
      },
    };

    it("creates hardware states from system.details when System info is enabled", async () => {
      await manager.updateSystem(sysWithDetails, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.hostname")?.val).to.equal("server-a");
      expect(adapter.states.get("systems.my_server.info.os")?.val).to.equal("macOS"); // enum 1 → label
      expect(adapter.states.get("systems.my_server.info.os_name")?.val).to.equal("macOS 14.1");
      expect(adapter.states.get("systems.my_server.info.kernel")?.val).to.equal("23.1.0");
      expect(adapter.states.get("systems.my_server.info.cpu_model")?.val).to.equal("Apple M2");
      expect(adapter.states.get("systems.my_server.info.arch")?.val).to.equal("arm64");
      expect(adapter.states.get("systems.my_server.info.cores")?.val).to.equal(8);
      expect(adapter.states.get("systems.my_server.info.threads")?.val).to.equal(8);
      expect(adapter.states.get("systems.my_server.info.podman")?.val).to.equal(false);
    });

    it("maps the OS enum to a readable label", async () => {
      for (const [os, label] of [
        [0, "Linux"],
        [1, "macOS"],
        [2, "Windows"],
        [3, "FreeBSD"],
        [4, "OpenBSD"],
      ] as Array<[number, string]>) {
        const a = createMockAdapter();
        const m = managerOf(a);
        const sys = { ...testSystem, details: { os } };
        await m.updateSystem(sys, undefined, [], allMetricsConfig());
        expect(a.states.get("systems.my_server.info.os")?.val).to.equal(label);
      }
    });

    it("creates NO hardware states when details are absent (older Beszel / not fetched)", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.info.hostname")).to.be.false;
      expect(adapter.states.has("systems.my_server.info.cpu_model")).to.be.false;
      // agent_version (from info.v, not details) is still created
      expect(adapter.states.get("systems.my_server.info.agent_version")?.val).to.equal("0.8.0");
    });

    it("creates only the fields present in details", async () => {
      const sys = { ...testSystem, details: { hostname: "partial", cores: 4 } };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.hostname")?.val).to.equal("partial");
      expect(adapter.states.get("systems.my_server.info.cores")?.val).to.equal(4);
      expect(adapter.states.has("systems.my_server.info.kernel")).to.be.false;
      expect(adapter.states.has("systems.my_server.info.arch")).to.be.false;
    });

    it("creates NO hardware states when System info is disabled", async () => {
      await manager.updateSystem(sysWithDetails, undefined, [], allMetricsConfig({ metrics_agentVersion: false }));
      expect(adapter.states.has("systems.my_server.info.hostname")).to.be.false;
      expect(adapter.states.has("systems.my_server.info.cpu_model")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — extra filesystems
  // -----------------------------------------------------------------------

  describe("updateSystem — extra filesystems", () => {
    it("should create filesystem channel and states", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.filesystems")?.type).to.equal("channel");
      expect(adapter.objects.get("systems.my_server.filesystems.data")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.filesystems.data.disk_used")?.val).to.equal(400);
      expect(adapter.states.get("systems.my_server.filesystems.data.disk_total")?.val).to.equal(1000);
      // percent = 400/1000 * 100 = 40
      expect(adapter.states.get("systems.my_server.filesystems.data.disk_percent")?.val).to.equal(40);
      expect(adapter.states.get("systems.my_server.filesystems.data.read_speed")?.val).to.equal(100);
      expect(adapter.states.get("systems.my_server.filesystems.data.write_speed")?.val).to.equal(50);
    });

    it("reads the byte rates a Hub >= 0.21.1 sends beside zeroed MB/s fields", async () => {
      const stats = { ...testStats, efs: { "/data": { d: 1000, du: 400, r: 0, w: 0, rb: 5 * 1048576, wb: 1048576 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.data.read_speed")?.val).to.equal(5);
      expect(adapter.states.get("systems.my_server.filesystems.data.write_speed")?.val).to.equal(1);
    });

    it("shows 0 for an idle filesystem of a Hub that no longer sends the MB/s fields", async () => {
      const stats = { ...testStats, efs: { "/data": { d: 1000, du: 400, rb: 0, wb: 0 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.data.read_speed")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.filesystems.data.write_speed")?.val).to.equal(0);
    });

    it("keeps the MB/s fields of an old agent whose byte rates are 0", async () => {
      const stats = { ...testStats, efs: { "/data": { d: 1000, du: 400, r: 3, w: 2, rb: 0, wb: 0 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.data.read_speed")?.val).to.equal(3);
      expect(adapter.states.get("systems.my_server.filesystems.data.write_speed")?.val).to.equal(2);
    });

    it("should compute filesystem percent correctly", async () => {
      const stats = { ...testStats, efs: { "/boot": { d: 200, du: 50 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      // 50/200 = 25%
      expect(adapter.states.get("systems.my_server.filesystems.boot.disk_percent")?.val).to.equal(25);
    });

    it("should set null percent when total is zero", async () => {
      const stats = { ...testStats, efs: { "/zero": { d: 0, du: 0 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.zero.disk_percent")?.val).to.be.null;
    });

    it("should NOT create filesystem states when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_extraFs: false }));
      expect(adapter.objects.has("systems.my_server.filesystems")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — containers
  // -----------------------------------------------------------------------

  describe("updateSystem — containers", () => {
    const containers: BeszelContainer[] = [
      {
        id: "c001",
        system: "sys001",
        name: "nginx",
        status: "running",
        health: 2,
        cpu: 5.5,
        memory: 128,
        image: "nginx:latest",
      },
      {
        id: "c002",
        system: "sys001",
        name: "postgres",
        status: "running",
        health: 2,
        cpu: 12.3,
        memory: 512,
        image: "postgres:16",
      },
      {
        id: "c003",
        system: "other_system",
        name: "redis",
        status: "running",
        health: 2,
        cpu: 1.0,
        memory: 32,
        image: "redis:7",
      },
    ];

    it("should create container channel and states for matching system", async () => {
      await manager.updateSystem(testSystem, testStats, containers, allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.containers")?.type).to.equal("channel");
      expect(adapter.objects.get("systems.my_server.containers.nginx")?.type).to.equal("channel");
      expect(adapter.states.get("systems.my_server.containers.nginx.status")?.val).to.equal("running");
      expect(adapter.states.get("systems.my_server.containers.nginx.health")?.val).to.equal("healthy");
      expect(adapter.states.get("systems.my_server.containers.nginx.cpu")?.val).to.equal(5.5);
      expect(adapter.states.get("systems.my_server.containers.nginx.memory")?.val).to.equal(128);
      expect(adapter.states.get("systems.my_server.containers.nginx.image")?.val).to.equal("nginx:latest");
    });

    it("should create states for postgres container too", async () => {
      await manager.updateSystem(testSystem, testStats, containers, allMetricsConfig());
      expect(adapter.states.get("systems.my_server.containers.postgres.cpu")?.val).to.equal(12.3);
      expect(adapter.states.get("systems.my_server.containers.postgres.memory")?.val).to.equal(512);
    });

    it("should NOT create states for containers belonging to other systems", async () => {
      await manager.updateSystem(testSystem, testStats, containers, allMetricsConfig());
      expect(adapter.states.has("systems.my_server.containers.redis")).to.be.false;
    });

    it("should NOT create container channel when disabled", async () => {
      await manager.updateSystem(testSystem, testStats, containers, allMetricsConfig({ metrics_containers: false }));
      expect(adapter.objects.has("systems.my_server.containers")).to.be.false;
    });

    it("F1: removes container channels that disappeared from the host", async () => {
      const two: BeszelContainer[] = [
        {
          id: "c1",
          system: testSystem.id,
          name: "nginx",
          status: "running",
          health: 2,
          cpu: 1,
          memory: 10,
          image: "nginx",
        },
        {
          id: "c2",
          system: testSystem.id,
          name: "postgres",
          status: "running",
          health: 2,
          cpu: 1,
          memory: 10,
          image: "pg",
        },
      ];
      await manager.updateSystem(testSystem, testStats, two, allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
      expect(adapter.objects.has("systems.my_server.containers.postgres")).to.be.true;

      // postgres is removed on the host → only nginx reported next poll (and the one after)
      await manager.updateSystem(testSystem, testStats, two.slice(0, 1), allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.postgres"), "one missing sample keeps it").to.be.true;
      await manager.updateSystem(testSystem, testStats, two.slice(0, 1), allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
      expect(adapter.objects.has("systems.my_server.containers.postgres")).to.be.false;
      expect(adapter.states.has("systems.my_server.containers.postgres.cpu")).to.be.false;
    });

    it("H2: removes container channels only after the system drops to zero for two consecutive polls", async () => {
      const one: BeszelContainer[] = [
        {
          id: "c1",
          system: testSystem.id,
          name: "nginx",
          status: "running",
          health: 2,
          cpu: 1,
          memory: 10,
          image: "nginx",
        },
      ];
      await manager.updateSystem(testSystem, testStats, one, allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;

      // First empty poll → debounced: a single transient empty getContainers() must not wipe.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;

      // Second consecutive empty poll → confirmed removal.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.false;
    });

    it("F1: a container fetch FAILURE (containersAvailable=false) never deletes existing states", async () => {
      const one: BeszelContainer[] = [
        {
          id: "c1",
          system: testSystem.id,
          name: "nginx",
          status: "running",
          health: 2,
          cpu: 1,
          memory: 10,
          image: "nginx",
        },
      ];
      // Containers fetched fine → nginx state exists.
      await manager.updateSystem(testSystem, testStats, one, allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;

      // Two consecutive polls where the container fetch FAILED (e.g. persistent
      // 403): the poll passes containersAvailable=false + an empty list. Unlike a
      // genuine empty result (H2 above), a failure must NEVER prune — the states
      // freeze, not delete. This is the failure-vs-empty distinction (F1).
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig(), false);
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig(), false);
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
      expect(adapter.states.get("systems.my_server.containers.nginx.status")?.val).to.equal("running");
    });

    it("should map health codes to labels", async () => {
      const healthTests: BeszelContainer[] = [
        { id: "h0", system: "sys001", name: "h_none", status: "exited", health: 0, cpu: 0, memory: 0, image: "test" },
        {
          id: "h1",
          system: "sys001",
          name: "h_starting",
          status: "running",
          health: 1,
          cpu: 0,
          memory: 0,
          image: "test",
        },
        {
          id: "h2",
          system: "sys001",
          name: "h_healthy",
          status: "running",
          health: 2,
          cpu: 0,
          memory: 0,
          image: "test",
        },
        {
          id: "h3",
          system: "sys001",
          name: "h_unhealthy",
          status: "running",
          health: 3,
          cpu: 0,
          memory: 0,
          image: "test",
        },
      ];
      await manager.updateSystem(testSystem, testStats, healthTests, allMetricsConfig());
      expect(adapter.states.get("systems.my_server.containers.h_none.health")?.val).to.equal("none");
      expect(adapter.states.get("systems.my_server.containers.h_starting.health")?.val).to.equal("starting");
      expect(adapter.states.get("systems.my_server.containers.h_healthy.health")?.val).to.equal("healthy");
      expect(adapter.states.get("systems.my_server.containers.h_unhealthy.health")?.val).to.equal("unhealthy");
    });

    it("should handle unknown health code", async () => {
      const unknownHealth: BeszelContainer[] = [
        {
          id: "h9",
          system: "sys001",
          name: "h_unknown",
          status: "running",
          health: 9,
          cpu: 0,
          memory: 0,
          image: "test",
        },
      ];
      await manager.updateSystem(testSystem, testStats, unknownHealth, allMetricsConfig());
      expect(adapter.states.get("systems.my_server.containers.h_unknown.health")?.val).to.equal("unknown");
    });

    it("SM7: floors a fractional health value instead of yielding 'unknown'", async () => {
      // API drift could send 2.5; healthLabels[2.5] is undefined, so without the
      // floor a healthy container would report "unknown" (audit 2026-08-22 — the
      // floor was unguarded).
      const fractional: BeszelContainer[] = [
        { id: "f1", system: "sys001", name: "frac", status: "running", health: 2.5, cpu: 0, memory: 0, image: "t" },
      ];
      await manager.updateSystem(testSystem, testStats, fractional, allMetricsConfig());
      expect(adapter.states.get("systems.my_server.containers.frac.health")?.val).to.equal("healthy");
    });

    it("should not create containers channel when system has no containers", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      // The containers channel should not be created if no containers match
      expect(adapter.states.has("systems.my_server.containers.nginx.status")).to.be.false;
    });

    it("v0.6.0: creates a network state when the container reports net (bytes/s)", async () => {
      const withNet: BeszelContainer[] = [
        {
          id: "c1",
          system: "sys001",
          name: "nginx",
          status: "running",
          health: 2,
          cpu: 1,
          memory: 10,
          image: "nginx",
          net: 123456,
        },
      ];
      await manager.updateSystem(testSystem, testStats, withNet, allMetricsConfig());
      expect(adapter.states.get("systems.my_server.containers.nginx.network")?.val).to.equal(123456);
      expect(adapter.objects.get("systems.my_server.containers.nginx.network")?.common.unit).to.equal("B/s");
    });

    it("v0.6.0: creates NO network state when the container omits net (older Hub)", async () => {
      const noNet: BeszelContainer[] = [
        { id: "c1", system: "sys001", name: "nginx", status: "running", health: 2, cpu: 1, memory: 10, image: "nginx" },
      ];
      await manager.updateSystem(testSystem, testStats, noNet, allMetricsConfig());
      expect(adapter.states.has("systems.my_server.containers.nginx.network")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // H2 — drop-to-zero prune debounce (dynamic groups)
  // -----------------------------------------------------------------------

  describe("updateSystem — the container update flag (Beszel 0.20.0)", () => {
    it("writes update_available with its role and description when the Hub carries the column", async () => {
      const cfg = allMetricsConfig({ metrics_containers: true });
      const withFlag: BeszelContainer[] = [
        { ...testContainers[0], updatable: true },
        { ...testContainers[0], id: "c2", name: "postgres", image: "postgres:16", updatable: false },
      ];
      await manager.updateSystem(testSystem, testStats, withFlag, cfg);
      const base = "systems.my_server.containers";
      expect(adapter.states.get(`${base}.nginx.update_available`)?.val).to.equal(true);
      expect(adapter.states.get(`${base}.postgres.update_available`)?.val).to.equal(false);
      const obj = adapter.objects.get(`${base}.nginx.update_available`);
      expect(obj?.common.role).to.equal("indicator");
      expect(obj?.common.type).to.equal("boolean");
      expect(obj?.common.desc).to.not.equal(undefined);
    });

    it("creates no update flag on a Hub before 0.20.0", async () => {
      const cfg = allMetricsConfig({ metrics_containers: true });
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      const ids = [...adapter.objects.keys()].filter(id => id.endsWith(".update_available"));
      expect(ids).to.deep.equal([]);
    });
  });

  describe("updateSystem — a DOWN system keeps its containers (v0.18.0)", () => {
    it("does not prune the containers of a system without a reading, even from a successful empty list", async () => {
      // The Hub deletes container rows 10 minutes after the last agent sample, so a
      // down system answers with a SUCCESSFUL empty list — a freeze case, not a prune.
      const cfg = allMetricsConfig({ metrics_containers: true });
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
      const down = { ...testSystem, status: "down" as const };
      await manager.updateSystem(down, undefined, [], cfg, true);
      await manager.updateSystem(down, undefined, [], cfg, true);
      await manager.updateSystem(down, undefined, [], cfg, true);
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
      expect(adapter.states.get("systems.my_server.containers.nginx.cpu")?.val).to.equal(testContainers[0].cpu);
    });

    it("a paused system freezes its containers the same way", async () => {
      const cfg = allMetricsConfig({ metrics_containers: true });
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      const paused = { ...testSystem, status: "paused" as const };
      await manager.updateSystem(paused, undefined, [], cfg, true);
      await manager.updateSystem(paused, undefined, [], cfg, true);
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
    });

    it("prunes again once the system is back up and the list is really empty", async () => {
      const cfg = allMetricsConfig({ metrics_containers: true });
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      await manager.updateSystem({ ...testSystem, status: "down" as const }, undefined, [], cfg, true);
      await manager.updateSystem(testSystem, testStats, [], cfg, true);
      await manager.updateSystem(testSystem, testStats, [], cfg, true);
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.false;
    });
  });

  describe("updateSystem — H2 drop-to-zero prune debounce", () => {
    // On the wire the g/efs/t/ni maps are omitempty, so a vanished group arrives
    // as an absent key; an empty `{}` is equivalent for our guard (entries → []).
    it("H2: a GPU that drops to zero is kept for ONE poll, then pruned on the second empty", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;

      // First empty poll → transient guard: a single glitch must NOT wipe the states.
      await manager.updateSystem(testSystem, { ...testStats, g: {} }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;

      // Second consecutive empty poll → confirmed removal, pruned.
      await manager.updateSystem(testSystem, { ...testStats, g: {} }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.false;
      // H2d: the now-empty parent `gpu` channel is removed too (no lingering empty folder).
      expect(adapter.objects.has("systems.my_server.gpu")).to.be.false;
    });

    it("H2: a transient empty GPU response recovers on the next poll without wiping states", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      // One empty poll (transient) …
      await manager.updateSystem(testSystem, { ...testStats, g: {} }, [], allMetricsConfig());
      // … then the GPU is back → never pruned, and the debounce counter resets.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;
    });

    it("H2: an extra filesystem dropping to zero is pruned after two empty polls (not one)", async () => {
      const withFs: SystemStats = { ...testStats, efs: { "/mnt/backup": { d: 100, du: 80, r: 1, w: 2 } } };
      await manager.updateSystem(testSystem, withFs, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.mnt_backup")).to.be.true;

      await manager.updateSystem(testSystem, { ...testStats, efs: {} }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.mnt_backup")).to.be.true; // debounced

      await manager.updateSystem(testSystem, { ...testStats, efs: {} }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.mnt_backup")).to.be.false; // pruned
    });

    it("a datapoint whose meaning is not obvious carries an explanation", async () => {
      // Fleet standard: `common.desc` is a readable sentence, and exactly for the
      // values a user cannot guess — the average is over the three HOTTEST sensors.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.temperature.average")?.common.desc).to.deep.equal({
        en: "descTemperatureAvg",
        de: "descTemperatureAvg_de",
      });
    });

    it("every datapoint inside a dynamic group carries an explanation", () => {
      // The scalar ones cannot lack it: `descKey` is a required field of the registry.
      const mute = (Object.keys(LEAF_COMMONS) as DynamicLeafId[]).filter(id => !leafCommon(id, "0").desc);
      expect(mute).to.deep.equal([]);
    });

    it("the name of every datapoint inside a dynamic group carries the member it is built for", () => {
      // One leaf that drops the member reads "Serial number" next to "Drive sda: Model".
      const nameless = (Object.keys(LEAF_COMMONS) as DynamicLeafId[]).filter(
        id => !(leafCommon(id, "7").name as { en: string }).en.endsWith("[7]"),
      );
      expect(nameless).to.deep.equal([]);
    });

    it("a Windows drive brings no second colon into the names, in no language", async () => {
      const dir = join(__dirname, "../../admin/i18n");
      const texts = readdirSync(dir).map(file => ({
        lang: file.replace(".json", ""),
        text: JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, string>,
      }));
      expect(texts).to.have.length(11);
      const translated = vi.mocked(I18n.getTranslatedObject);
      const mocked = translated.getMockImplementation()!;
      translated.mockImplementation(
        (key, ...args) =>
          Object.fromEntries(
            texts.map(({ lang, text }) => [
              lang,
              args.reduce<string>((t, arg) => t.replace("%s", String(arg)), text[key]),
            ]),
          ) as ReturnType<typeof I18n.getTranslatedObject>,
      );
      try {
        const stats: SystemStats = { ...testStats, efs: { "D:": { d: 1000, du: 400, rb: 1048576, wb: 1048576 } } };
        await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      } finally {
        translated.mockImplementation(mocked);
      }
      const drive = "systems.my_server.filesystems.d";
      expect(adapter.objects.get(drive)?.common.name).to.equal("D:");
      const leaves = [...adapter.objects].filter(([id]) => id.startsWith(`${drive}.`));
      expect(leaves).to.have.length(5);
      for (const [id, { common }] of leaves) {
        const names = Object.entries(common.name as Record<string, string>);
        expect(names).to.have.length(11);
        for (const [lang, name] of names) {
          expect(name, `${id} ${lang}`).to.match(/^[^:\uFF1A]*D ?[:\uFF1A][^:\uFF1A]+$/);
        }
      }
    });

    it("a sensor, a fan, a battery and a GPU engine carry their explanation next to the Hub's name", async () => {
      const stats: SystemStats = {
        ...testStats,
        t: { coretemp: 40 },
        f: { cpu_fan: 900 },
        bats: { BAT0: 50 },
        g: { 0: { n: "iGPU", u: 5, e: { "Render/3D": 5 } } },
      };
      const config = allMetricsConfig({
        metrics_temperatureDetails: true,
        metrics_fans: true,
        metrics_battery: true,
        metrics_gpu: true,
        metrics_gpuDetails: true,
      });
      await manager.updateSystem(testSystem, stats, [], config);
      const named = [...adapter.objects].filter(([id]) =>
        Object.values(HUB_NAMED_LEAVES).some(leaf => leaf.match.test(id.replace("systems.my_server.", ""))),
      );
      expect(named.map(([, obj]) => (obj.common.desc as { en: string }).en).sort()).to.deep.equal([
        "descBatteryOne",
        "descFan",
        "descGpuEngine",
        "descSensor",
      ]);
    });

    it("a sensor of a system without a reading gets its explanation and keeps its name", async () => {
      const id = "systems.my_server.temperature.sensors.coretemp";
      const config = allMetricsConfig({ metrics_temperatureDetails: true });
      await manager.updateSystem(testSystem, { ...testStats, t: { coretemp: 40 } }, [], config);
      delete (adapter.objects.get(id)!.common as { desc?: unknown }).desc;

      const restarted = managerOf(adapter);
      await restarted.snapshotExistingStates();
      await restarted.updateSystem({ ...testSystem, status: "down" }, undefined, [], config);
      expect(adapter.objects.get(id)?.common).to.deep.include({
        name: "coretemp",
        desc: { en: "descSensor", de: "descSensor_de" },
      });
    });

    it("the per-core label is a translation object, not a hard-coded string", async () => {
      await manager.updateSystem(
        testSystem,
        { ...testStats, cpus: [10, 20] },
        [],
        allMetricsConfig({ metrics_cpuCores: true }),
      );
      expect(adapter.objects.get("systems.my_server.cpu.cores.core0")?.common.name).to.deep.equal({
        en: "cpuCore[0]",
        de: "cpuCore[0]_de",
      });
    });

    it("H2b survives a restart: a field that vanished is still reset to null", async () => {
      // The reset used to hang off `createdIds`, which is empty in a fresh process —
      // so after an adapter restart the state kept the last busy value forever
      // (v0.14.0). The startup snapshot is what makes it work across restarts.
      const cfg = allMetricsConfig({ metrics_diskIo: true });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, { ...testStats, dios: [10, 20, 35, 1, 2, 50] }, [], cfg);
      expect(adapter.states.get("systems.my_server.disk.io_util")?.val).to.equal(35);

      // Restart: fresh manager over the same object store, `createdIds` empty.
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem(testSystem, { ...testStats, dios: undefined }, [], cfg);

      expect(adapter.states.get("systems.my_server.disk.io_util")?.val).to.equal(null);
    });

    it("the dynamic groups also get corrected names when the system has no stats", async () => {
      // Same defect one level down: updateDynamicStats only runs with live data, so a
      // system that is down kept the old wording on its container / GPU / interface /
      // filesystem datapoints (v0.14.1).
      const cfg = allMetricsConfig({ metrics_containers: true, metrics_gpu: true });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      // Pretend an older version had created them with different wording.
      for (const id of [...adapter.objects.keys()].filter(k => k.includes(".containers."))) {
        const o = adapter.objects.get(id)!;
        adapter.objects.set(id, { ...o, common: { ...o.common, name: { en: "old wording" } } });
      }

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);

      const statusId = [...adapter.objects.keys()].find(k => /\.containers\.[^.]+\.status$/.test(k));
      expect(statusId, "the test fixture must produce a container status datapoint").to.not.be.undefined;
      expect(adapter.objects.get(statusId!)?.common.name).to.deep.equal({
        en: "containerStatus[nginx]",
        de: "containerStatus[nginx]_de",
      });
    });

    it("the name of a repeated datapoint says which member it belongs to, on both paths", async () => {
      const cfg = allMetricsConfig();
      const base = "systems.my_server";
      const expected: Record<string, string> = {
        "containers.nginx.cpu": "containerCpu[nginx]",
        "network.interfaces.eth0.up": "ifaceUp[eth0]",
        // Two cards of one model share a name, never a number.
        "gpu.gpu0.usage": "gpuUsage[gpu0]",
        "gpu.gpu0.power_package": "gpuPowerPackage[gpu0]",
        "zfs.tank.health": "zfsHealth[tank]",
        // `mirror-0` exists in every mirrored pool.
        "zfs.tank.vdevs.mirror_0.state": "vdevState[tank / mirror-0]",
        "zfs.tank.datasets.tank_media.used": "datasetUsed[tank/media]",
        "smart.dev_sda.temperature": "smartTemp[/dev/sda]",
        "services.ssh_service.cpu": "serviceCpu[ssh.service]",
        "cpu.cores.core1": "cpuCore[1]",
      };
      const shown = (): Record<string, unknown> =>
        Object.fromEntries(
          Object.keys(expected).map(id => [
            id,
            (adapter.objects.get(`${base}.${id}`)?.common.name as { en: string } | undefined)?.en,
          ]),
        );
      await manager.snapshotExistingStates();
      const stats = { ...richStats(), z: { tank: { d: 100, du: 50, h: "ONLINE" } } };
      await manager.updateSystem(testSystem, stats, testContainers, cfg, true, richExtras());
      expect(shown(), "creation").to.deep.equal(expected);

      // The same tree with the names of an older version, on a system that is down.
      for (const id of Object.keys(expected)) {
        const o = adapter.objects.get(`${base}.${id}`)!;
        adapter.objects.set(`${base}.${id}`, { ...o, common: { ...o.common, name: { en: "old" } } });
      }
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      expect(shown(), "refresh").to.deep.equal(expected);
    });

    it("a member the Hub renamed while the adapter was off gets its new name on every datapoint", async () => {
      // The refresh walk names the datapoints after the STORED channel; the reading that
      // follows in the same poll brings the new label of the pool.
      const cfg = allMetricsConfig();
      const key = "b:7e1c9a3b";
      const pool = (n: string): SystemStats => ({ ...testStats, z: { [key]: { n, d: 100, du: 50, h: "ONLINE" } } });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, pool("old label"), [], cfg);

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      await fresh.updateSystem(testSystem, pool("new label"), [], cfg);
      const id = [...adapter.objects.keys()].find(k => /\.zfs\.[^.]+\.health$/.test(k))!;
      expect(adapter.objects.get(id)?.common.name).to.have.property("en", "zfsHealth[new label]");
    });

    it("a member the Hub renames while the adapter runs gets its new name, and older details do not take it back", async () => {
      const cfg = allMetricsConfig({ metrics_zfsDetails: true });
      const key = "b:7e1c9a3b";
      const pool = (n: string): SystemStats => ({ ...testStats, z: { [key]: { n, d: 100, du: 50, h: "ONLINE" } } });
      const details = { zfsPools: [{ id: "p1", system: "sys001", name: key, vdevs: [], datasets: [] }] };
      const names = (): unknown[] =>
        [...adapter.objects]
          .filter(([k]) => /\.zfs\.[^.]+(\.health)?$/.test(k))
          .map(([, o]) => (typeof o.common.name === "string" ? o.common.name : (o.common.name as { en: string }).en));
      await manager.updateSystem(testSystem, pool("old label"), [], cfg, true, details);
      expect(names()).to.have.members(["old label", "zfsHealth[old label]"]);
      await manager.updateSystem(testSystem, pool("new label"), [], cfg, true, details);
      expect(names()).to.have.members(["new label", "zfsHealth[new label]"]);
    });

    it("the group CHANNELS are refreshed too when the system has no stats", async () => {
      // The channels the adapter names itself (containers, sensors, cores, …) ride the
      // same path — without this they keep the name they were created with.
      const cfg = allMetricsConfig({ metrics_containers: true });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, testContainers, cfg);
      const chan = adapter.objects.get("systems.my_server.containers")!;
      adapter.objects.set("systems.my_server.containers", {
        ...chan,
        common: { ...chan.common, name: { en: "old channel wording" } },
      });

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);

      expect(adapter.objects.get("systems.my_server.containers")?.common.name).to.deep.equal({
        en: "channelContainers",
        de: "channelContainers_de",
      });
    });

    it("every adapter-named dynamic datapoint is covered by the shared leaf table", async () => {
      // The table drives BOTH paths, so a new metric that is forgotten in it fails here
      // and not on a user's tree. This walks a fully populated system and demands that
      // each datapoint the ADAPTER names (the mock marks those with a `_de` suffix) is
      // matched by a pattern.
      const cfg = allMetricsConfig({
        metrics_containers: true,
        metrics_gpu: true,
        metrics_gpuDetails: true,
        metrics_extraFs: true,
        metrics_networkInterfaces: true,
        metrics_cpuCores: true,
        metrics_zfs: true,
        metrics_zfsDetails: true,
        metrics_smart: true,
        metrics_services: true,
        metrics_servicesDetails: true,
      });
      await manager.snapshotExistingStates();
      await manager.updateSystem(
        testSystem,
        { ...richStats(), z: { tank: { d: 100, du: 50, rb: 1048576, wb: 0, h: "ONLINE" } } },
        testContainers,
        cfg,
        true,
        richExtras(),
      );

      const prefix = "systems.my_server.";
      const groups =
        /^(temperature\.sensors|fans|battery\.batteries|cpu\.cores|network\.interfaces|gpu|filesystems|zfs|containers|smart|services)\./;
      const missed: string[] = [];
      for (const [id, obj] of adapter.objects) {
        if (obj.type !== "state" || !id.startsWith(prefix)) {
          continue;
        }
        const rel = id.slice(prefix.length);
        if (!groups.test(rel)) {
          continue; // scalar metric — covered by applyMetrics, not by this table
        }
        const name = obj.common.name as { de?: string } | undefined;
        const adapterNamed = typeof name?.de === "string" && name.de.endsWith("_de");
        if (adapterNamed && !DYNAMIC_LEAF_PATTERNS.some(e => e.match.test(rel))) {
          missed.push(rel);
        }
      }
      expect(missed, "adapter-named dynamic datapoints missing from DYNAMIC_LEAF_PATTERNS").to.deep.equal([]);
    });

    it("every adapter-named GROUP CHANNEL of a fully populated system is covered by the channel table (v0.18.0)", async () => {
      const cfg = allMetricsConfig({
        metrics_containers: true,
        metrics_gpu: true,
        metrics_gpuDetails: true,
        metrics_extraFs: true,
        metrics_networkInterfaces: true,
        metrics_cpuCores: true,
        metrics_zfs: true,
        metrics_zfsDetails: true,
        metrics_smart: true,
        metrics_services: true,
        metrics_servicesDetails: true,
        metrics_fans: true,
        metrics_battery: true,
        metrics_temperatureDetails: true,
      });
      await manager.snapshotExistingStates();
      await manager.updateSystem(
        testSystem,
        { ...richStats(), z: { tank: { d: 100, du: 50, rb: 1048576, wb: 0, h: "ONLINE" } } },
        testContainers,
        cfg,
        true,
        richExtras(),
      );
      const prefix = "systems.my_server.";
      const staticChannels = new Set(["info", "cpu", "memory", "disk", "network", "temperature", "battery"]);
      const missed: string[] = [];
      let covered = 0;
      for (const [id, obj] of adapter.objects) {
        if (obj.type !== "channel" || !id.startsWith(prefix)) {
          continue;
        }
        const rel = id.slice(prefix.length);
        if (staticChannels.has(rel) || obj.native?.nameSource === "api") {
          continue; // scalar channel (applyMetrics refreshes it) or Hub-named member
        }
        if (DYNAMIC_CHANNEL_PATTERNS.some(e => e.match.test(rel))) {
          covered++;
        } else {
          missed.push(rel);
        }
      }
      expect(missed, "adapter-named group channels missing from DYNAMIC_CHANNEL_PATTERNS").to.deep.equal([]);
      expect(covered, "the walk must have seen the groups").to.be.greaterThan(10);
    });

    it("a Hub-named member whose name equals a catalog key keeps its own name while the system is down (v0.18.0)", async () => {
      // A container called `gpu`, a systemd unit called `network`, a dataset called
      // `containers`: the last id segment matches a channel key, but these are members
      // the Hub named — the refresh walk used to rename them to the translated group
      // name on every poll of a down system, and the next reading renamed them back.
      const cfg = allMetricsConfig({
        metrics_containers: true,
        metrics_services: true,
        metrics_servicesDetails: true,
        metrics_zfs: true,
        metrics_zfsDetails: true,
      });
      const containers: BeszelContainer[] = [
        { id: "c9", system: "sys001", name: "gpu", status: "running", health: 2, cpu: 1, memory: 8, image: "i" },
      ];
      const extras: SystemExtras = {
        systemdServices: [
          { id: "u9", system: "sys001", name: "network", state: 0, sub: 1, cpu: 0, cpuPeak: 0, memory: 0, memPeak: 0 },
        ],
        zfsPools: [
          {
            id: "z9",
            system: "sys001",
            name: "tank",
            scrubState: "FINISHED",
            scrubErrors: 0,
            vdevs: [],
            datasets: [{ name: "containers", used: 1, avail: 1, mountpoint: "/tank/containers" }],
          },
        ],
      };
      await manager.snapshotExistingStates();
      await manager.updateSystem(
        testSystem,
        { ...richStats(), z: { tank: { d: 100, du: 50, rb: 0, wb: 0, h: "ONLINE" } } },
        containers,
        cfg,
        true,
        extras,
      );
      const ids = [
        "systems.my_server.containers.gpu",
        "systems.my_server.services.network",
        "systems.my_server.zfs.tank.datasets.containers",
      ];
      for (const id of ids) {
        expect(adapter.objects.get(id)?.common.name, `${id} is Hub-named`).to.be.a("string");
      }

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);

      expect(adapter.objects.get(ids[0])?.common.name).to.equal("gpu");
      expect(adapter.objects.get(ids[1])?.common.name).to.equal("network");
      expect(adapter.objects.get(ids[2])?.common.name).to.equal("containers");
      // …while the real group channels next to them did get the refresh.
      expect(adapter.objects.get("systems.my_server.containers")?.common.name).to.deep.equal({
        en: "channelContainers",
        de: "channelContainers_de",
      });
    });

    it("every leaf definition is reachable through a pattern", async () => {
      // The other direction: a `common` nobody can match is dead weight, and it hides a
      // leaf whose refresh silently never happens.
      const patterned = new Set(DYNAMIC_LEAF_PATTERNS.map(e => e.id));
      const unreachable = Object.keys(LEAF_COMMONS).filter(id => !patterned.has(id as keyof typeof LEAF_COMMONS));
      expect(unreachable, "leaf definitions without a path pattern").to.deep.equal([]);
      const unknown = DYNAMIC_LEAF_PATTERNS.filter(e => !(e.id in LEAF_COMMONS)).map(e => e.id);
      expect(unknown, "patterns pointing at a leaf definition that does not exist").to.deep.equal([]);
      await Promise.resolve();
    });

    it("BOTH the creation path and the refresh path read the shared leaf table", async () => {
      // A table can be complete while a caller quietly stopped reading it — dropping a
      // single call line left gate, linter and type check green on fakeroku. So this
      // does not compare the two commons with each other (they could both be wrong in
      // the same way); it REPLACES one entry of the table and demands that each path
      // hands out the replacement.
      const cfg = allMetricsConfig({ metrics_networkInterfaces: true });
      const original = LEAF_COMMONS.ifaceUp;
      const sentinel = (): ioBroker.StateCommon => ({
        name: { en: "SENTINEL", de: "SENTINEL_de" },
        type: "number",
        role: "value",
        unit: "sentinel/s",
        read: true,
        write: false,
      });
      try {
        LEAF_COMMONS.ifaceUp = sentinel;

        // (a) creation path — updateDynamicStats builds the leaf with a value
        await manager.snapshotExistingStates();
        await manager.updateSystem(testSystem, richStats(), [], cfg);
        const id = "systems.my_server.network.interfaces.eth0.up";
        expect(adapter.objects.get(id)?.common.unit, "creation path ignores the table").to.equal("sentinel/s");

        // (b) refresh path — a fresh manager, a system without stats, object only
        adapter.objects.set(id, {
          ...adapter.objects.get(id)!,
          common: { ...adapter.objects.get(id)!.common, unit: "stale" },
        });
        const fresh = managerOf(adapter);
        await fresh.snapshotExistingStates();
        await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
        expect(adapter.objects.get(id)?.common.unit, "refresh path ignores the table").to.equal("sentinel/s");
      } finally {
        LEAF_COMMONS.ifaceUp = original;
      }
    });

    it("a system without stats STILL gets corrected names and descriptions on its datapoints", async () => {
      // Found on the live tree (v0.14.1): the two systems that were down carried the old
      // wording and no descriptions, because their metrics were skipped whole — the
      // object refresh rode along with the value write. No gate can see this.
      adapter.objects.set("systems.my_server.cpu.usage", {
        type: "state",
        common: { name: { en: "old wording" }, type: "number", role: "value" },
        native: {},
      });
      adapter.states.set("systems.my_server.cpu.usage", { val: 42, ack: true });
      await manager.snapshotExistingStates();

      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());

      const obj = adapter.objects.get("systems.my_server.cpu.usage");
      expect(obj?.common.name, "the corrected name must reach a down system too").to.deep.equal({
        en: "cpuUsage",
        de: "cpuUsage_de",
      });
      // …and the value it last measured stays exactly where it was.
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(42);
    });

    it("a system without stats gains NO new datapoints", async () => {
      // The other half of the same rule: refreshing existing objects must not create
      // datapoints for a system that never reported the metric.
      await manager.snapshotExistingStates();
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.percent")).to.be.false;
    });

    it("a system without ANY stats keeps its last values — in the same run and after a restart", async () => {
      // The Hub has no reading for the system (down / paused). The dynamic groups
      // already froze in this case; the scalars nulled themselves, so the same
      // situation produced two different trees depending on whether the adapter had
      // restarted in between (v0.14.0).
      const cfg = allMetricsConfig();
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], cfg);
      const measured = adapter.states.get("systems.my_server.cpu.usage")?.val;
      expect(measured).to.be.a("number");

      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(measured);

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(measured);
    });

    it("H2b: a presence-gated scalar (disk I/O) that goes absent is reset to null, not frozen", async () => {
      const cfg = allMetricsConfig({ metrics_diskIo: true });
      await manager.updateSystem(testSystem, { ...testStats, dios: [10, 20, 35, 1, 2, 50] }, [], cfg);
      expect(adapter.states.get("systems.my_server.disk.io_util")?.val).to.equal(35);

      // Disk goes fully idle → `dios` is omitted on the wire (omitzero). The state
      // must reset to null, not keep showing the last busy value.
      await manager.updateSystem(testSystem, { ...testStats, dios: undefined }, [], cfg);
      expect(adapter.states.get("systems.my_server.disk.io_util")?.val).to.equal(null);
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — no stats
  // -----------------------------------------------------------------------

  describe("updateSystem — without stats", () => {
    it("should still create online, status, uptime, agent_version, services", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.online")?.val).to.be.true;
      expect(adapter.states.get("systems.my_server.info.status")?.val).to.equal("up");
      expect(adapter.states.get("systems.my_server.info.uptime")?.val).to.equal(86400);
      expect(adapter.states.get("systems.my_server.info.agent_version")?.val).to.equal("0.8.0");
      expect(adapter.states.get("systems.my_server.info.services_total")?.val).to.equal(10);
    });

    it("should not create stats-based states without stats data", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.false;
      expect(adapter.states.has("systems.my_server.memory.percent")).to.be.false;
      expect(adapter.states.has("systems.my_server.disk.percent")).to.be.false;
      expect(adapter.states.has("systems.my_server.network.sent")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // updateSystem — all metrics disabled
  // -----------------------------------------------------------------------

  describe("updateSystem — all metrics disabled", () => {
    it("should still create online and status states", async () => {
      await manager.updateSystem(testSystem, testStats, [], noMetricsConfig());
      expect(adapter.states.has("systems.my_server.info.online")).to.be.true;
      expect(adapter.states.has("systems.my_server.info.status")).to.be.true;
    });

    it("should not create any metric states", async () => {
      await manager.updateSystem(testSystem, testStats, [], noMetricsConfig());
      expect(adapter.states.has("systems.my_server.info.uptime")).to.be.false;
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.false;
      expect(adapter.states.has("systems.my_server.memory.percent")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // cleanupMetrics
  // -----------------------------------------------------------------------

  describe("cleanupMetrics", () => {
    it("should delete states for disabled metrics", async () => {
      // First, create all states
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.true;
      expect(adapter.states.has("systems.my_server.info.uptime")).to.be.true;

      // Now cleanup with everything disabled
      await manager.cleanupMetrics("my_server", noMetricsConfig());

      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.false;
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.be.false;
      expect(adapter.objects.has("systems.my_server.info.agent_version")).to.be.false;
      expect(adapter.objects.has("systems.my_server.info.services_total")).to.be.false;
      expect(adapter.objects.has("systems.my_server.info.services_failed")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.used")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.total")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.swap_used")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.swap_total")).to.be.false;
      expect(adapter.objects.has("systems.my_server.disk.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.disk.read")).to.be.false;
      expect(adapter.objects.has("systems.my_server.disk.write")).to.be.false;
      expect(adapter.objects.has("systems.my_server.network.sent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.network.recv")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery.charging")).to.be.false;
    });

    it("should NOT delete states for enabled metrics", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.cleanupMetrics("my_server", allMetricsConfig());

      // All states should still exist
      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.true;
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.be.true;
    });

    it("should delete channel objects recursively for disabled channels", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.sensors")).to.be.true;
      expect(adapter.objects.has("systems.my_server.gpu")).to.be.true;
      expect(adapter.objects.has("systems.my_server.filesystems")).to.be.true;

      await manager.cleanupMetrics("my_server", noMetricsConfig());

      expect(adapter.objects.has("systems.my_server.temperature.sensors")).to.be.false;
      expect(adapter.objects.has("systems.my_server.temperature.sensors.core_0")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.false;
      expect(adapter.objects.has("systems.my_server.filesystems")).to.be.false;
    });

    it("should handle cleanup when states do not exist", async () => {
      // Cleaning up a system that was never created neither throws nor touches anything.
      const objectsBefore = adapter.objects.size;
      const deletesBefore = adapter.delObjectCalls.length;
      await expect(manager.cleanupMetrics("nonexistent_system", noMetricsConfig())).resolves.toBeUndefined();
      expect(adapter.objects.size).to.equal(objectsBefore);
      expect(adapter.delObjectCalls.length).to.equal(deletesBefore);
    });
  });

  // -----------------------------------------------------------------------
  // cleanupSystems
  // -----------------------------------------------------------------------

  describe("cleanupSystems", () => {
    it("should remove stale system devices", async () => {
      // Create two systems
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const sys2: BeszelSystem = {
        id: "sys002",
        name: "Old Server",
        status: "up",
        host: "192.168.1.20",
        info: {},
      };
      await manager.updateSystem(sys2, undefined, [], allMetricsConfig());

      expect(adapter.objects.has("systems.my_server")).to.be.true;
      expect(adapter.objects.has("systems.old_server")).to.be.true;

      // Only My Server is active
      await manager.cleanupSystems(["My Server"]);

      expect(adapter.objects.has("systems.my_server")).to.be.true;
      expect(adapter.objects.has("systems.old_server")).to.be.false;
    });

    it("should not remove any systems when all are active", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      await manager.cleanupSystems(["My Server"]);
      expect(adapter.objects.has("systems.my_server")).to.be.true;
    });

    it("should handle empty active list", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      await manager.cleanupSystems([]);
      expect(adapter.objects.has("systems.my_server")).to.be.false;
    });

    it("should recursively delete stale system and its children", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.true;
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.true;

      await manager.cleanupSystems([]);

      expect(adapter.objects.has("systems.my_server")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.false;
      expect(adapter.states.has("systems.my_server.cpu.usage")).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // migrateLegacyStates
  // -----------------------------------------------------------------------

  describe("removeRetiredStates", () => {
    const RETIRED = [
      "cpu.peak",
      "memory.peak",
      "disk.read_peak",
      "disk.write_peak",
      "network.sent_peak",
      "network.recv_peak",
      "info.uptime_text",
    ];

    it("deletes the six retired peak datapoints and the formatted uptime of every existing system", async () => {
      adapter.objects.set("systems.my_server", { type: "device", common: { name: "My Server" }, native: {} });
      for (const id of RETIRED) {
        adapter.objects.set(`systems.my_server.${id}`, { type: "state", common: { name: id }, native: {} });
      }
      adapter.objects.set("systems.my_server.cpu.usage", { type: "state", common: { name: "usage" }, native: {} });
      await manager.snapshotExistingStates();

      await manager.removeRetiredStates();

      for (const id of RETIRED) {
        expect(adapter.objects.has(`systems.my_server.${id}`), id).to.be.false;
      }
      // Anything that is not retired survives, the device too.
      expect(adapter.objects.has("systems.my_server.cpu.usage")).to.be.true;
      expect(adapter.objects.has("systems.my_server")).to.be.true;
      // The user-facing datapoint line reports the removals.
      expect(manager.takeChangeCounts().removed).to.equal(7);
    });

    it("sweeps without probing: one read for the one object it removes, none for the others", async () => {
      // The sweep decides from the startup snapshot — an install that never had the
      // objects costs nothing. What goes is read at that moment: whether somebody uses it.
      adapter.objects.set("systems.my_server", { type: "device", common: { name: "My Server" }, native: {} });
      adapter.objects.set("systems.my_server.cpu.peak", { type: "state", common: {}, native: {} });
      await manager.snapshotExistingStates();
      let objectReads = 0;
      const origList = adapter.getObjectListAsync;
      adapter.getObjectListAsync = (params: {
        startkey: string;
        endkey: string;
      }): Promise<{ rows: Array<{ id: string; value: ObjectDef }> } | null> => {
        objectReads++;
        return origList(params);
      };
      await manager.removeRetiredStates();
      expect(adapter.objects.has("systems.my_server.cpu.peak")).to.be.false;
      expect(objectReads).to.equal(1);
    });

    it("takes the snapshot itself when the caller did not", async () => {
      // onReady always snapshots first; a direct caller must still get a working sweep.
      adapter.objects.set("systems.my_server", { type: "device", common: { name: "My Server" }, native: {} });
      adapter.objects.set("systems.my_server.cpu.peak", { type: "state", common: {}, native: {} });
      await manager.removeRetiredStates();
      expect(adapter.objects.has("systems.my_server.cpu.peak")).to.be.false;
    });

    it("removes the obsolete legacyMigrated marker from an upgraded install", async () => {
      adapter.objects.set("info.legacyMigrated", {
        type: "state",
        common: { name: "Legacy state migration completed" },
        native: {},
      });
      adapter.states.set("info.legacyMigrated", { val: true, ack: true });
      await manager.snapshotExistingStates();

      await manager.removeRetiredStates();

      expect(adapter.objects.has("info.legacyMigrated")).to.be.false;
      // The user-facing datapoint line has to report it like any other removal.
      expect(manager.takeChangeCounts().removed).to.equal(1);
    });

    it("does nothing on a tree without retired objects", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const objectCountBefore = adapter.objects.size;
      const deletes = adapter.delObjectCalls.length;

      await manager.removeRetiredStates();

      expect(adapter.objects.has("info.legacyMigrated")).to.be.false;
      expect(adapter.objects.size).to.equal(objectCountBefore);
      expect(adapter.delObjectCalls.length).to.equal(deletes);
    });

    it("handles an empty adapter with no systems", async () => {
      const deletesBefore = adapter.delObjectCalls.length;
      await expect(manager.removeRetiredStates()).resolves.toBeUndefined();
      expect(adapter.delObjectCalls.length, "nothing to sweep, nothing deleted").to.equal(deletesBefore);
      expect(adapter.objects.size).to.equal(0);
    });
  });

  // -----------------------------------------------------------------------
  // Multiple systems
  // -----------------------------------------------------------------------

  describe("multiple systems", () => {
    it("should create separate state trees for different systems", async () => {
      const sys2: BeszelSystem = {
        id: "sys002",
        name: "Web Server",
        status: "down",
        host: "192.168.1.20",
        info: { u: 3600, v: "0.7.0" },
      };

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem(sys2, undefined, [], allMetricsConfig());

      expect(adapter.states.get("systems.my_server.info.online")?.val).to.be.true;
      expect(adapter.states.get("systems.web_server.info.online")?.val).to.be.false;
      expect(adapter.states.get("systems.my_server.info.agent_version")?.val).to.equal("0.8.0");
      expect(adapter.states.get("systems.web_server.info.agent_version")?.val).to.equal("0.7.0");
    });
  });

  // -----------------------------------------------------------------------
  // Defensive boundary behavior
  // -----------------------------------------------------------------------

  describe("defensive boundaries", () => {
    it("sanitize returns empty string for non-string input", () => {
      // Using unknown cast to simulate runtime drift
      const mgr = internals(manager);
      expect(mgr.sanitize(null)).to.equal("");
      expect(mgr.sanitize(undefined)).to.equal("");
      expect(mgr.sanitize(42)).to.equal("");
      expect(mgr.sanitize({})).to.equal("");
      expect(mgr.sanitize([])).to.equal("");
    });

    it("sanitize collapses all-non-alphanumeric names to empty", () => {
      expect(internals(manager).sanitize("!!!")).to.equal("");
      expect(internals(manager).sanitize("---")).to.equal("");
    });

    it("a system whose name gives no usable id still gets its tree (fallback id)", async () => {
      const weirdSystem: BeszelSystem = {
        id: "sys001",
        name: "!!!",
        status: "up",
        host: "192.168.1.10",
        info: {},
      };
      await manager.updateSystem(weirdSystem, undefined, [], allMetricsConfig());
      const devices = [...adapter.objects.entries()].filter(([, o]) => o.type === "device").map(([k]) => k);
      expect(devices).to.have.lengthOf(1);
      expect(devices[0]).to.match(/^systems\.sys_[0-9a-f]{6}$/);
      expect(adapter.objects.get(devices[0])?.common.name, "the display name is the Hub's").to.equal("!!!");
    });

    it("a non-positive uptime is not a reading (the Hub's `u` is an unsigned uptime)", async () => {
      const sys = { ...testSystem, info: { u: -93780 } };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.equal(false);
    });

    it("writes null for missing stats fields rather than NaN", async () => {
      const emptyStats: SystemStats = {};
      await manager.updateSystem(testSystem, emptyStats, [], allMetricsConfig());
      // Core stats states should exist with null values — never NaN
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.memory.percent")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.memory.used")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.disk.percent")?.val).to.be.null;
      // A rate the Hub omits is idle, not unknown — the wire drops zero values.
      expect(adapter.states.get("systems.my_server.network.sent")?.val).to.equal(0);
      expect(adapter.states.get("systems.my_server.disk.read")?.val).to.equal(0);
      // Hardware a machine may not have creates nothing instead of a null datapoint.
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery.percent")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.swap_total")).to.be.false;
      expect(adapter.objects.has("systems.my_server.memory.zfs_arc")).to.be.false;
    });

    it("creates no load-average datapoints when neither stats.la nor info.la exists", async () => {
      const sys: BeszelSystem = {
        id: "s",
        name: "No LA",
        status: "up",
        host: "h",
        info: {},
      };
      await manager.updateSystem(sys, { cpu: 10 }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.no_la.cpu.load_1m")).to.be.false;
      expect(adapter.objects.has("systems.no_la.cpu.load_5m")).to.be.false;
      expect(adapter.objects.has("systems.no_la.cpu.load_15m")).to.be.false;
    });

    it("removes existing load-average states at once when neither sample nor systems row carries la", async () => {
      // The load average of an agent too old to report one is not "unknown", it is not
      // there — and `info.la` in the `systems` row is the Hub's own bookkeeping, not a
      // sample that can drop a value: no second poll, unlike the sensor debounce.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.load_1m")).to.be.true;
      const noLa: BeszelSystem = { ...testSystem, info: { ...testSystem.info, la: undefined } };
      await manager.updateSystem(noLa, { ...testStats, la: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.load_1m")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu.load_5m")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu.load_15m")).to.be.false;
      // `cpu.usage` still lives there, so the channel stays.
      expect(adapter.objects.has("systems.my_server.cpu")).to.be.true;
      expect(manager.takeChangeCounts().removed).to.equal(3);
    });

    it("removes the load-average states of a DOWN system whose systems row never carried la", async () => {
      // The upgrade case the promotion suite measures: v0.17.1 created `cpu.load_*` for
      // every system; a system that is down and whose agent never reported a load average
      // has no stats to judge by — the `systems` row is enough, and the empty `cpu`
      // channel goes with the last state.
      for (const s of ["load_1m", "load_5m", "load_15m"]) {
        adapter.objects.set(`systems.my_server.cpu.${s}`, { type: "state", common: { type: "number" }, native: {} });
      }
      adapter.objects.set("systems.my_server.cpu", { type: "channel", common: {}, native: {} });
      await manager.snapshotExistingStates();
      const down: BeszelSystem = { ...testSystem, status: "down", info: { u: 1, v: "0.8.0" } };
      await manager.updateSystem(down, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.load_1m")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu.load_15m")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu")).to.be.false;
      // Frozen, not removed: the down system's other datapoints are untouched (none here).
      expect(manager.takeChangeCounts().removed).to.equal(3);
    });

    it("keeps the load-average states of a DOWN system whose systems row carries la", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.load_1m")).to.be.true;
      expect(adapter.states.get("systems.my_server.cpu.load_1m")?.val).to.equal(testSystem.info.la?.[0]);
    });

    // What the Hub writes into `info` for a pending system and on every update of a paused
    // one (measured on 0.19.0 and 0.20.0 Hubs), after the coercer: `v: ""` drops out, the
    // zeros stay.
    const blankInfo = { u: 0, la: [0, 0, 0] as [number, number, number] };

    it("PAUSED keeps the last uptime, agent version and load — the Hub's zeroed info is no reading", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const before = {
        uptime: adapter.states.get("systems.my_server.info.uptime")?.val,
        agent: adapter.states.get("systems.my_server.info.agent_version")?.val,
        load: adapter.states.get("systems.my_server.cpu.load_1m")?.val,
      };
      const paused: BeszelSystem = { ...testSystem, status: "paused", info: blankInfo };
      await manager.updateSystem(paused, undefined, [], allMetricsConfig(), true, {}, true);
      expect(adapter.states.get("systems.my_server.info.uptime")?.val).to.equal(before.uptime);
      expect(adapter.states.get("systems.my_server.info.agent_version")?.val).to.equal(before.agent);
      expect(adapter.states.get("systems.my_server.cpu.load_1m")?.val).to.equal(before.load);
      expect(manager.takeChangeCounts().removed, "nothing is removed while paused").to.equal(0);
      expect(adapter.states.get("systems.my_server.info.status")?.val).to.equal("paused");
    });

    it("a PENDING system never gets uptime, agent version or load from the blank info", async () => {
      const pending: BeszelSystem = { ...testSystem, status: "pending", info: blankInfo };
      await manager.updateSystem(pending, undefined, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.be.false;
      expect(adapter.objects.has("systems.my_server.info.agent_version")).to.be.false;
      expect(adapter.objects.has("systems.my_server.cpu.load_1m")).to.be.false;
      // `info.online`/`info.status` are always there.
      expect(adapter.states.get("systems.my_server.info.online")?.val).to.equal(false);
      // First sample after pending: created.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.uptime")).to.be.true;
      expect(adapter.objects.has("systems.my_server.info.agent_version")).to.be.true;
    });

    it("an UP system whose agent stopped sending the version loses the datapoint at once", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const noVersion: BeszelSystem = { ...testSystem, info: { ...testSystem.info, v: undefined } };
      await manager.updateSystem(noVersion, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.info.agent_version")).to.be.false;
    });

    it("uses only FINITE temperature readings for average and max", async () => {
      // The old version of this test passed four valid numbers, so it proved
      // nothing about filtering — removing the finite-filter entirely kept it
      // green (audit 2026-08-22). A non-finite reading that slips past the
      // coercer (Hub drift) must be ignored, not poison avg/max with NaN.
      const stats = { t: { a: 60, b: 70, c: 80, d: 50, broken: NaN, huge: Infinity } } as unknown as SystemStats;
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.equal(70);
      expect(adapter.states.get("systems.my_server.temperature.max")?.val).to.equal(80);
    });

    it("writes null when every temperature reading is unusable", async () => {
      const stats = { t: { a: NaN, b: Infinity } } as unknown as SystemStats;
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.temperature.average")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.temperature.max")?.val).to.be.null;
    });

    it("creates no temperature datapoint when stats.t is missing", async () => {
      await manager.updateSystem(testSystem, { cpu: 10 }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.average")).to.be.false;
    });

    it("resets an existing transient-field state (H2b) to null instead of removing it", async () => {
      // `cpub` is absent when the agent does not report the breakdown for one sample —
      // that is unknown, not "no hardware": the state stays and reads null.
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.user")?.val).to.equal(30);
      await manager.updateSystem(testSystem, { ...testStats, cpub: undefined }, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, cpub: undefined }, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.cpu.user")).to.be.true;
      expect(adapter.states.get("systems.my_server.cpu.user")?.val).to.be.null;
    });

    it("computes derived filesystem percent even when parts are missing", async () => {
      const stats: SystemStats = {
        efs: {
          "/data": { d: 1000 }, // total only, no used
          "/logs": { d: 100, du: 25 }, // normal
        },
      };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.filesystems.data.disk_percent")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.filesystems.logs.disk_percent")?.val).to.equal(25);
    });

    it("skips containers with unusable sanitized names", async () => {
      const badContainer: BeszelContainer = {
        id: "c1",
        system: "sys001",
        name: "!!!",
        status: "running",
        health: 2,
        cpu: 5,
        memory: 128,
        image: "nginx",
      };
      await manager.updateSystem(testSystem, undefined, [badContainer], allMetricsConfig());
      const containerStates = [...adapter.states.keys()].filter(k => k.includes(".containers."));
      expect(containerStates).to.have.lengthOf(0);
    });

    it("reports battery not charging when chargeState is 0", async () => {
      const stats: SystemStats = { bat: [45, 0] };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.battery.charging")?.val).to.be.false;
    });

    it("does not create GPU channel when stats.g is empty", async () => {
      const stats: SystemStats = { cpu: 10, g: {} };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.gpu")).to.be.undefined;
    });

    it("does not create filesystems channel when stats.efs is empty", async () => {
      const stats: SystemStats = { cpu: 10, efs: {} };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server.filesystems")).to.be.undefined;
    });

    it("skips a dynamic-group member whose name sanitizes to nothing", async () => {
      // A sensor called "!!!" has no usable id segment — it must be skipped, not
      // written to `<sysId>.temperature.sensors.` (audit 2026-08-22: unguarded).
      const stats: SystemStats = { t: { "!!!": 40, "Core 0": 45 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      const sensorIds = [...adapter.states.keys()].filter(k => k.includes(".temperature.sensors."));
      expect(sensorIds).to.deep.equal(["systems.my_server.temperature.sensors.core_0"]);
    });

    it("maps an unknown OS enum to a labelled fallback instead of a bare number", async () => {
      const sys = { ...testSystem, details: { os: 7 } };
      await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.info.os")?.val).to.equal("Unknown (7)");
    });
  });

  // -----------------------------------------------------------------------
  // Multi-language: state and channel names use translation objects
  // -----------------------------------------------------------------------

  describe("translation objects (Multi-Language)", () => {
    it("info channel common.name is a translation object from I18n", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.info");
      const name = obj?.common.name as Record<string, string>;
      expect(name).to.be.an("object");
      expect(name.en).to.equal("channelInfo");
      expect(name.de).to.equal("channelInfo_de");
    });

    it("online state common.name is a translation object from I18n", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.info.online");
      const name = obj?.common.name as Record<string, string>;
      expect(name).to.be.an("object");
      expect(name.en).to.equal("online");
    });

    it("CPU channel + usage state common.name are translation objects from I18n", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const ch = adapter.objects.get("systems.my_server.cpu");
      const st = adapter.objects.get("systems.my_server.cpu.usage");
      const chName = ch?.common.name as Record<string, string>;
      const stName = st?.common.name as Record<string, string>;
      expect(chName.en).to.equal("channelCpu");
      expect(stName.en).to.equal("cpuUsage");
    });

    it("device common.name keeps the raw system name from the API", async () => {
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const dev = adapter.objects.get("systems.my_server");
      expect(dev?.common.name).to.equal("My Server");
    });

    it("temperature sensor child uses the raw vendor key (not translated)", async () => {
      const stats: SystemStats = { t: { "Core 0": 45 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      const obj = adapter.objects.get("systems.my_server.temperature.sensors.core_0");
      // Sensor names are agent-defined, kept as plain string
      expect(obj?.common.name).to.equal("Core 0");
    });
  });

  // -----------------------------------------------------------------------
  // createdIds cache: avoid repeated object writes per poll
  // -----------------------------------------------------------------------

  describe("createdIds cache", () => {
    it("does not write the channel objects again on a second poll", async () => {
      let createCalls = 0;
      const original = adapter.extendObject;
      adapter.extendObject = (id, obj): Promise<void> => {
        createCalls++;
        return original(id, obj);
      };

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const firstCalls = createCalls;
      expect(firstCalls).to.be.greaterThan(0);

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(createCalls).to.equal(firstCalls);
    });

    it("re-creates objects after cleanupSystems removes them", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.cleanupSystems([]); // remove my_server

      let createCalls = 0;
      const original = adapter.extendObject;
      adapter.extendObject = (id, obj): Promise<void> => {
        createCalls++;
        return original(id, obj);
      };

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(createCalls).to.be.greaterThan(0);
    });

    it("re-creates objects after cleanupMetrics deletes them", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      // Disable cpu metrics → cleanupMetrics deletes systems.my_server.cpu.usage
      await manager.cleanupMetrics("my_server", allMetricsConfig({ metrics_cpu: false }));

      let createCalls = 0;
      const original = adapter.extendObject;
      adapter.extendObject = (id, obj): Promise<void> => {
        createCalls++;
        return original(id, obj);
      };

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      // cpu.usage was deleted from cache, so it gets re-created on next poll
      const recreated = [...adapter.objects.keys()].filter(k => k === "systems.my_server.cpu.usage");
      expect(recreated).to.have.lengthOf(1);
      expect(createCalls).to.be.greaterThan(0);
    });

    it("still updates state values on subsequent polls (cache only skips object creation)", async () => {
      await manager.updateSystem(testSystem, { cpu: 10 }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(10);

      await manager.updateSystem(testSystem, { cpu: 80 }, [], allMetricsConfig());
      expect(adapter.states.get("systems.my_server.cpu.usage")?.val).to.equal(80);
    });

    it("does not re-extendObject every STATE on a second poll (one write per state per restart)", async () => {
      // States go through extendObject (DP-retrofit), so a device-only write count
      // left the state-level cache unguarded: writing every state's object on every
      // poll kept the suite green (audit 2026-08-22). That is one DB write per state
      // per minute.
      let stateExtends = 0;
      const origExtend = adapter.extendObject;
      adapter.extendObject = async (...args): Promise<void> => {
        if (args[0] !== "systems.my_server") {
          stateExtends++;
        }
        return origExtend(...args);
      };
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(stateExtends).to.be.greaterThan(0);

      stateExtends = 0;
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(stateExtends).to.equal(0);
    });

    it("DP-retrofit: a state object is extended WITHOUT preserve, so a changed name reaches it", async () => {
      const calls: unknown[][] = [];
      const origExtend = adapter.extendObject;
      adapter.extendObject = (...args: unknown[]): Promise<void> => {
        calls.push(args);
        return origExtend(args[0] as string, args[1] as Partial<ObjectDef>);
      };
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const stateCall = calls.find(c => c[0] === "systems.my_server.cpu.usage");
      expect(stateCall, "cpu.usage must be written via extendObject").to.not.be.undefined;
      // No third argument: preserving `common.name` would freeze the text an
      // existing installation was first created with (v0.14.0).
      expect(stateCall![2]).to.be.undefined;
    });

    it("a corrected name reaches a state that ALREADY exists (not just fresh installs)", async () => {
      // The exact defect `preserve` used to cause: an upgraded install keeps the
      // old wording forever while the manifest and every gate look green.
      adapter.objects.set("systems.my_server.cpu.usage", {
        type: "state",
        common: { name: { en: "old wording", de: "alter Text" }, type: "number", role: "value" },
        native: {},
      });

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());

      expect(adapter.objects.get("systems.my_server.cpu.usage")?.common.name).to.deep.equal({
        en: "cpuUsage",
        de: "cpuUsage_de",
      });
    });

    it("a corrected name reaches a CHANNEL that already exists", async () => {
      adapter.objects.set("systems.my_server.cpu", {
        type: "channel",
        common: { name: { en: "old channel wording" } },
        native: {},
      });

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());

      expect(adapter.objects.get("systems.my_server.cpu")?.common.name).to.deep.equal({
        en: "channelCpu",
        de: "channelCpu_de",
      });
    });

    it("the DEVICE object is written without preserve too — the Hub's name reaches the tree", async () => {
      const calls: unknown[][] = [];
      const origExtend = adapter.extendObject;
      adapter.extendObject = (...args: unknown[]): Promise<void> => {
        calls.push(args);
        return origExtend(args[0] as string, args[1] as Partial<ObjectDef>);
      };
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const deviceCall = calls.find(c => c[0] === "systems.my_server");
      expect(deviceCall, "the device object must be written").to.not.be.undefined;
      expect(deviceCall![2], "no options at all — nothing is preserved").to.be.undefined;
    });
  });

  // -----------------------------------------------------------------------
  // v0.7.2 — device-object write cache
  // -----------------------------------------------------------------------

  describe("device object — pictogram and primed signature (v0.18.0)", () => {
    const LINUX = deviceIcon(0)!;
    const FREEBSD = deviceIcon(3)!;
    const SERVER = deviceIcon(undefined)!;
    const withDetails = (os: number): BeszelSystem => ({
      ...testSystem,
      details: { hostname: "h", os },
    });
    /** Count the writes of the DEVICE object only (the states get their own extendObject). */
    const countDeviceWrites = (): (() => number) => {
      let n = 0;
      const origExtend = adapter.extendObject;
      adapter.extendObject = async (...args): Promise<void> => {
        if (args[0] === "systems.my_server") {
          n++;
        }
        return origExtend(...args);
      };
      return () => n;
    };

    it("carries the OS pictogram of the details as an inline SVG data URI", async () => {
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(LINUX);
      await manager.updateSystem(withDetails(3), testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(FREEBSD);
    });

    it("shows the generic server for a system the Hub has no details row for (pending)", async () => {
      await manager.updateSystem(
        { ...testSystem, status: "pending" },
        undefined,
        [],
        allMetricsConfig(),
        true,
        {},
        true,
      );
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(SERVER);
    });

    it("writes NO icon while the details collection has never been read", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig(), true, {}, false);
      expect(adapter.objects.get("systems.my_server")?.common).to.not.have.property("icon");
    });

    it("gives an existing device its icon exactly once when the details arrive on a later poll", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig(), true, {}, false);
      const writes = countDeviceWrites();
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(LINUX);
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      expect(writes()).to.equal(1);
    });

    it("keeps the stored icon when a restart cannot read the details — no downgrade to the server", async () => {
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      // Restart: fresh manager over the same object store; the details fetch fails.
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      const writes = countDeviceWrites();
      await fresh.updateSystem(testSystem, testStats, [], allMetricsConfig(), true, {}, false);
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(LINUX);
      expect(writes(), "nothing changed → nothing written").to.equal(0);
    });

    it("writes nothing on a restart with unchanged data — the signature is primed from the snapshot", async () => {
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      const writes = countDeviceWrites();
      await fresh.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      await fresh.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      expect(writes()).to.equal(0);
    });

    it("heals an existing device that predates the icon in exactly one write (fixture byte-equal but for the icon)", async () => {
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      // A device object written by an older version: identical, but without `common.icon`.
      const stored = adapter.objects.get("systems.my_server")!;
      const { icon: _dropped, ...commonWithoutIcon } = stored.common;
      adapter.objects.set("systems.my_server", { ...stored, common: commonWithoutIcon });
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      const writes = countDeviceWrites();
      await fresh.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      await fresh.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.get("systems.my_server")?.common.icon).to.equal(LINUX);
      expect(writes()).to.equal(1);
    });

    it("a Hub rename that keeps the id is one write after a restart, then quiet", async () => {
      await manager.updateSystem(withDetails(0), testStats, [], allMetricsConfig(), true, {}, true);
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      const writes = countDeviceWrites();
      const renamed = { ...withDetails(0), name: "MY SERVER" };
      await fresh.updateSystem(renamed, testStats, [], allMetricsConfig(), true, {}, true);
      await fresh.updateSystem(renamed, testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.get("systems.my_server")?.common.name).to.equal("MY SERVER");
      expect(writes()).to.equal(1);
    });
  });

  describe("name collision — the owner of the bare device keeps it (v0.18.0)", () => {
    it("a newcomer whose id sorts first gets the suffix, the existing system keeps its tree", async () => {
      const existing: BeszelSystem = { ...testSystem, id: "k-existing", name: "nas" };
      manager.prepareForPoll([existing]);
      await manager.updateSystem(existing, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.nas")?.native.id).to.equal("k-existing");

      const newcomer: BeszelSystem = { ...testSystem, id: "a-newcomer", name: "NAS" };
      manager.prepareForPoll([newcomer, existing]);
      await manager.updateSystem(existing, testStats, [], allMetricsConfig());
      await manager.updateSystem(newcomer, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.nas")?.native.id, "the tree still belongs to the old system").to.equal(
        "k-existing",
      );
      const suffixed = [...adapter.objects.keys()].filter(k => /^systems\.nas__[0-9a-f]+$/.test(k));
      expect(suffixed, "the newcomer lives under the hash suffix").to.have.lengthOf(1);
      expect(adapter.objects.get(suffixed[0])?.native.id).to.equal("a-newcomer");
    });

    it("ownership survives a restart — it is primed from the stored device objects", async () => {
      const existing: BeszelSystem = { ...testSystem, id: "k-existing", name: "nas" };
      manager.prepareForPoll([existing]);
      await manager.updateSystem(existing, testStats, [], allMetricsConfig());

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      const newcomer: BeszelSystem = { ...testSystem, id: "a-newcomer", name: "NAS" };
      fresh.prepareForPoll([newcomer, existing]);
      await fresh.updateSystem(newcomer, testStats, [], allMetricsConfig());
      await fresh.updateSystem(existing, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.nas")?.native.id).to.equal("k-existing");
    });

    it("two NEW systems with the same name still resolve deterministically by id", async () => {
      const a: BeszelSystem = { ...testSystem, id: "a", name: "nas" };
      const b: BeszelSystem = { ...testSystem, id: "b", name: "NAS" };
      manager.prepareForPoll([b, a]);
      await manager.updateSystem(a, testStats, [], allMetricsConfig());
      await manager.updateSystem(b, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.nas")?.native.id).to.equal("a");
    });
  });

  describe("hardware/OS datapoints freeze while the details are unknown (v0.18.0)", () => {
    const withDetails: BeszelSystem = { ...testSystem, details: { hostname: "homelab", kernel: "6.8.0" } };

    it("leaves existing info.* states untouched when the details collection was never read this process", async () => {
      await manager.updateSystem(withDetails, testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.states.get("systems.my_server.info.kernel")?.val).to.equal("6.8.0");
      // Restart, and the first details fetch times out: no details on the system, flag false.
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem(testSystem, testStats, [], allMetricsConfig(), true, {}, false);
      expect(adapter.states.get("systems.my_server.info.kernel")?.val).to.equal("6.8.0");
      expect(adapter.states.get("systems.my_server.info.hostname")?.val).to.equal("homelab");
    });

    it("resets an info.* state to null when the details were read and the column is gone", async () => {
      await manager.updateSystem(withDetails, testStats, [], allMetricsConfig(), true, {}, true);
      const noKernel: BeszelSystem = { ...testSystem, details: { hostname: "homelab" } };
      await manager.updateSystem(noKernel, testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.states.get("systems.my_server.info.kernel")?.val).to.be.null;
      expect(adapter.states.get("systems.my_server.info.hostname")?.val).to.equal("homelab");
    });

    it("never creates info.* states from nothing, whatever the flag says", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig(), true, {}, true);
      expect(adapter.objects.has("systems.my_server.info.kernel")).to.be.false;
    });
  });

  describe("device-object write cache (v0.7.2)", () => {
    it("writes the device object only once while id/host/name are unchanged", async () => {
      let extendCalls = 0;
      const origExtend = adapter.extendObject;
      adapter.extendObject = async (...args): Promise<void> => {
        // DP-retrofit: createAndSetState now also extendObjects each state, so
        // count only the DEVICE-object write to keep testing the device cache.
        if (args[0] === "systems.my_server") {
          extendCalls++;
        }
        return origExtend(...args);
      };
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const afterFirst = extendCalls;
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(extendCalls).to.equal(afterFirst); // poll 2: no device re-write
    });

    it("re-writes the device object when host data changed on the Hub", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const moved = { ...testSystem, host: "192.168.1.99" };
      let extendCalls = 0;
      const origExtend = adapter.extendObject;
      adapter.extendObject = async (...args): Promise<void> => {
        // DP-retrofit: createAndSetState now also extendObjects each state, so
        // count only the DEVICE-object write to keep testing the device cache.
        if (args[0] === "systems.my_server") {
          extendCalls++;
        }
        return origExtend(...args);
      };
      await manager.updateSystem(moved, testStats, [], allMetricsConfig());
      expect(extendCalls).to.equal(1);
      expect(adapter.objects.get("systems.my_server")!.native.host).to.equal("192.168.1.99");
    });

    it("re-writes after the system was removed and re-added (cache follows lifecycle)", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.cleanupSystems([]); // removes systems.my_server
      let extendCalls = 0;
      const origExtend = adapter.extendObject;
      adapter.extendObject = async (...args): Promise<void> => {
        // DP-retrofit: createAndSetState now also extendObjects each state, so
        // count only the DEVICE-object write to keep testing the device cache.
        if (args[0] === "systems.my_server") {
          extendCalls++;
        }
        return origExtend(...args);
      };
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(extendCalls).to.equal(1);
    });
  });

  // -----------------------------------------------------------------------
  // v0.7.2 — stale-pruning for dynamic groups (generalised F1)
  // -----------------------------------------------------------------------

  describe("dynamic-group pruning (v0.7.2)", () => {
    it("prunes a sensor state when the sensor disappears", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.temperature.sensors.ssd")).to.be.true;

      const withoutSsd = { ...testStats, t: { "Core 0": 65, "Core 1": 70, "Core 2": 60 } };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, withoutSsd, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.sensors.ssd")).to.be.true;
      await manager.updateSystem(testSystem, withoutSsd, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.sensors.ssd")).to.be.false;
      expect(adapter.states.has("systems.my_server.temperature.sensors.core_0")).to.be.true;
    });

    it("prunes a renamed network interface channel", async () => {
      const eth0 = { ...testStats, ni: { eth0: [1, 2, 3, 4] as [number, number, number, number] } };
      await manager.updateSystem(testSystem, eth0, [], allMetricsConfig({ metrics_networkInterfaces: true }));
      expect(adapter.objects.has("systems.my_server.network.interfaces.eth0")).to.be.true;

      const enp = { ...testStats, ni: { enp3s0: [1, 2, 3, 4] as [number, number, number, number] } };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, enp, [], allMetricsConfig({ metrics_networkInterfaces: true }));
      expect(adapter.objects.has("systems.my_server.network.interfaces.eth0")).to.be.true;
      await manager.updateSystem(testSystem, enp, [], allMetricsConfig({ metrics_networkInterfaces: true }));
      expect(adapter.objects.has("systems.my_server.network.interfaces.eth0")).to.be.false;
      expect(adapter.states.has("systems.my_server.network.interfaces.eth0.up")).to.be.false;
      expect(adapter.objects.has("systems.my_server.network.interfaces.enp3s0")).to.be.true;
    });

    it("prunes a GPU channel when the GPU disappears from the host", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;

      const otherGpu = { ...testStats, g: { gpu1: { n: "Other", u: 1 } } };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, otherGpu, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;
      await manager.updateSystem(testSystem, otherGpu, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.false;
      expect(adapter.states.has("systems.my_server.gpu.gpu0.usage")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu.gpu1")).to.be.true;
    });

    it("prunes engine states the driver stopped reporting", async () => {
      const twoEngines = { ...testStats, g: { gpu0: { n: "Intel", pp: 10, e: { render: 40, video: 5 } } } };
      await manager.updateSystem(testSystem, twoEngines, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.states.has("systems.my_server.gpu.gpu0.engines.video")).to.be.true;

      const oneEngine = { ...testStats, g: { gpu0: { n: "Intel", pp: 10, e: { render: 41 } } } };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, oneEngine, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.engines.video")).to.be.true;
      await manager.updateSystem(testSystem, oneEngine, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.engines.video")).to.be.false;
      expect(adapter.states.has("systems.my_server.gpu.gpu0.engines.render")).to.be.true;
    });

    it("prunes an unmounted extra filesystem channel", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.data")).to.be.true;

      const otherFs = { ...testStats, efs: { "/backup": { d: 10, du: 1 } } };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, otherFs, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.data")).to.be.true;
      await manager.updateSystem(testSystem, otherFs, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.filesystems.data")).to.be.false;
      expect(adapter.objects.has("systems.my_server.filesystems.backup")).to.be.true;
    });

    it("prunes core states beyond a shrunk core count", async () => {
      const fourCores = { ...testStats, cpus: [10, 20, 30, 40] };
      await manager.updateSystem(testSystem, fourCores, [], allMetricsConfig({ metrics_cpuCores: true }));
      expect(adapter.states.has("systems.my_server.cpu.cores.core3")).to.be.true;

      const twoCores = { ...testStats, cpus: [10, 20] };
      // Debounced per member (v0.19.0): still there after one poll without it, gone after the second.
      await manager.updateSystem(testSystem, twoCores, [], allMetricsConfig({ metrics_cpuCores: true }));
      expect(adapter.objects.has("systems.my_server.cpu.cores.core3")).to.be.true;
      await manager.updateSystem(testSystem, twoCores, [], allMetricsConfig({ metrics_cpuCores: true }));
      expect(adapter.objects.has("systems.my_server.cpu.cores.core3")).to.be.false;
      expect(adapter.states.has("systems.my_server.cpu.cores.core1")).to.be.true;
    });

    it("reconciles zombies from a previous run on the first poll (startup snapshot)", async () => {
      // Simulate a leftover container channel from before this adapter start. v0.16.0:
      // the reconcile reads the startup snapshot instead of a per-group object view, so
      // the leftover has to be in the tree when the snapshot is taken — which is exactly
      // the situation it describes (onReady snapshots before the first poll).
      adapter.objects.set("systems.my_server.containers.ghost", {
        type: "channel",
        common: { name: "ghost" },
        native: {},
      });
      adapter.objects.set("systems.my_server.containers.ghost.cpu", {
        type: "state",
        common: { name: "cpu" },
        native: {},
      });
      await manager.snapshotExistingStates();
      const live: BeszelContainer[] = [
        { id: "c1", system: testSystem.id, name: "nginx", status: "running", health: 2, cpu: 1, memory: 1, image: "n" },
      ];
      await manager.updateSystem(testSystem, testStats, live, allMetricsConfig());
      // A leftover from the previous run is judged like any member: gone on the second poll.
      await manager.updateSystem(testSystem, testStats, live, allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.ghost")).to.be.false;
      expect(adapter.objects.has("systems.my_server.containers.ghost.cpu")).to.be.false;
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
    });

    it("does not touch dynamic groups when the system has no stats (offline)", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.temperature.sensors.ssd")).to.be.true;
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.temperature.sensors.ssd")).to.be.true;
    });

    it("a removed-and-re-added system reconciles against the DB again (group cache follows the lifecycle)", async () => {
      // dropCacheUnder must clear dynamicChildren too — otherwise the re-added
      // system trusts a stale in-memory set and never reconciles, so leftovers from the
      // previous life stay forever (audit 2026-08-22: that cache-drop was unguarded).
      // A zombie sensor from an older version is in the tree when the adapter starts.
      adapter.objects.set("systems.my_server.temperature.sensors.zombie", {
        type: "state",
        common: { name: "zombie" },
        native: {},
      });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.sensors.zombie")).to.be.false;
      await manager.cleanupSystems([]); // system disappears from the Hub
      expect(adapter.objects.has("systems.my_server")).to.be.false;
      // Second life: the same leftover is in the tree again (a re-added system may carry
      // objects from an older version). Only a reconcile against the snapshot finds it —
      // a stale in-memory set from the first life does not (mutation M51, 2026-09-08).
      adapter.objects.set("systems.my_server.temperature.sensors.zombie", {
        type: "state",
        common: { name: "zombie" },
        native: {},
      });
      await manager.snapshotExistingStates();

      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.states.has("systems.my_server.temperature.sensors.core_0")).to.be.true;
      expect(adapter.objects.has("systems.my_server.temperature.sensors.zombie")).to.be.false;
    });

    it("getExistingSystemNames is empty when the snapshot found no device", async () => {
      await manager.snapshotExistingStates();
      expect(manager.getExistingSystemNames()).to.deep.equal([]);
    });

    it("does not treat a prefix-sharing sibling as a group member", async () => {
      // The reconcile filters `<base>.` — an id that merely SHARES the prefix
      // (`temperature.sensors_backup`) is a different object and must survive.
      adapter.objects.set("systems.my_server.temperature.sensors_backup", {
        type: "channel",
        common: { name: "not a member" },
        native: {},
      });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.temperature.sensors_backup")).to.be.true;
      expect(adapter.objects.has("systems.my_server.temperature.sensors.core_0")).to.be.true;
    });

    it("getExistingSystemNames returns only direct system devices, not deeper ids", async () => {
      // A `device`-typed object further down the tree (foreign writer, older
      // layout) must not be mistaken for a system name — cleanupSystems would
      // then delete the wrong path.
      adapter.objects.set("systems.my_server", { type: "device", common: {}, native: {} });
      adapter.objects.set("systems.my_server.sub.device", { type: "device", common: {}, native: {} });
      await manager.snapshotExistingStates();
      expect(manager.getExistingSystemNames()).to.deep.equal(["my_server"]);
    });
  });

  // -----------------------------------------------------------------------
  // v0.7.2 — gpuDetails-off start cleanup
  // -----------------------------------------------------------------------

  describe("cleanupMetrics — gpuDetails toggle (v0.7.2)", () => {
    it("prunes power_package + engines of every GPU when gpuDetails is turned off", async () => {
      const stats = { ...testStats, g: { gpu0: { n: "Intel", u: 30, pp: 18.5, e: { render: 40 } } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.states.has("systems.my_server.gpu.gpu0.power_package")).to.be.true;
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.engines")).to.be.true;

      await manager.cleanupMetrics("my_server", allMetricsConfig({ metrics_gpuDetails: false }));
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.power_package")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.engines")).to.be.false;
      // The GPU itself (category on) survives.
      expect(adapter.objects.has("systems.my_server.gpu.gpu0")).to.be.true;
      expect(adapter.states.has("systems.my_server.gpu.gpu0.usage")).to.be.true;
    });
  });

  // -----------------------------------------------------------------------
  // Invariant lock: METRIC_DEPENDENCIES ↔ admin/jsonConfig.json `disabled`
  // -----------------------------------------------------------------------

  describe("METRIC_DEPENDENCIES ↔ jsonConfig disabled invariant", () => {
    interface JsonConfigField {
      disabled?: string;
    }

    function collectFields(node: unknown, out: Map<string, JsonConfigField>): void {
      if (typeof node !== "object" || node === null) {
        return;
      }
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (key.startsWith("metrics_") && typeof value === "object" && value !== null) {
          out.set(key, value);
        }
        collectFields(value, out);
      }
    }

    const jsonConfig = JSON.parse(readFileSync(join(__dirname, "../../admin/jsonConfig.json"), "utf8")) as unknown;
    const fields = new Map<string, JsonConfigField>();
    collectFields(jsonConfig, fields);
    const deps = METRIC_DEPENDENCIES as Record<string, string>;

    it("every dependency in code is greyed out in the admin UI (and on the right base)", () => {
      expect(Object.keys(deps).length).to.be.greaterThan(0);
      for (const [detail, base] of Object.entries(deps)) {
        const field = fields.get(detail);
        expect(field, `jsonConfig has no field for ${detail}`).to.not.be.undefined;
        expect(field!.disabled, `${detail} must grey out on !data.${base}`).to.equal(`!data.${base}`);
      }
    });

    it("every greyed-out admin field is enforced in the data logic too", () => {
      let checked = 0;
      for (const [name, field] of fields) {
        if (!field.disabled) {
          continue;
        }
        const m = /^!data\.(metrics_\w+)$/.exec(field.disabled);
        expect(m, `unexpected disabled expression on ${name}: ${field.disabled}`).to.not.be.null;
        expect(deps[name], `${name} is greyed out in admin but missing from METRIC_DEPENDENCIES`).to.equal(m![1]);
        checked++;
      }
      expect(checked).to.be.greaterThan(0);
    });

    it("manifest, admin UI and code know exactly the same metric switches", () => {
      // v0.16.0: the third side of the triangle. `ALL_TOGGLES` is derived from the code,
      // so this closes the gap that let a new switch (`metrics_diskIo`, 2026-09-05) exist
      // in the manifest and the UI while the test fixtures had never heard of it — three
      // "does NOT create when off" tests were asserting nothing because of it.
      const manifest = JSON.parse(readFileSync(join(__dirname, "../../io-package.json"), "utf8")) as {
        native: Record<string, unknown>;
      };
      const inManifest = Object.keys(manifest.native)
        .filter(k => k.startsWith("metrics_"))
        .sort();
      const inCode = [...ALL_TOGGLES].sort();
      const inAdmin = [...fields.keys()].sort();
      expect(inCode, "code toggles vs. io-package.json native").to.deep.equal(inManifest);
      expect(inAdmin, "admin UI fields vs. io-package.json native").to.deep.equal(inManifest);
      // …and every one of them is a real boolean default, not an accident.
      for (const key of inManifest) {
        expect(typeof manifest.native[key], `${key} must default to a boolean`).to.equal("boolean");
      }
    });
  });

  describe("device object", () => {
    it("links the device to its online state via statusStates (admin shows the red/green dot)", async () => {
      // Without statusStates.onlineId the admin device view loses its
      // reachability indicator — invisible to the suite until now.
      await manager.updateSystem(testSystem, undefined, [], allMetricsConfig());
      const dev = adapter.objects.get("systems.my_server");
      expect(dev!.common.statusStates).to.deep.equal({
        onlineId: "beszel.0.systems.my_server.info.online",
      });
    });
  });

  // -----------------------------------------------------------------------
  // v0.16.0 — a deleted channel stays deleted
  // -----------------------------------------------------------------------

  /**
   * v0.17.0 — one record of each detail collection, filled so that EVERY new leaf
   * appears in the tree. The invariant test above walks exactly this tree, so a leaf
   * added without a pattern is caught here rather than at a user's installation.
   *
   * @returns Extras for `updateSystem`.
   */
  describe("channel bookkeeping (v0.16.0)", () => {
    it("a channel cleanupMetrics deleted does NOT come back on a system without stats", async () => {
      // The bug: `knownChannelIds` was filled by the startup snapshot and never pruned,
      // so refreshDynamicObjects found every deleted group channel again and
      // `extendObject` re-created it — empty. Every start deleted them, every first poll
      // brought them back, and only on the systems that are offline right now.
      adapter.objects.set("systems.my_server", { type: "device", common: {}, native: {} });
      for (const ch of [
        "systems.my_server.containers",
        "systems.my_server.containers.nginx",
        "systems.my_server.cpu",
        "systems.my_server.cpu.cores",
        "systems.my_server.temperature",
        "systems.my_server.temperature.sensors",
        "systems.my_server.gpu",
        "systems.my_server.fans",
        "systems.my_server.zfs",
        "systems.my_server.filesystems",
        "systems.my_server.network",
        "systems.my_server.network.interfaces",
      ]) {
        adapter.objects.set(ch, { type: "channel", common: { name: { en: "old" } }, native: {} });
      }
      adapter.objects.set("systems.my_server.containers.nginx.status", {
        type: "state",
        common: {},
        native: {},
      });
      await manager.snapshotExistingStates();

      // Every dynamic group switched off.
      const cfg = allMetricsConfig({
        metrics_containers: false,
        metrics_cpuCores: false,
        metrics_temperatureDetails: false,
        metrics_gpu: false,
        metrics_gpuDetails: false,
        metrics_fans: false,
        metrics_zfs: false,
        metrics_extraFs: false,
        metrics_networkInterfaces: false,
      });
      await manager.cleanupMetrics("my_server", cfg);
      const gone = [
        "systems.my_server.containers",
        "systems.my_server.cpu.cores",
        "systems.my_server.temperature.sensors",
        "systems.my_server.gpu",
        "systems.my_server.fans",
        "systems.my_server.zfs",
        "systems.my_server.filesystems",
        "systems.my_server.network.interfaces",
      ];
      for (const id of gone) {
        expect(adapter.objects.has(id), `${id} should be gone after cleanup`).to.be.false;
      }

      // First poll, system has no reading → the refresh path walks the tree.
      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      const resurrected = gone.filter(id => adapter.objects.has(id));
      expect(resurrected, "empty channels resurrected on a system without stats").to.deep.equal([]);
    });

    it("a group channel pruned at runtime stays gone when the system later goes down", async () => {
      // Same defect, reachable without touching a single switch: containers stop, the
      // drop-to-zero prune removes the now-empty parent channel, the system goes
      // offline — and the channel used to reappear.
      adapter.objects.set("systems.my_server", { type: "device", common: {}, native: {} });
      adapter.objects.set("systems.my_server.containers", {
        type: "channel",
        common: { name: { en: "Containers" } },
        native: {},
      });
      adapter.objects.set("systems.my_server.containers.nginx", {
        type: "channel",
        common: { name: { en: "nginx" } },
        native: {},
      });
      adapter.objects.set("systems.my_server.containers.nginx.status", {
        type: "state",
        common: {},
        native: {},
      });
      await manager.snapshotExistingStates();

      const cfg = allMetricsConfig({ metrics_containers: true });
      // Two empty polls: the second confirms the drop-to-zero and prunes the parent.
      await manager.updateSystem(testSystem, testStats, [], cfg);
      await manager.updateSystem(testSystem, testStats, [], cfg);
      expect(adapter.objects.has("systems.my_server.containers"), "prune must remove the empty parent").to.be.false;

      await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], cfg);
      expect(adapter.objects.has("systems.my_server.containers"), "channel came back on the offline system").to.be
        .false;
    });

    it("removing a system forgets its channels and device, so nothing is refreshed into existence", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(manager.getExistingSystemNames()).to.deep.equal(["my_server"]);

      await manager.cleanupSystems([]);
      expect(manager.getExistingSystemNames()).to.deep.equal([]);
      // The refresh walk of ANOTHER system must not resurrect anything of the removed one.
      await manager.updateSystem({ ...testSystem, id: "other", name: "Other" }, undefined, [], allMetricsConfig());
      const leftovers = [...adapter.objects.keys()].filter(id => id.startsWith("systems.my_server"));
      expect(leftovers, "objects of a removed system reappeared").to.deep.equal([]);
    });

    it("deleting a state the bookkeeping never saw is a no-op, not a delete", async () => {
      // The gpuDetails branch asks for every GPU's power_package; a GPU that never had
      // one (details were off all along) must not produce a delete for a missing object.
      const stats = { ...testStats, g: { gpu0: { n: "Intel", u: 30 } } };
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpuDetails: false }));
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.power_package")).to.be.false;
      const deleted: string[] = [];
      adapter.delObjectAsync = (id: string): Promise<void> => {
        deleted.push(id);
        return Promise.resolve();
      };
      await manager.cleanupMetrics("my_server", allMetricsConfig({ metrics_gpu: true, metrics_gpuDetails: false }));
      expect(deleted, "deleted an object that was never there").to.not.include(
        "systems.my_server.gpu.gpu0.power_package",
      );
    });

    it("cleanupMetrics reads only what it removes — the startup snapshot answers the rest", async () => {
      // Measured before the change: 43 `getObjectAsync` per system per start on the
      // default configuration, for information the snapshot had just read in one call.
      // The tree must actually CONTAIN what gets deleted, otherwise the counter has
      // nothing to count and the test would pass on an empty run.
      await manager.snapshotExistingStates();
      await manager.updateSystem(
        testSystem,
        richStats(),
        testContainers,
        allMetricsConfig({ metrics_gpu: true, metrics_gpuDetails: true, metrics_containers: true }),
      );
      expect(adapter.states.has("systems.my_server.gpu.gpu0.power_package"), "fixture must create removable states").to
        .be.true;
      expect(adapter.objects.has("systems.my_server.containers"), "fixture must create removable channels").to.be.true;
      let reads = 0;
      const deletesBefore = adapter.delObjectCalls.length;
      const origList = adapter.getObjectListAsync;
      adapter.getObjectListAsync = (params: {
        startkey: string;
        endkey: string;
      }): Promise<{ rows: Array<{ id: string; value: ObjectDef }> } | null> => {
        reads++;
        return origList(params);
      };
      await manager.cleanupMetrics(
        "my_server",
        allMetricsConfig({
          metrics_gpu: true,
          metrics_gpuDetails: false,
          metrics_containers: false,
          metrics_battery: false,
        }),
      );
      expect(adapter.objects.has("systems.my_server.containers")).to.be.false;
      expect(adapter.objects.has("systems.my_server.battery")).to.be.false;
      expect(adapter.objects.has("systems.my_server.gpu.gpu0.power_package")).to.be.false;
      expect(reads, "one read per removed object").to.equal(adapter.delObjectCalls.length - deletesBefore);
    });
  });

  // -----------------------------------------------------------------------
  // v0.16.0 — common.states: plain strings, translated, complete
  // -----------------------------------------------------------------------

  describe("defensive fallbacks (v0.16.0)", () => {
    it("a snapshot the broker answers with nothing leaves the bookkeeping empty", async () => {
      adapter.getObjectListAsync = (): Promise<null> => Promise.resolve(null);
      await manager.snapshotExistingStates();
      expect(manager.getExistingSystemNames()).to.deep.equal([]);
    });

    it("the snapshot ignores object types it does not track", async () => {
      adapter.objects.set("systems", { type: "folder", common: {}, native: {} });
      adapter.objects.set("systems.my_server", { type: "device", common: {}, native: {} });
      adapter.objects.set("systems.my_server.cpu", { type: "channel", common: {}, native: {} });
      adapter.objects.set("systems.my_server.cpu.usage", { type: "state", common: {}, native: {} });
      await manager.snapshotExistingStates();
      expect(manager.getExistingSystemNames()).to.deep.equal(["my_server"]);
    });

    it("a system whose name is not even a string gets the fallback id too", async () => {
      const broken = { ...testSystem, name: { oops: true } } as unknown as BeszelSystem;
      manager.prepareForPoll([broken]);
      await manager.updateSystem(broken, testStats, [], allMetricsConfig());
      expect([...adapter.objects.keys()].some(k => /^systems\.sys_[0-9a-f]{6}$/.test(k))).to.equal(true);
    });

    it("a system with a fallback id is part of the offline id list like any other", async () => {
      const systems = [
        { ...testSystem, id: "a", name: "Good One" },
        { ...testSystem, id: "b", name: "!!!" },
      ];
      manager.prepareForPoll(systems);
      for (const sys of systems) {
        await manager.updateSystem(sys, undefined, [], allMetricsConfig());
      }
      const ids = manager.knownSystemIds();
      expect(ids).to.include("systems.good_one");
      expect(ids.some(id => /^systems\.sys_[0-9a-f]{6}$/.test(id))).to.equal(true);
    });

    it("a container whose name sanitizes to nothing is skipped, the others are not", async () => {
      const containers: BeszelContainer[] = [
        { id: "c1", system: "sys001", name: "***", status: "running", health: 2, cpu: 1, memory: 8, image: "i" },
        { id: "c2", system: "sys001", name: "nginx", status: "running", health: 2, cpu: 1, memory: 8, image: "i" },
      ];
      await manager.updateSystem(testSystem, testStats, containers, allMetricsConfig({ metrics_containers: true }));
      const built = [...adapter.objects.keys()].filter(
        k => /^systems\.my_server\.containers\.[^.]+$/.test(k) && adapter.objects.get(k)!.type === "channel",
      );
      expect(built).to.deep.equal(["systems.my_server.containers.nginx"]);
    });

    it("a system with an unusable name is not mistaken for a stale device during cleanup", async () => {
      adapter.objects.set("systems.good_one", { type: "device", common: {}, native: {} });
      await manager.snapshotExistingStates();
      manager.prepareForPoll([
        { ...testSystem, id: "a", name: "Good One" },
        { ...testSystem, id: "b", name: "!!!" },
      ]);
      await manager.cleanupSystems(["Good One"]);
      expect(adapter.objects.has("systems.good_one"), "the healthy system must survive").to.be.true;
    });

    it("a dynamic-group member whose name sanitizes to nothing is skipped, not crashed on", async () => {
      const stats = { ...testStats, t: { "!!!": 40, cpu: 50 } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_temperatureDetails: true }));
      const sensors = [...adapter.objects.keys()].filter(k => k.startsWith("systems.my_server.temperature.sensors."));
      expect(sensors).to.deep.equal(["systems.my_server.temperature.sensors.cpu"]);
    });

    it("the byte conversions answer null rather than NaN when the Hub omits the field", () => {
      expect(bytesToMib(undefined)).to.equal(null);
      expect(bytesToGib(undefined)).to.equal(null);
      expect(bytesToMib(1024 * 1024)).to.equal(1);
      expect(bytesToGib(1024 * 1024 * 1024)).to.equal(1);
    });

    it("the per-core leaf still builds a common when no index is handed in", () => {
      // The refresh path passes the index from the id; a caller without one must get a
      // usable common instead of `Core NaN`.
      expect(leafCommon("cpuCore")).to.have.property("type", "number");
    });

    it("identity datapoints carry the specific info roles, text and flags keep their defaults", () => {
      expect(leafCommon("smartModel").role).to.equal("info.model");
      expect(leafCommon("smartSerial").role).to.equal("info.serial");
      expect(leafCommon("smartFirmware").role).to.equal("info.firmware");
      const defs = buildMetricDefs();
      expect(commonFor(defs.find(d => d.id === "info.hostname")!).role).to.equal("info.name");
      expect(commonFor(defs.find(d => d.id === "info.kernel")!).role).to.equal("text");
      expect(commonFor(defs.find(d => d.id === "info.podman")!).role).to.equal("indicator");
    });

    it("a value from a known set carries a label instead of standing there as an identifier", () => {
      expect(leafCommon("smartType").states).to.include({ sat: "driveSat", nvme: "driveNvme", mdraid: "driveMdraid" });
      expect(leafCommon("monitorProtocol").states).to.deep.equal({
        icmp: "protoIcmp",
        tcp: "protoTcp",
        http: "protoHttp",
        dns: "protoDns",
      });
      expect(leafCommon("zfsPoolType").states).to.deep.equal({ zfs: "poolZfs", btrfs: "poolBtrfs" });
      const defs = buildMetricDefs();
      const arch = commonFor(defs.find(d => d.id === "info.arch")!);
      expect(arch.states).to.include({ x86_64: "archX64", aarch64: "archArm64", arm64: "archArm64" });
      const os = commonFor(defs.find(d => d.id === "info.os")!).states as Record<string, string>;
      expect(Object.keys(os)).to.deep.equal([0, 1, 2, 3, 4].map(osLabel));
      expect(new Set(Object.values(os))).to.deep.equal(new Set(["osSystem"]));
      expect(commonFor(defs.find(d => d.id === "info.kernel")!)).to.not.have.property("states");
    });

    it("the port of a monitor has its catalog role", () => {
      expect(leafCommon("monitorPort").role).to.equal("info.port");
    });

    it("a GPU without a vendor name falls back to its own id", async () => {
      const stats = { ...testStats, g: { gpu7: { u: 30 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpu: true }));
      expect(adapter.objects.get("systems.my_server.gpu.gpu7")?.common.name).to.equal("gpu7");
    });

    it("a ZFS pool that reports nothing readable still gets its channel and null values", async () => {
      const stats = { ...testStats, z: { tank: {} } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_zfs: true }));
      expect(adapter.objects.has("systems.my_server.zfs.tank")).to.be.true;
      expect(adapter.states.get("systems.my_server.zfs.tank.disk_total")?.val).to.equal(null);
      expect(adapter.states.get("systems.my_server.zfs.tank.disk_percent")?.val).to.equal(null);
      expect(adapter.states.get("systems.my_server.zfs.tank.health")?.val).to.equal(null);
      // omitzero on the wire means idle, not unknown — the speeds stay 0.
      expect(adapter.states.get("systems.my_server.zfs.tank.read_speed")?.val).to.equal(0);
    });

    it("a filesystem that reports no size yields null, not a computed percentage", async () => {
      const stats = { ...testStats, efs: { "/mnt/x": {} } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_extraFs: true }));
      expect(adapter.states.get("systems.my_server.filesystems.mnt_x.disk_percent")?.val).to.equal(null);
      expect(adapter.states.get("systems.my_server.filesystems.mnt_x.disk_total")?.val).to.equal(null);
    });
  });

  describe("registry robustness (v0.16.0)", () => {
    it("every metric's extract survives a system with no data at all", () => {
      // The `?? null` tails are the defence against a Hub that sends a record without
      // the field. `available` normally keeps them out of reach, which is exactly why
      // nothing had ever exercised them — one changed guard and a thrown TypeError
      // would take a whole poll down.
      const bare: BeszelSystem = { id: "x", name: "X", status: "up", host: "h", info: {} };
      // Rates the wire drops while idle (omitzero) legitimately read 0 when absent.
      const IDLE_WHEN_ABSENT = new Set(["disk.read", "disk.write", "network.sent", "network.recv", "memory.swap_used"]);
      for (const def of buildMetricDefs()) {
        const withoutStats = (): unknown => def.extract(bare, undefined);
        const withEmptyStats = (): unknown => def.extract(bare, {});
        expect(withoutStats, `${def.id} threw without stats`).to.not.throw();
        expect(withEmptyStats, `${def.id} threw on an empty stats record`).to.not.throw();
        const allowed = IDLE_WHEN_ABSENT.has(def.id) ? [0] : [null, undefined];
        expect(allowed, `${def.id} invented a value out of nothing`).to.include(def.extract(bare, {}));
      }
    });

    it("every metric's availability gate says no when there is nothing to read", () => {
      const bare: BeszelSystem = { id: "x", name: "X", status: "up", host: "h", info: {} };
      for (const def of buildMetricDefs()) {
        if (!def.available) {
          continue; // always-available metrics fall back inside extract (loadAvg, uptime)
        }
        expect(def.available(undefined, bare), `${def.id} claims to be available without stats`).to.equal(false);
      }
    });
  });

  describe("common.states invariants (v0.16.0)", () => {
    it("every states VALUE is a plain string (React #31 invariant)", () => {
      // A translation object in a `common.states` value takes the whole admin down with
      // React error #31 — the admin renders the value directly as a React child. The
      // fleet standard demands this test next to every states map.
      for (const [label, map] of [
        ["systemStatusStates", systemStatusStates()],
        ["zfsHealthStates", zfsHealthStates()],
        ["containerHealthStates", containerHealthStates()],
      ] as const) {
        for (const [k, v] of Object.entries(map)) {
          expect(typeof v, `${label}[${k}] must be a plain string`).to.equal("string");
        }
      }
    });

    it("every states LABEL comes from the translation, not from a hardcoded word", () => {
      // The mock answers a translation with its key, so a label that never went through
      // `tState` would show up here as the English word it was frozen as.
      expect(systemStatusStates()).to.deep.equal({
        up: "stateUp",
        down: "stateDown",
        paused: "statePaused",
        pending: "statePending",
      });
      expect(zfsHealthStates().UNAVAIL).to.equal("zfsUnavailable");
      expect(containerHealthStates().unhealthy).to.equal("healthUnhealthy");
    });

    it("the container health enum covers every label the adapter can write", () => {
      const written = new Set([...CONTAINER_HEALTH_LABELS, CONTAINER_HEALTH_UNKNOWN]);
      expect(new Set(Object.keys(containerHealthStates()))).to.deep.equal(written);
      // …and the mapping itself: index → word, out-of-range → unknown.
      expect(containerHealthLabel(0)).to.equal("none");
      expect(containerHealthLabel(2)).to.equal("healthy");
      expect(containerHealthLabel(2.5)).to.equal("healthy");
      expect(containerHealthLabel(9)).to.equal(CONTAINER_HEALTH_UNKNOWN);
      expect(containerHealthLabel(-1)).to.equal(CONTAINER_HEALTH_UNKNOWN);
    });

    it("container health is a status datapoint like the other two, not plain text", async () => {
      await manager.updateSystem(testSystem, testStats, testContainers, allMetricsConfig());
      const id = [...adapter.objects.keys()].find(k => /\.containers\.[^.]+\.health$/.test(k))!;
      const common = adapter.objects.get(id)!.common as { role?: string; states?: Record<string, string> };
      expect(common.role, "the adapter knows this value set — it belongs on info.status").to.equal("info.status");
      expect(common.states?.healthy).to.equal("healthHealthy");
    });
  });

  // -----------------------------------------------------------------------
  // v0.16.0 — every dynamic channel has a cleanup rule
  // -----------------------------------------------------------------------

  describe("channel cleanup completeness (v0.16.0)", () => {
    it("switching every metric off leaves no channel behind but info", async () => {
      // The end-to-end form of the rule the two toggle tables express. A new dynamic
      // group that nobody wired into a cleanup table fails here — which is what used to
      // need a seventh hand-written `if`.
      const all = allMetricsConfig({
        metrics_containers: true,
        metrics_gpu: true,
        metrics_gpuDetails: true,
        metrics_extraFs: true,
        metrics_networkInterfaces: true,
        metrics_cpuCores: true,
        metrics_zfs: true,
      });
      await manager.snapshotExistingStates();
      await manager.updateSystem(
        testSystem,
        { ...richStats(), z: { tank: { d: 100, du: 50, rb: 1, wb: 1, h: "ONLINE" } } },
        testContainers,
        all,
      );
      const before = [...adapter.objects.keys()].filter(
        id => id.startsWith("systems.my_server.") && adapter.objects.get(id)!.type === "channel",
      );
      expect(before.length, "the fixture must build a fully populated tree").to.be.greaterThan(8);

      await manager.cleanupMetrics("my_server", noMetricsConfig());
      const left = [...adapter.objects.keys()].filter(
        id => id.startsWith("systems.my_server.") && adapter.objects.get(id)!.type === "channel",
      );
      expect(left, "channels without a cleanup rule").to.deep.equal(["systems.my_server.info"]);
    });
  });

  describe("deleteChannelIfExists", () => {
    it("leaves a debug breadcrumb instead of throwing when the broker refuses", async () => {
      adapter.objects.set("systems.my_server.gpu", { type: "channel", common: {}, native: {} });
      await manager.snapshotExistingStates();
      const debugs: string[] = [];
      adapter.log.debug = (msg: string): void => {
        debugs.push(msg);
      };
      adapter.delObjectAsync = (): Promise<void> => {
        return Promise.reject(new Error("broker is shutting down"));
      };
      // Must not reject — cleanupMetrics runs during startup and a broker hiccup
      // may not abort the whole boot.
      await manager.cleanupMetrics("my_server", allMetricsConfig({ metrics_gpu: false }));
      expect(debugs.some(d => d.includes("deleteChannelIfExists") && d.includes("broker is shutting down"))).to.equal(
        true,
      );
    });
  });

  describe("no preserve anywhere (v0.18.0)", () => {
    it("not a single extendObject call carries a preserve option", async () => {
      const calls: unknown[][] = [];
      const origExtend = adapter.extendObject;
      adapter.extendObject = (...args: unknown[]): Promise<void> => {
        calls.push(args);
        return origExtend(args[0] as string, args[1] as Partial<ObjectDef>);
      };
      manager.prepareForPoll([testSystem]);
      await manager.updateSystem(testSystem, richStats(), testContainers, allMetricsConfig());
      const preserving = calls.filter(c => c[2] !== undefined).map(c => c[0]);
      expect(preserving).to.deep.equal([]);
    });

    it("a Hub rename that keeps the sanitized id ('My Server' → 'MY SERVER') reaches the device name", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server")?.common.name).to.equal("My Server");
      await manager.updateSystem({ ...testSystem, name: "MY SERVER" }, testStats, [], allMetricsConfig());
      expect(adapter.objects.get("systems.my_server")?.common.name).to.equal("MY SERVER");
    });

    it("the device name is the Hub's, run through the display-name sanitizer, with the API-name marker", async () => {
      await manager.updateSystem({ ...testSystem, name: "My\nServer" }, testStats, [], allMetricsConfig());
      const device = adapter.objects.get("systems.my_server");
      expect(device?.common.name).to.equal("My Server");
      expect(device?.native).to.deep.include({ nameSource: "api", id: "sys001", host: "192.168.1.10" });
    });
  });

  // -----------------------------------------------------------------------
  // SEC-6 — dynamic-group id collision disambiguation
  // -----------------------------------------------------------------------

  describe("SEC-6: dynamic-group id collision", () => {
    it("disambiguates two members whose names sanitize to the same id (no overwrite)", async () => {
      const stats = { ...testStats, efs: { "/mnt/data": { d: 100, du: 10 }, "/mnt-data": { d: 200, du: 20 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      const prefix = "systems.my_server.filesystems.";
      const fsIds = new Set(
        [...adapter.objects.keys()].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length).split(".")[0]),
      );
      // "/mnt/data" → "mnt_data" (first, bare); "/mnt-data" → "mnt_data__<hash>"
      expect(fsIds.has("mnt_data")).to.equal(true);
      expect([...fsIds].some(id => /^mnt_data__[0-9a-f]{6}$/.test(id))).to.equal(true);
      expect(fsIds.size).to.equal(2); // both members present — neither overwrote the other
    });

    it("a member with a suffix keeps its datapoints while the other one is not mounted", async () => {
      const both = { "/mnt/data": { d: 100, du: 10 }, "/mnt-data": { d: 200, du: 20 } };
      const run = (efs: SystemStats["efs"]): Promise<void> =>
        manager.updateSystem(testSystem, { ...testStats, efs }, [], allMetricsConfig());
      const used = (): Record<string, unknown> =>
        Object.fromEntries(
          [...adapter.states].filter(([k]) => /filesystems\..*\.disk_used$/.test(k)).map(([k, v]) => [k, v.val]),
        );
      await run(both);
      const before = used();
      expect(Object.values(before)).to.have.members([10, 20]);
      for (const alone of ["/mnt/data", "/mnt-data"] as const) {
        await run({ [alone]: both[alone] });
        expect(used(), alone).to.deep.equal(before);
        await run(both);
        expect(used(), alone).to.deep.equal(before);
      }
    });
  });

  // -----------------------------------------------------------------------
  // SEC-5 — oversized member display name is capped (common.name)
  // -----------------------------------------------------------------------

  describe("SEC-5: oversized member display name", () => {
    it("caps a huge filesystem display name in common.name", async () => {
      const longName = `/${"a".repeat(5000)}`;
      const stats = { ...testStats, efs: { [longName]: { d: 100, du: 10 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig());
      const safeId = internals(manager).sanitize(longName);
      const obj = adapter.objects.get(`systems.my_server.filesystems.${safeId}`);
      const name = obj?.common.name as string;
      expect(name.length).to.be.lessThanOrEqual(201); // 200 + ellipsis, not 5001
    });
  });

  // -----------------------------------------------------------------------
  // H2 — container partial-shrink prunes immediately; only drop-to-zero debounces
  // -----------------------------------------------------------------------

  describe("H2: container partial-shrink prunes immediately (not debounced)", () => {
    const two: BeszelContainer[] = [
      { id: "c1", system: "sys001", name: "nginx", status: "running", health: 2, cpu: 1, memory: 1, image: "n" },
      { id: "c2", system: "sys001", name: "postgres", status: "running", health: 2, cpu: 1, memory: 1, image: "pg" },
    ];

    it("removes one container among others after two polls without it (per-member debounce)", async () => {
      await manager.updateSystem(testSystem, testStats, two, allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.postgres")).to.be.true;

      // postgres gone but nginx remains → kept once, pruned on the second poll.
      await manager.updateSystem(testSystem, testStats, two.slice(0, 1), allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.postgres")).to.be.true;
      await manager.updateSystem(testSystem, testStats, two.slice(0, 1), allMetricsConfig());
      expect(adapter.objects.has("systems.my_server.containers.postgres")).to.be.false;
      expect(adapter.objects.has("systems.my_server.containers.nginx")).to.be.true;
    });
  });

  // -----------------------------------------------------------------------
  // F1 — every dynamic group has a startup cleanup path (regression lock)
  // -----------------------------------------------------------------------

  describe("F1: each dynamic group is pruned when its toggle is turned off at startup", () => {
    // Locks the hand-coded cleanupMetrics branches against drift — the v0.7.2
    // gpuDetails bug was exactly a missing cleanup branch. Adding a new dynamic
    // group means adding a row here AND the matching cleanupMetrics branch.
    const groups: Array<{ toggle: keyof AdapterConfig; channel: string; stats: Partial<SystemStats> }> = [
      { toggle: "metrics_cpuCores", channel: "cpu.cores", stats: { cpus: [10, 20] } },
      { toggle: "metrics_networkInterfaces", channel: "network.interfaces", stats: { ni: { eth0: [1, 2, 3, 4] } } },
      { toggle: "metrics_temperatureDetails", channel: "temperature.sensors", stats: { t: { cpu_pkg: 50 } } },
      { toggle: "metrics_gpu", channel: "gpu", stats: { g: { gpu0: { n: "GPU", u: 10 } } } },
      { toggle: "metrics_extraFs", channel: "filesystems", stats: { efs: { "/mnt": { d: 100, du: 50 } } } },
      { toggle: "metrics_containers", channel: "containers", stats: {} },
    ];

    for (const g of groups) {
      it(`removes '${g.channel}' when ${g.toggle} is off`, async () => {
        const containers: BeszelContainer[] =
          g.toggle === "metrics_containers"
            ? [
                {
                  id: "c1",
                  system: testSystem.id,
                  name: "nginx",
                  status: "running",
                  health: 2,
                  cpu: 1,
                  memory: 1,
                  image: "n",
                },
              ]
            : [];
        await manager.updateSystem(
          testSystem,
          { ...testStats, ...g.stats },
          containers,
          allMetricsConfig({ [g.toggle]: true }),
        );
        expect(adapter.objects.has(`systems.my_server.${g.channel}`), `${g.channel} should be created`).to.be.true;

        await manager.cleanupMetrics("my_server", allMetricsConfig({ [g.toggle]: false }));
        expect(adapter.objects.has(`systems.my_server.${g.channel}`), `${g.channel} should be cleaned up`).to.be.false;
      });
    }
  });

  // -----------------------------------------------------------------------
  // DP — standard-role alignment (value.battery / value.power / info.status)
  // -----------------------------------------------------------------------

  describe("DP: standard-role alignment", () => {
    it("battery.percent uses value.battery, GPU power uses value.power", async () => {
      const stats: SystemStats = { ...testStats, bat: [80, 3], g: { gpu0: { n: "GPU", u: 10, p: 100, pp: 120 } } };
      await manager.updateSystem(testSystem, stats, [], allMetricsConfig({ metrics_gpuDetails: true }));
      expect(adapter.objects.get("systems.my_server.battery.percent")?.common.role).to.equal("value.battery");
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.power")?.common.role).to.equal("value.power");
      expect(adapter.objects.get("systems.my_server.gpu.gpu0.power_package")?.common.role).to.equal("value.power");
    });

    it("info.status uses the info.status role and a common.states map", async () => {
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const status = adapter.objects.get("systems.my_server.info.status");
      expect(status?.common.role).to.equal("info.status");
      // v0.16.0: KEYS are the technical values the state carries, LABELS are translated
      // plain strings (the mock answers a translation with its key).
      expect(status?.common.states).to.deep.equal({
        up: "stateUp",
        down: "stateDown",
        paused: "statePaused",
        pending: "statePending",
      });
    });
  });

  // -----------------------------------------------------------------------
  // Datapoint change counters (v0.11.0) — the numbers behind the
  // "Object tree updated: created N, removed M datapoint(s)" log line.
  // -----------------------------------------------------------------------

  describe("datapoint change counters (v0.11.0)", () => {
    /** Simulate an adapter restart: fresh manager over the SAME object store. */
    async function restart(): Promise<StateManager> {
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      return fresh;
    }

    it("counts every state of a first-ever run as created", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const { created, removed } = manager.takeChangeCounts();
      expect(created).to.equal(adapter.states.size);
      expect(created).to.be.greaterThan(0);
      expect(removed).to.equal(0);
    });

    it("counts nothing on a second poll — the states already exist", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      manager.takeChangeCounts();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });
    });

    it("counts nothing after a plain restart, despite the every-restart role retrofit", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      manager.takeChangeCounts();

      // The retrofit extendObject runs again on a fresh process (createdIds is
      // empty) — it must NOT be reported as newly created datapoints.
      const afterRestart = await restart();
      await afterRestart.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });
    });

    it("counts only the genuinely new datapoints when a toggle is switched on", async () => {
      const off = allMetricsConfig({ metrics_fans: false });
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 900, case_fan: 700 } }, [], off);
      manager.takeChangeCounts();

      const afterRestart = await restart();
      await afterRestart.updateSystem(
        testSystem,
        { ...testStats, f: { cpu_fan: 900, case_fan: 700 } },
        [],
        allMetricsConfig(),
      );
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 2, removed: 0 });
    });

    it("counts the datapoints a switched-off toggle removes at startup", async () => {
      await manager.snapshotExistingStates();
      const twoFans: SystemStats = { ...testStats, f: { cpu_fan: 900, case_fan: 700 } };
      await manager.updateSystem(testSystem, twoFans, [], allMetricsConfig());
      manager.takeChangeCounts();

      // Toggle off → restart → the startup cleanup removes the fan channel.
      const afterRestart = await restart();
      await afterRestart.cleanupMetrics("my_server", allMetricsConfig({ metrics_fans: false }));
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 0, removed: 2 });
    });

    it("removes the ZFS pools with their channel when the toggle is switched off (v0.15.0)", async () => {
      await manager.snapshotExistingStates();
      const pools: SystemStats = { ...testStats, z: { tank: { d: 100, du: 50, rb: 0, wb: 0, h: "ONLINE" } } };
      await manager.updateSystem(testSystem, pools, [], allMetricsConfig());
      manager.takeChangeCounts();

      // Same shape as the fans: the channel holds only dynamic children, so the
      // toggle-off cleanup must delete the whole `zfs` channel — eight pool states go
      // (six readings plus pool_type and raw since v0.19.0).
      const afterRestart = await restart();
      await afterRestart.cleanupMetrics("my_server", allMetricsConfig({ metrics_zfs: false }));
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 0, removed: 8 });
    });

    it("counts the SCALAR datapoints a switched-off toggle removes at startup", async () => {
      // The fan test above exercises the recursive (channel) path; the per-state
      // delete in cleanupMetrics has its own counter call — unguarded until now.
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      manager.takeChangeCounts();

      const afterRestart = await restart();
      // Uptime off: exactly the one scalar state info.uptime goes, and the info channel
      // itself is never deleted — no recursive removal involved.
      await afterRestart.cleanupMetrics("my_server", allMetricsConfig({ metrics_uptime: false }));
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 0, removed: 1 });
    });

    it("counts every datapoint lost with a system that disappeared from the Hub", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      const created = manager.takeChangeCounts().created;

      await manager.cleanupSystems([]);
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: created });
    });

    it("counts a pruned dynamic child (a fan that vanished)", async () => {
      await manager.snapshotExistingStates();
      const twoFans: SystemStats = { ...testStats, f: { cpu_fan: 900, case_fan: 700 } };
      await manager.updateSystem(testSystem, twoFans, [], allMetricsConfig());
      manager.takeChangeCounts();

      await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 900 } }, [], allMetricsConfig());
      expect(manager.takeChangeCounts(), "kept for one poll").to.deep.equal({ created: 0, removed: 0 });
      await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 900 } }, [], allMetricsConfig());
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: 1 });
    });

    it("counts a re-appearing datapoint as created again", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 900 } }, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, f: {} }, [], allMetricsConfig());
      await manager.updateSystem(testSystem, { ...testStats, f: {} }, [], allMetricsConfig()); // pruned now
      manager.takeChangeCounts();

      await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 950 } }, [], allMetricsConfig());
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 1, removed: 0 });
    });

    it("takeChangeCounts resets, so each log line reports one batch only", async () => {
      await manager.snapshotExistingStates();
      await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
      expect(manager.takeChangeCounts().created).to.be.greaterThan(0);
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });
    });

    it("counts the retired-state removals like any other removal", async () => {
      // An install whose 0.17.1 inventory carried the (never populated) peak objects.
      adapter.objects.set("systems.my_server", { type: "device", common: {}, native: {} });
      adapter.objects.set("systems.my_server.cpu.peak", { type: "state", common: {}, native: {} });
      adapter.objects.set("systems.my_server.memory.peak", { type: "state", common: {}, native: {} });

      const fresh = await restart();
      await fresh.removeRetiredStates(["my_server"]);
      expect(fresh.takeChangeCounts()).to.deep.equal({ created: 0, removed: 2 });
    });

    it("stays silent on an install that never had retired states", async () => {
      await manager.snapshotExistingStates();
      await manager.removeRetiredStates([]);
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });

      const afterRestart = await restart();
      await afterRestart.removeRetiredStates([]);
      expect(afterRestart.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });
    });
  });
});

describe("detail collections (v0.17.0)", () => {
  let adapter: ReturnType<typeof createMockAdapter>;
  let manager: StateManager;

  beforeEach(async () => {
    adapter = createMockAdapter();
    manager = managerOf(adapter);
    await manager.snapshotExistingStates();
  });

  const cfg = (over: Partial<AdapterConfig> = {}): AdapterConfig =>
    metricsConfig(false, {
      metrics_zfs: true,
      metrics_zfsDetails: true,
      metrics_smart: true,
      metrics_services: true,
      metrics_servicesDetails: true,
      ...over,
    });

  // The detail writer serves only pools the per-poll summary reported in the same poll —
  // so every poll here carries the pool in `stats.z`, as a real Hub does.
  const poolStats = (): SystemStats => ({ ...richStats(), z: { tank: { d: 100, du: 50, h: "ONLINE" } } });

  const extras = (): SystemExtras => ({
    zfsPools: [
      {
        id: "z1",
        system: "sys-1",
        name: "tank",
        scrubState: "FINISHED",
        scrubErrors: 0,
        vdevs: [{ name: "mirror-0", state: "ONLINE", readErrors: 0, writeErrors: 0, checksumErrors: 2 }],
        datasets: [{ name: "tank/media", used: 1073741824, avail: 2147483648, mountpoint: "/tank/media" }],
      },
    ],
    smartDevices: [
      { id: "s1", system: "sys-1", name: "/dev/sda", state: "PASSED", temperature: 34, hours: 100, cycles: 7 },
    ],
    systemdServices: [
      {
        id: "u1",
        system: "sys-1",
        name: "ssh.service",
        state: 0,
        sub: 1,
        cpu: 1,
        cpuPeak: 2,
        memory: 1048576,
        memPeak: 2097152,
      },
    ],
  });

  it("creates the three trees from the extra collections", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    const ids = [...adapter.objects.keys()];
    expect(ids).to.include("systems.my_server.zfs.tank.scrub_state");
    expect(ids).to.include("systems.my_server.zfs.tank.vdevs.mirror_0.checksum_errors");
    expect(ids).to.include("systems.my_server.zfs.tank.datasets.tank_media.used");
    expect(ids).to.include("systems.my_server.smart.dev_sda.power_on_hours");
    expect(ids).to.include("systems.my_server.services.ssh_service.sub_state");
  });

  it("writes the enum WORD, not the Hub's number", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    expect(adapter.states.get("systems.my_server.services.ssh_service.state")?.val).to.equal("active");
    expect(adapter.states.get("systems.my_server.services.ssh_service.sub_state")?.val).to.equal("running");
  });

  it("converts the byte columns the way the rest of the tree does", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    // 1 GiB used / 2 GiB available, memory in MB like the containers.
    expect(adapter.states.get("systems.my_server.zfs.tank.datasets.tank_media.used")?.val).to.equal(1);
    expect(adapter.states.get("systems.my_server.zfs.tank.datasets.tank_media.avail")?.val).to.equal(2);
    expect(adapter.states.get("systems.my_server.services.ssh_service.memory")?.val).to.equal(1);
  });

  it("a group that was not read this round is left alone, not pruned", async () => {
    // `undefined` means "not fetched" (slow cadence, failed request) — the same rule the
    // containers follow. An empty array would prune; absence must not.
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, {});
    expect([...adapter.objects.keys()]).to.include("systems.my_server.smart.dev_sda.state");
  });

  it("a text column the Hub does not carry reads null (v0.18.0)", async () => {
    const bare: SystemExtras = {
      smartDevices: [{ id: "s2", system: "sys-1", name: "/dev/sdb", state: "PASSED" }],
    };
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, bare);
    expect(adapter.states.get("systems.my_server.smart.dev_sdb.model")?.val).to.be.null;
    expect(adapter.states.get("systems.my_server.smart.dev_sdb.serial")?.val).to.be.null;
  });

  it("a drive that reports no temperature, capacity, hours or cycles gets no such datapoint — 0 is the Hub's 'not reported'", async () => {
    // The Hub writes every column; smartctl's missing temperature arrives as 0 (the Hub UI
    // shows 'unknown' for it), and so do the hours and cycles of an eMMC module.
    const bare: SystemExtras = {
      smartDevices: [{ id: "s2", system: "sys-1", name: "/dev/sdb", state: "PASSED" }],
    };
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, bare);
    expect(adapter.objects.has("systems.my_server.smart.dev_sdb.temperature")).to.be.false;
    expect(adapter.objects.has("systems.my_server.smart.dev_sdb.capacity")).to.be.false;
    expect(adapter.objects.has("systems.my_server.smart.dev_sdb.power_on_hours")).to.be.false;
    expect(adapter.objects.has("systems.my_server.smart.dev_sdb.power_cycles")).to.be.false;

    // An older version filled both with 0: they go with the first reading.
    const id = "systems.my_server.smart.dev_sdb.power_on_hours";
    adapter.objects.set(id, { type: "state", common: { name: "x", type: "number" }, native: {} });
    const upgraded = managerOf(adapter);
    await upgraded.snapshotExistingStates();
    await upgraded.updateSystem(testSystem, poolStats(), [], cfg(), true, bare);
    expect(adapter.objects.has(id)).to.be.false;

    // Once reported, the datapoint exists; a later missing reading is null, not 0 °C.
    const hot: SystemExtras = {
      smartDevices: [{ id: "s2", system: "sys-1", name: "/dev/sdb", state: "PASSED", temperature: 41 }],
    };
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, hot);
    expect(adapter.states.get("systems.my_server.smart.dev_sdb.temperature")?.val).to.equal(41);
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, bare);
    expect(adapter.states.get("systems.my_server.smart.dev_sdb.temperature")?.val).to.be.null;
  });

  it("a counter carries no unit field at all — not an empty one (v0.18.0)", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    for (const id of [
      "systems.my_server.zfs.tank.scrub_errors",
      "systems.my_server.zfs.tank.vdevs.mirror_0.checksum_errors",
      "systems.my_server.smart.dev_sda.power_cycles",
    ]) {
      expect(adapter.objects.get(id)?.common, id).to.not.have.property("unit");
    }
  });

  it("clears the unit placeholder v0.17.x stored on a counter with ONE full write (v0.18.0)", async () => {
    // `extendObject` merges: a key the new common no longer carries stays, and null would
    // be stored as null. The stored object keeps everything else it holds (`custom`).
    const stored = {
      type: "state",
      common: {
        name: "Power cycles",
        type: "number",
        role: "value",
        unit: "",
        custom: { "history.0": { enabled: true } },
      },
      native: { apiNamed: true },
    };
    adapter.objects.set("systems.my_server.smart.dev_sda.power_cycles", stored);
    adapter.objects.set("systems.my_server.smart.dev_sda.temperature", {
      type: "state",
      common: { type: "number", role: "value.temperature", unit: "°C" },
      native: {},
    });
    await manager.snapshotExistingStates();
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    expect(adapter.setObjectCalls).to.deep.equal(["beszel.0.systems.my_server.smart.dev_sda.power_cycles"]);
    const repaired = adapter.objects.get("systems.my_server.smart.dev_sda.power_cycles");
    expect(repaired?.common).to.not.have.property("unit");
    expect(repaired?.common.custom).to.deep.equal({ "history.0": { enabled: true } });
    expect(repaired?.common.role).to.equal("value");
    // A unit the store carries and the common carries too is a plain merge.
    expect(adapter.objects.get("systems.my_server.smart.dev_sda.temperature")?.common.unit).to.equal("°C");
    // Once repaired, the next touch (after a restart) is the ordinary merge again.
    manager = managerOf(adapter);
    await manager.snapshotExistingStates();
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    expect(adapter.setObjectCalls).to.have.length(1);
  });

  it("leaves a stored empty unit alone while the current common carries a unit of its own", async () => {
    adapter.objects.set("systems.my_server.smart.dev_sda.temperature", {
      type: "state",
      common: { type: "number", role: "value.temperature", unit: "" },
      native: {},
    });
    await manager.snapshotExistingStates();
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    expect(adapter.setObjectCalls).to.deep.equal([]);
    expect(adapter.objects.get("systems.my_server.smart.dev_sda.temperature")?.common.unit).to.equal("°C");
  });

  it("an EMPTY result prunes — that is a real 'nothing there'", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, { smartDevices: [] });
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, { smartDevices: [] });
    expect([...adapter.objects.keys()].filter(id => id.startsWith("systems.my_server.smart"))).to.deep.equal([]);
  });

  it("a DOWN system keeps its systemd units — the Hub sweeps their rows 20 minutes after the last sample", async () => {
    // `systemd_services` is a live table: for a system that is down the Hub returns a
    // SUCCESSFUL empty list once the sweep ran. That is not "the units are gone".
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    const down = { ...testSystem, status: "down" as const };
    await manager.updateSystem(down, undefined, [], cfg(), true, { systemdServices: [] });
    await manager.updateSystem(down, undefined, [], cfg(), true, { systemdServices: [] });
    expect([...adapter.objects.keys()]).to.include("systems.my_server.services.ssh_service.state");
    expect(adapter.states.get("systems.my_server.services.ssh_service.state")?.val).to.equal("active");
  });

  it("a DOWN system still loses a SMART device that really vanished — those rows are not swept", async () => {
    // (Pool membership comes from the per-poll `stats.z` group, so the ZFS details
    // never prune a pool on their own — with no reading the pools simply freeze.)
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    const down = { ...testSystem, status: "down" as const };
    await manager.updateSystem(down, undefined, [], cfg(), true, { smartDevices: [], zfsPools: [] });
    await manager.updateSystem(down, undefined, [], cfg(), true, { smartDevices: [], zfsPools: [] });
    const ids = [...adapter.objects.keys()];
    expect(ids.filter(id => id.startsWith("systems.my_server.smart"))).to.deep.equal([]);
    expect(ids).to.include("systems.my_server.zfs.tank.scrub_state");
  });

  it("the units of a system that comes back UP are reconciled again", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    const down = { ...testSystem, status: "down" as const };
    await manager.updateSystem(down, undefined, [], cfg(), true, { systemdServices: [] });
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, { systemdServices: [] });
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, { systemdServices: [] });
    expect([...adapter.objects.keys()].filter(id => id.startsWith("systems.my_server.services"))).to.deep.equal([]);
  });

  it("each toggle gates its own group", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg({ metrics_smart: false }), true, extras());
    const ids = [...adapter.objects.keys()];
    expect(
      ids.some(id => id.startsWith("systems.my_server.smart")),
      "smart off",
    ).to.equal(false);
    expect(ids).to.include("systems.my_server.services.ssh_service.state");
  });

  it("the ZFS details follow their base toggle", async () => {
    // The base off must take the detail with it — `effectiveConfig` enforces the same
    // grey-out the admin shows, so a detail can never create states on its own.
    await manager.updateSystem(testSystem, poolStats(), [], cfg({ metrics_zfs: false }), true, extras());
    expect([...adapter.objects.keys()].some(id => id.includes(".zfs.tank.scrub_state"))).to.equal(false);
  });

  it("the services details follow their base toggle", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg({ metrics_services: false }), true, extras());
    expect([...adapter.objects.keys()].some(id => id.startsWith("systems.my_server.services."))).to.equal(false);
  });

  it("switching the ZFS DETAILS off at startup clears them but keeps the pool", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    await manager.cleanupMetrics("my_server", cfg({ metrics_zfsDetails: false }));
    const ids = [...adapter.objects.keys()];
    expect(
      ids.some(id => id.includes("zfs.tank.scrub_state")),
      "scrub gone",
    ).to.equal(false);
    expect(
      ids.some(id => id.includes("zfs.tank.vdevs")),
      "vdevs gone",
    ).to.equal(false);
    expect(
      ids.some(id => id.includes("zfs.tank.datasets")),
      "datasets gone",
    ).to.equal(false);
    expect(ids, "the pool channel itself stays").to.include("systems.my_server.zfs.tank");
  });

  it("switching the service details off at startup removes the whole channel", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    await manager.cleanupMetrics("my_server", cfg({ metrics_servicesDetails: false }));
    expect([...adapter.objects.keys()].some(id => id.startsWith("systems.my_server.services"))).to.equal(false);
  });

  it("switching SMART off at startup removes the whole channel", async () => {
    await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
    await manager.cleanupMetrics("my_server", cfg({ metrics_smart: false }));
    expect([...adapter.objects.keys()].some(id => id.startsWith("systems.my_server.smart"))).to.equal(false);
  });

  it("a pool the DETAIL records do not mention survives — the minute poll owns that level", async () => {
    // Two pruners on `<sys>.zfs` would fight: the detail collection refreshes hourly, so
    // a pool the summary already knows would vanish and come back every 15 minutes.
    await manager.updateSystem(
      testSystem,
      {
        ...poolStats(),
        z: { tank: { d: 100, du: 50, rb: 0, wb: 0, h: "ONLINE" }, spare: { d: 10, du: 1, rb: 0, wb: 0, h: "ONLINE" } },
      },
      [],
      cfg(),
      true,
      extras(),
    );
    const ids = [...adapter.objects.keys()];
    expect(ids, "the pool without a detail record stays").to.include("systems.my_server.zfs.spare.disk_percent");
    expect(ids, "and the one with details got them").to.include("systems.my_server.zfs.tank.scrub_state");
  });

  it("the new value lists carry the TRANSLATED label, not a hardcoded English word", () => {
    // The i18n mock echoes the key, so a label that still reads "Passed" is a hardcoded
    // string — exactly the half of the fleet standard that plain-string alone misses.
    expect(smartStates().PASSED).to.equal("smartPassed");
    expect(smartStates().FAILED).to.equal("smartFailed");
    expect(scrubStates().SCANNING).to.equal("scrubScanning");
    expect(serviceStates().active).to.equal("svcActive");
    expect(serviceSubStates().running).to.equal("subRunning");
  });

  it("the two paths hand out the SAME leaf definition for a detail datapoint", async () => {
    // Sentinel proof, like the one for the interface leaves: replace one table entry and
    // demand that creation AND refresh deliver the replacement. A dropped call line leaves
    // gate, linter and type check green (fakeroku lesson).
    const original = LEAF_COMMONS.smartHours;
    const sentinel = (): ioBroker.StateCommon => ({
      name: { en: "sentinel" },
      type: "number",
      role: "value",
      read: true,
      write: false,
      unit: "sentinel-h",
    });
    (LEAF_COMMONS as Record<string, unknown>).smartHours = sentinel;
    try {
      await manager.updateSystem(testSystem, poolStats(), [], cfg(), true, extras());
      expect(
        adapter.objects.get("systems.my_server.smart.dev_sda.power_on_hours")?.common.unit,
        "creation path must read the table",
      ).to.equal("sentinel-h");

      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await fresh.updateSystem(testSystem, undefined, [], cfg(), true, {});
      expect(
        adapter.objects.get("systems.my_server.smart.dev_sda.power_on_hours")?.common.unit,
        "refresh path must read the table too",
      ).to.equal("sentinel-h");
    } finally {
      (LEAF_COMMONS as Record<string, unknown>).smartHours = original;
    }
  });

  it("the two enum label tables floor and fall back like the container health does", () => {
    expect(serviceStateLabel(0)).to.equal("active");
    expect(serviceStateLabel(2)).to.equal("failed");
    expect(serviceStateLabel(2.7), "a fractional index must not fall through").to.equal("failed");
    expect(serviceStateLabel(99)).to.equal("unknown");
    expect(serviceSubLabel(1)).to.equal("running");
    expect(serviceSubLabel(-1)).to.equal("unknown");
  });

  it("every new value list is plain strings — a translation object takes the admin down", () => {
    for (const [label, states] of [
      ["scrub", scrubStates()],
      ["smart", smartStates()],
      ["service state", serviceStates()],
      ["service sub-state", serviceSubStates()],
    ] as [string, Record<string, string>][]) {
      for (const [key, value] of Object.entries(states)) {
        expect(typeof value, `${label}.${key} must be a plain string (React #31)`).to.equal("string");
      }
    }
    expect(Object.keys(scrubStates()), "keys are the words the Hub stores (NONE never arrives)").to.deep.equal([
      "SCANNING",
      "FINISHED",
      "CANCELED",
    ]);
    expect(Object.keys(smartStates())).to.deep.equal(["PASSED", "WARNING", "FAILED", "UNKNOWN"]);
    expect(Object.keys(serviceStates())).to.deep.equal([...SERVICE_STATE_LABELS, "unknown"]);
    expect(Object.keys(serviceSubStates())).to.deep.equal([...SERVICE_SUB_LABELS]);
  });
});

describe("markAllOffline / knownSystemIds", () => {
  it("resets every known system's info.online to false", async () => {
    const adapter = createMockAdapter();
    const { objects, states } = adapter;
    const sm = managerOf(adapter);
    objects.set("systems.server_a.info.online", { type: "state", common: {}, native: {} });
    objects.set("systems.server_b.info.online", { type: "state", common: {}, native: {} });
    states.set("systems.server_a.info.online", { val: true, ack: true });
    states.set("systems.server_b.info.online", { val: true, ack: true });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(states.get("systems.server_a.info.online")).toEqual({ val: false, ack: true });
    expect(states.get("systems.server_b.info.online")).toEqual({ val: false, ack: true });
  });

  it("never writes an online state that has no object behind it", async () => {
    const adapter = createMockAdapter();
    const { states } = adapter;
    const sm = managerOf(adapter);
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(states.size).to.equal(0);
  });

  it("takes the fleet rollup down with it, but only where the states exist", async () => {
    const adapter = createMockAdapter();
    const { objects, states } = adapter;
    const sm = managerOf(adapter);
    objects.set("info.systemsOnline", { type: "state", common: {}, native: {} });
    objects.set("info.systemsAllOnline", { type: "state", common: {}, native: {} });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(states.get("info.systemsOnline")).toEqual({ val: 0, ack: true });
    expect(states.get("info.systemsAllOnline")).toEqual({ val: false, ack: true });
    // systemsTotal stays: the last known count is still the best estimate.
    expect(states.has("info.systemsTotal")).toBe(false);
  });

  it("leaves every other state untouched", async () => {
    const adapter = createMockAdapter();
    const { objects, states } = adapter;
    const sm = managerOf(adapter);
    objects.set("systems.server_a.info.online", { type: "state", common: {}, native: {} });
    objects.set("systems.server_a.cpu.usage", { type: "state", common: {}, native: {} });
    states.set("systems.server_a.cpu.usage", { val: 42, ack: true });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(states.get("systems.server_a.cpu.usage")).toEqual({ val: 42, ack: true });
  });

  it("writes the info.status object ONCE per start — the offline reset is its refresh, the first poll skips it (v0.18.0)", async () => {
    const adapter = createMockAdapter();
    const { objects } = adapter;
    const sm = managerOf(adapter);
    objects.set("systems.my_server", { type: "device", common: { name: "My Server" }, native: { id: "sys001" } });
    objects.set("systems.my_server.info.online", { type: "state", common: {}, native: {} });
    objects.set("systems.my_server.info.status", { type: "state", common: { states: { up: "up" } }, native: {} });
    await sm.snapshotExistingStates();
    const writes: string[] = [];
    const origExtend = adapter.extendObject;
    adapter.extendObject = async (...args): Promise<void> => {
      writes.push(args[0]);
      return origExtend(...args);
    };

    await sm.markAllOffline();
    expect(writes.filter(id => id === "systems.my_server.info.status")).to.have.lengthOf(1);
    // The reset carries the complete object, not just the value list.
    const common = objects.get("systems.my_server.info.status")!.common as {
      states?: object;
      role?: string;
      name?: unknown;
    };
    expect(Object.keys(common.states ?? {})).to.deep.equal(["up", "down", "paused", "pending"]);
    expect(common.role).to.equal("info.status");
    expect(common.name).to.deep.equal({ en: "status", de: "status_de" });

    sm.prepareForPoll([testSystem]);
    await sm.updateSystem(testSystem, testStats, [], allMetricsConfig());
    expect(writes.filter(id => id === "systems.my_server.info.status")).to.have.lengthOf(1);
    expect(adapter.states.get("systems.my_server.info.status")?.val).to.equal("up");
  });

  it("knownSystemIds returns every system that has an info.online state — snapshot and polls alike", async () => {
    const adapter = createMockAdapter();
    // From a previous run: an existing system the snapshot finds.
    adapter.objects.set("systems.old_box", { type: "device", common: { name: "Old Box" }, native: {} });
    adapter.objects.set("systems.old_box.info.online", { type: "state", common: {}, native: {} });
    const sm = managerOf(adapter);
    await sm.snapshotExistingStates();
    expect(sm.knownSystemIds()).toEqual(["systems.old_box"]);

    const systems: BeszelSystem[] = [
      { id: "s1", name: "Server A", status: "up", host: "h1", info: {} },
      { id: "s2", name: "Server B", status: "up", host: "h2", info: {} },
    ];
    sm.prepareForPoll(systems);
    for (const sys of systems) {
      await sm.updateSystem(sys, undefined, [], allMetricsConfig());
    }
    expect(sm.knownSystemIds().sort()).toEqual(["systems.old_box", "systems.server_a", "systems.server_b"]);
  });

  it("knownSystemIds survives a transient empty system list from the Hub", async () => {
    // The Hub briefly reporting zero systems used to clear the list — the next failure
    // or the shutdown then wrote no offline state and every device stayed green.
    const adapter = createMockAdapter();
    const sm = managerOf(adapter);
    const sys: BeszelSystem = { id: "s1", name: "Server A", status: "up", host: "h1", info: {} };
    sm.prepareForPoll([sys]);
    await sm.updateSystem(sys, undefined, [], allMetricsConfig());
    sm.prepareForPoll([]);
    expect(sm.knownSystemIds()).toEqual(["systems.server_a"]);
  });

  it("knownSystemIds forgets a system the cleanup removed", async () => {
    const adapter = createMockAdapter();
    const sm = managerOf(adapter);
    const a: BeszelSystem = { id: "s1", name: "Server A", status: "up", host: "h1", info: {} };
    const b: BeszelSystem = { id: "s2", name: "Server B", status: "up", host: "h2", info: {} };
    sm.prepareForPoll([a]);
    await sm.updateSystem(a, undefined, [], allMetricsConfig());
    // Next poll: the Hub only knows B any more.
    sm.prepareForPoll([b]);
    await sm.updateSystem(b, undefined, [], allMetricsConfig());
    await sm.cleanupSystems([b.name]);
    expect(sm.knownSystemIds()).toEqual(["systems.server_b"]);
  });
});

describe("info.status keeps what the Hub reported last", () => {
  const ID = "systems.server_a.info.status";
  const LABELS = { up: "stateUp", down: "stateDown", paused: "statePaused", pending: "statePending" };

  it("leaves the value alone while nobody reads, and takes the retired fifth value off the list", async () => {
    const adapter = createMockAdapter();
    const { objects, states } = adapter;
    const sm = managerOf(adapter);
    objects.set(ID, {
      type: "state",
      // The list 0.19.0 wrote; a merge would keep the value the current list no longer has.
      common: {
        states: { up: "Online", down: "Offline", paused: "Paused", pending: "Pending", unknown: "Unknown" },
        custom: { "history.0": { enabled: true } },
      },
      native: {},
    });
    objects.set("systems.server_a.info.online", { type: "state", common: {}, native: {} });
    states.set(ID, { val: "up", ack: true });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(states.get("systems.server_a.info.online")).toEqual({ val: false, ack: true });
    expect(states.get(ID)).toEqual({ val: "up", ack: true });
    expect(objects.get(ID)?.common.states).toEqual(LABELS);
    expect(objects.get(ID)?.common.custom).toEqual({ "history.0": { enabled: true } });
    expect(adapter.setObjectCalls).toEqual([`beszel.0.${ID}`]);
  });

  it("takes a stored list that is null for none", async () => {
    const adapter = createMockAdapter();
    const sm = managerOf(adapter);
    adapter.objects.set(ID, { type: "state", common: { states: null }, native: {} });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(adapter.setObjectCalls).toEqual([]);
  });

  it("merges as usual where the list is the current one", async () => {
    const adapter = createMockAdapter();
    const sm = managerOf(adapter);
    adapter.objects.set(ID, { type: "state", common: { states: { ...LABELS } }, native: {} });
    await sm.snapshotExistingStates();

    await sm.markAllOffline();

    expect(adapter.setObjectCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// v0.19.0 — what a Hub >= 0.19.0 really sends (json/v2 zeros, btrfs pools), and the
// object-tree rules built on it
// ---------------------------------------------------------------------------

describe("StateManager — v0.19.0 wire and tree rules", () => {
  let adapter: MockAdapter;
  let manager: StateManager;

  beforeEach(async () => {
    adapter = createMockAdapter();
    manager = managerOf(adapter);
    await manager.snapshotExistingStates();
  });

  const has = (id: string): boolean => adapter.objects.has(`systems.my_server.${id}`);
  const val = (id: string): unknown => adapter.states.get(`systems.my_server.${id}`)?.val;

  it("a Hub >= 0.19.0 sends `s: 0` / `mz: 0` / `mb: 0` for hardware that is not there — no datapoint for it", async () => {
    const v2Zeros: SystemStats = { ...testStats, s: 0, su: 0, mz: 0, mb: 0 };
    await manager.updateSystem(testSystem, v2Zeros, [], allMetricsConfig());
    expect(has("memory.swap_total")).to.be.false;
    expect(has("memory.swap_used")).to.be.false;
    expect(has("memory.zfs_arc")).to.be.false;
    expect(has("memory.buffers")).to.be.false;
  });

  it("swap/ARC datapoints an older version created on such a host go after two polls", async () => {
    await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
    expect(has("memory.swap_total")).to.be.true;
    const v2Zeros: SystemStats = { ...testStats, s: 0, su: 0, mz: 0 };
    await manager.updateSystem(testSystem, v2Zeros, [], allMetricsConfig());
    expect(has("memory.swap_total"), "one sample keeps it").to.be.true;
    await manager.updateSystem(testSystem, v2Zeros, [], allMetricsConfig());
    expect(has("memory.swap_total")).to.be.false;
    expect(has("memory.zfs_arc")).to.be.false;
  });

  it("the root disk name and the service counters go when the systems row stops carrying them", async () => {
    const withName = { ...testSystem, info: { ...testSystem.info, rdn: "nvme-root" } };
    await manager.updateSystem(withName, testStats, [], allMetricsConfig());
    expect(val("disk.name")).to.equal("nvme-root");
    expect(val("info.services_total")).to.equal(10);
    const without = { ...testSystem, info: { ...testSystem.info, rdn: undefined, sv: undefined } };
    await manager.updateSystem(without, testStats, [], allMetricsConfig());
    expect(has("disk.name")).to.be.false;
    expect(has("info.services_total")).to.be.false;
    expect(has("info.services_failed")).to.be.false;
  });

  it("…but a PAUSED system keeps them (its blank info is no verdict)", async () => {
    const withName = { ...testSystem, info: { ...testSystem.info, rdn: "nvme-root" } };
    await manager.updateSystem(withName, testStats, [], allMetricsConfig());
    await manager.updateSystem({ ...testSystem, status: "paused", info: { u: 0 } }, undefined, [], allMetricsConfig());
    expect(val("disk.name")).to.equal("nvme-root");
    expect(val("info.services_total")).to.equal(10);
  });

  it("a btrfs pool (Beszel 0.20.0) keeps its key as id, shows its label, and says what it is", async () => {
    const btrfs: SystemStats = {
      ...testStats,
      z: {
        "b:1c2d3e4f-aaaa-bbbb-cccc-000000000001": { n: "data", d: 1862, du: 931, h: "ONLINE", raw: false },
        tank: { d: 7452, du: 3726, h: "ONLINE", raw: false },
      },
    };
    await manager.updateSystem(testSystem, btrfs, [], allMetricsConfig({ metrics_zfs: true }));
    const pool = "zfs.b_1c2d3e4f_aaaa_bbbb_cccc_000000000001";
    expect(adapter.objects.get(`systems.my_server.${pool}`)?.common.name, "label, not the UUID key").to.equal("data");
    expect(val(`${pool}.pool_type`)).to.equal("btrfs");
    expect(val("zfs.tank.pool_type")).to.equal("zfs");
    expect(val(`${pool}.raw`)).to.equal(false);
    expect(val(`${pool}.disk_percent`)).to.equal(50);
  });

  it("raw capacity (btrfs without filesystem figures) gives no percentage — and removes an old one", async () => {
    const key = "b:0000-raw";
    const cooked: SystemStats = { ...testStats, z: { [key]: { n: "raid1", d: 100, du: 40, h: "ONLINE" } } };
    await manager.updateSystem(testSystem, cooked, [], allMetricsConfig({ metrics_zfs: true }));
    expect(has("zfs.b_0000_raw.disk_percent")).to.be.true;
    const raw: SystemStats = { ...testStats, z: { [key]: { n: "raid1", d: 200, du: 80, h: "ONLINE", raw: true } } };
    await manager.updateSystem(testSystem, raw, [], allMetricsConfig({ metrics_zfs: true }));
    expect(has("zfs.b_0000_raw.disk_percent")).to.be.false;
    expect(val("zfs.b_0000_raw.raw")).to.equal(true);
    expect(val("zfs.b_0000_raw.disk_total")).to.equal(200);
  });

  const zfsCfg = allMetricsConfig({ metrics_zfs: true, metrics_zfsDetails: true });

  it("pool details land only on pools the summary reported in the same poll, under its id", async () => {
    const detail = (name: string): SystemExtras => ({
      zfsPools: [
        { id: `z-${name}`, system: "sys001", name, scrubState: "FINISHED", scrubErrors: 0, vdevs: [], datasets: [] },
      ],
    });
    // The `zfs_pools` row of a pool the summary no longer reports outlives it on the Hub.
    await manager.updateSystem(testSystem, { ...testStats, z: {} }, [], zfsCfg, true, detail("gone"));
    expect(has("zfs.gone")).to.be.false;
    // No stats record this poll (system down) → the details freeze, nothing is created.
    await manager.updateSystem({ ...testSystem, status: "down" }, undefined, [], zfsCfg, true, detail("tank"));
    expect(has("zfs.tank")).to.be.false;
    // Reported → written under the summary's id.
    await manager.updateSystem(
      testSystem,
      { ...testStats, z: { tank: { d: 1, du: 0 } } },
      [],
      zfsCfg,
      true,
      detail("tank"),
    );
    expect(val("zfs.tank.scrub_state")).to.equal("FINISHED");
    expect(val("zfs.tank.scrub_errors")).to.equal(0);
  });

  it("a pool without a scrub record (btrfs; ZFS never scrubbed) has no scrub datapoints — old ones go", async () => {
    const z = { tank: { d: 1, du: 0 } };
    await manager.updateSystem(testSystem, { ...testStats, z }, [], zfsCfg, true, {
      zfsPools: [
        { id: "z1", system: "sys001", name: "tank", scrubState: "FINISHED", scrubErrors: 0, vdevs: [], datasets: [] },
      ],
    });
    expect(has("zfs.tank.scrub_state")).to.be.true;
    await manager.updateSystem(testSystem, { ...testStats, z }, [], zfsCfg, true, {
      zfsPools: [{ id: "z1", system: "sys001", name: "tank", vdevs: [], datasets: [] }],
    });
    expect(has("zfs.tank.scrub_state")).to.be.false;
    expect(has("zfs.tank.scrub_progress")).to.be.false;
    expect(has("zfs.tank.scrub_errors")).to.be.false;
  });

  it("a btrfs device list uses MISSING/UNKNOWN in the value list; a dataset without used/avail reads 0", async () => {
    const z = { "b:x": { n: "data", d: 1, du: 0 } };
    await manager.updateSystem(testSystem, { ...testStats, z }, [], zfsCfg, true, {
      zfsPools: [
        {
          id: "z1",
          system: "sys001",
          name: "b:x",
          vdevs: [{ name: "devid 2", state: "MISSING", readErrors: 0, writeErrors: 0, checksumErrors: 0 }],
          datasets: [{ name: "tank/full" }],
        },
      ],
    });
    expect(adapter.objects.get("systems.my_server.zfs.b_x.vdevs.devid_2.state")?.common.states).to.have.property(
      "MISSING",
    );
    expect(adapter.objects.get("systems.my_server.zfs.b_x.health")?.common.states).to.have.property("UNKNOWN");
    expect(val("zfs.b_x.datasets.tank_full.used")).to.equal(0);
    expect(val("zfs.b_x.datasets.tank_full.avail")).to.equal(0);
  });

  it("a GPU without dedicated memory (iGPU) has no memory datapoints; old ones go after two polls", async () => {
    await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
    expect(has("gpu.gpu0.memory_total")).to.be.true;
    const igpu: SystemStats = { ...testStats, g: { gpu0: { n: "Intel UHD", u: 5, p: 3 } } };
    await manager.updateSystem(testSystem, igpu, [], allMetricsConfig());
    expect(has("gpu.gpu0.memory_total"), "one sample keeps it").to.be.true;
    await manager.updateSystem(testSystem, igpu, [], allMetricsConfig());
    expect(has("gpu.gpu0.memory_total")).to.be.false;
    expect(has("gpu.gpu0.memory_used")).to.be.false;
    expect(val("gpu.gpu0.power")).to.equal(3);
  });

  it("package power exists only above 0 W: json/v2 sends pp 0 for every GPU without a package sensor", async () => {
    // Hub >= 0.19.0: `pp` is omitempty and arrives as 0 (NVIDIA); a Hub before 0.19.0 leaves it out.
    const nvidiaV2: SystemStats = {
      ...testStats,
      g: { gpu0: { n: "NVIDIA", u: 40, mu: 1024, mt: 8192, p: 120, pp: 0 } },
    };
    await manager.updateSystem(testSystem, nvidiaV2, [], allMetricsConfig());
    expect(has("gpu.gpu0.power_package"), "v2 zero").to.be.false;
    const nvidiaV1: SystemStats = { ...testStats, g: { gpu0: { n: "NVIDIA", u: 40, mu: 1024, mt: 8192, p: 120 } } };
    await manager.updateSystem(testSystem, nvidiaV1, [], allMetricsConfig());
    expect(has("gpu.gpu0.power_package"), "v1 absent").to.be.false;
    const intel: SystemStats = { ...testStats, g: { gpu0: { n: "Intel Arc", u: 30, p: 12, pp: 18.5 } } };
    await manager.updateSystem(testSystem, intel, [], allMetricsConfig());
    expect(val("gpu.gpu0.power_package")).to.equal(18.5);
    await manager.updateSystem(
      testSystem,
      { ...intel, g: { gpu0: { ...intel.g!.gpu0, pp: 0 } } },
      [],
      allMetricsConfig(),
    );
    expect(has("gpu.gpu0.power_package"), "one sample keeps it").to.be.true;
    await manager.updateSystem(
      testSystem,
      { ...intel, g: { gpu0: { ...intel.g!.gpu0, pp: 0 } } },
      [],
      allMetricsConfig(),
    );
    expect(has("gpu.gpu0.power_package")).to.be.false;
  });

  it("a member missing for ONE sample is kept — no delete-and-recreate that loses its history settings", async () => {
    await manager.updateSystem(
      testSystem,
      { ...testStats, f: { cpu_fan: 900, case_fan: 700 } },
      [],
      allMetricsConfig(),
    );
    await manager.updateSystem(testSystem, { ...testStats, f: { cpu_fan: 900 } }, [], allMetricsConfig());
    await manager.updateSystem(
      testSystem,
      { ...testStats, f: { cpu_fan: 900, case_fan: 710 } },
      [],
      allMetricsConfig(),
    );
    expect(manager.takeChangeCounts().removed).to.equal(0);
    expect(val("fans.case_fan")).to.equal(710);
  });

  it("which colliding member keeps the bare id does not depend on the Hub's order", async () => {
    await manager.updateSystem(testSystem, { ...testStats, f: { "fan-1": 100 } }, [], allMetricsConfig());
    // A second fan sanitizes to the same segment and is listed FIRST now.
    await manager.updateSystem(testSystem, { ...testStats, f: { fan_1: 200, "fan-1": 101 } }, [], allMetricsConfig());
    expect(val("fans.fan_1"), "the existing member keeps its datapoint").to.equal(101);
    const suffixed = [...adapter.states.keys()].find(k => /fans\.fan_1__[0-9a-f]{6}$/.test(k));
    expect(suffixed && adapter.states.get(suffixed)?.val).to.equal(200);
  });

  it("a sensor the user records stays with its channels, the unrecorded one goes", async () => {
    adapter.config.deleteRecordedStates = false;
    const cfg = allMetricsConfig({ metrics_temperatureDetails: true });
    await manager.updateSystem(testSystem, { ...testStats, t: { cpu: 40, nvme: 30 } }, [], cfg);
    adapter.objects.get("systems.my_server.temperature.sensors.cpu")!.common.custom = { "sql.0": { enabled: true } };
    manager.takeChangeCounts();
    for (let n = 0; n < 4; n++) {
      await manager.updateSystem(testSystem, { ...testStats, t: undefined }, [], cfg);
    }
    expect(has("temperature.sensors.cpu")).to.be.true;
    expect(has("temperature.sensors")).to.be.true;
    expect(has("temperature.sensors.nvme")).to.be.false;
    const removed = manager.takeChangeCounts().removed;
    // nvme and the two aggregates — not the kept one.
    expect(removed).to.equal(3);
  });

  it("a container that is re-created (new Docker id) stays in its channel", async () => {
    const c = (id: string): BeszelContainer => ({
      id,
      system: "sys001",
      name: "web",
      status: "Up 3 hours",
      health: 2,
      cpu: 1,
      memory: 10,
      image: "nginx",
    });
    const cfg = allMetricsConfig({ metrics_containers: true });
    await manager.updateSystem(testSystem, testStats, [c("aaaa1111")], cfg);
    await manager.updateSystem(testSystem, testStats, [c("bbbb2222")], cfg);
    expect(has("containers.web")).to.be.true;
    expect([...adapter.objects.keys()].filter(k => k.includes(".containers.web__"))).to.deep.equal([]);
  });

  describe("a system keeps its id for as long as the Hub has it", () => {
    const poll = async (m: StateManager, systems: BeszelSystem[]): Promise<void> => {
      m.prepareForPoll(systems);
      await m.cleanupSystems(systems.map(s => s.name));
      for (const system of systems) {
        await m.updateSystem(system, testStats, [], allMetricsConfig());
      }
    };
    const devices = (): string[] =>
      [...adapter.objects.keys()].filter(k => /^systems\.[^.]+$/.test(k) && adapter.objects.get(k)?.type === "device");
    const renamed = { ...testSystem, name: "Rack One" };

    it("a rename on the Hub changes only the name — tree, recording and settings stay", async () => {
      const infos: string[] = [];
      adapter.log.info = (m: string): void => {
        infos.push(m);
      };
      await poll(manager, [testSystem]);
      const cpu = adapter.objects.get("systems.my_server.cpu.usage")!;
      cpu.common.custom = { "history.0": { enabled: true } };
      manager.takeChangeCounts();

      await poll(manager, [renamed]);
      await poll(manager, [renamed]);

      expect(devices()).to.deep.equal(["systems.my_server"]);
      expect(adapter.objects.get("systems.my_server")?.common.name).to.equal("Rack One");
      expect(
        (adapter.objects.get("systems.my_server.cpu.usage")?.common as Record<string, unknown>).custom,
      ).to.deep.equal({ "history.0": { enabled: true } });
      expect(manager.takeChangeCounts()).to.deep.equal({ created: 0, removed: 0 });
      expect(infos.filter(m => m.includes("renamed on the Hub"))).to.have.lengthOf(1);
      expect(infos.join()).to.include("systems.my_server");
    });

    it("the id survives a rename that happened while the adapter was stopped", async () => {
      await poll(manager, [testSystem]);
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await poll(fresh, [renamed]);
      expect(devices()).to.deep.equal(["systems.my_server"]);
      expect(adapter.objects.get("systems.my_server")?.common.name).to.equal("Rack One");
    });

    it("another system that gets the old name later has its own id, never the first one's tree", async () => {
      await poll(manager, [testSystem]);
      const other = { ...testSystem, id: "aaa-first-by-id" };
      await poll(manager, [other, renamed]);
      expect(adapter.objects.get("systems.my_server")?.native.id).to.equal(testSystem.id);
      const own = devices().filter(d => d !== "systems.my_server");
      expect(own).to.have.lengthOf(1);
      expect(own[0]).to.match(/^systems\.my_server__[0-9a-f]{6}$/);
      expect(adapter.objects.get(own[0])?.native.id).to.equal(other.id);
    });

    it("a suffixed system keeps its id when the system with the bare name leaves the Hub", async () => {
      const second = { ...testSystem, id: "sys999" };
      await poll(manager, [testSystem, second]);
      const suffixed = devices().find(d => d !== "systems.my_server");
      await poll(manager, [second]);
      expect(devices()).to.deep.equal([suffixed]);
    });

    it("a system that replaces one gone from the Hub starts with a tree of its own", async () => {
      await poll(manager, [testSystem]);
      const cpu = adapter.objects.get("systems.my_server.cpu.usage")!;
      cpu.common.custom = { "history.0": { enabled: true } };
      const other = { ...testSystem, id: "sys999" };
      await poll(manager, [other]);
      expect(adapter.objects.get("systems.my_server")?.native.id).to.equal("sys999");
      expect((adapter.objects.get("systems.my_server.cpu.usage")?.common as Record<string, unknown>).custom).to.be
        .undefined;
    });

    it("a tree that cannot be removed does not end the poll and is tried again", async () => {
      const second = { ...testSystem, id: "sys999", name: "Second" };
      await poll(manager, [testSystem, second]);
      const remove = adapter.delObjectAsync;
      adapter.delObjectAsync = (): Promise<void> => Promise.reject(new Error("DB busy"));
      await poll(manager, [testSystem]);
      expect(devices()).to.include("systems.second");
      adapter.delObjectAsync = remove;
      await poll(manager, [testSystem]);
      expect(devices()).to.deep.equal(["systems.my_server"]);
    });

    it("a tree the user's options keep is offline, asked once, and never handed to the next system", async () => {
      const infos: string[] = [];
      adapter.log.info = (m: string): void => {
        infos.push(m);
      };
      adapter.config.deleteRecordedStates = false;
      await poll(manager, [testSystem]);
      adapter.objects.get("systems.my_server.cpu.usage")!.common.custom = { "history.0": { enabled: true } };
      adapter.objects.get("systems.my_server.info.online")!.common.custom = { "history.0": { enabled: true } };
      let reads = 0;
      const list = adapter.getObjectListAsync;
      adapter.getObjectListAsync = (params): ReturnType<typeof list> => {
        reads++;
        return list(params);
      };
      const other = { ...testSystem, id: "sys999" };
      await poll(manager, [other]);
      await poll(manager, [other]);

      expect(reads, "a kept tree is not asked again on every poll").to.equal(1);
      expect(infos.filter(m => m.includes("is removed"))).to.deep.equal([]);
      expect(adapter.objects.get("systems.my_server")?.native.id).to.equal("sys001");
      expect([...adapter.objects.keys()].filter(k => k.startsWith("systems.my_server.")).sort()).to.deep.equal([
        "systems.my_server.cpu",
        "systems.my_server.cpu.usage",
        "systems.my_server.info",
        "systems.my_server.info.online",
      ]);
      expect(adapter.states.get("systems.my_server.info.online")?.val).to.equal(false);
      const own = devices().filter(id => id !== "systems.my_server");
      expect(own).to.have.lengthOf(1);
      expect(adapter.objects.get(own[0])?.native.id).to.equal("sys999");
      expect(adapter.states.get(`${own[0]}.info.online`)?.val).to.equal(true);
    });

    it("a kept system that comes back fills its tree again", async () => {
      adapter.config.deleteRecordedStates = false;
      const second = { ...testSystem, id: "sys999", name: "Second" };
      await poll(manager, [testSystem, second]);
      adapter.objects.get("systems.second.cpu.usage")!.common.custom = { "history.0": { enabled: true } };
      await poll(manager, [testSystem]);
      expect(adapter.objects.has("systems.second.memory.used")).to.equal(false);
      await poll(manager, [testSystem, second]);
      expect(devices()).to.deep.equal(["systems.my_server", "systems.second"]);
      expect(adapter.objects.has("systems.second.memory.used")).to.equal(true);
      expect(adapter.states.get("systems.second.info.online")?.val).to.equal(true);
      // …and is asked again when it leaves once more, now without a recording.
      delete adapter.objects.get("systems.second.cpu.usage")!.common.custom;
      await poll(manager, [testSystem]);
      expect(devices()).to.deep.equal(["systems.my_server"]);
    });

    it("of two trees of the same system the one under its present name stays", async () => {
      // What an earlier version left behind when it stopped between creating the new tree
      // and removing the old one.
      for (const id of ["aaa_old", "my_server"]) {
        adapter.objects.set(`systems.${id}`, {
          type: "device",
          common: { name: id },
          native: { id: testSystem.id, host: testSystem.host },
        });
      }
      const fresh = managerOf(adapter);
      await fresh.snapshotExistingStates();
      await poll(fresh, [testSystem]);
      expect(devices()).to.deep.equal(["systems.my_server"]);
    });
  });

  it("after stop() an update writes no online state (the unload markers stay)", async () => {
    manager.stop();
    await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
    expect(adapter.states.has("systems.my_server.info.online")).to.be.false;
  });

  it("a group that comes back after its deletion gets its values again, the unchanged ones too", async () => {
    const gone = { ...testStats, g: undefined } as SystemStats;
    const usage = [...adapter.states.keys()].find(id => /\.gpu\.[^.]+\.usage$/.test(id));
    expect(usage).to.equal(undefined);
    const withGpu = { ...testStats, g: { 0: { n: "RTX", u: 40, mu: 1, mt: 8, p: 20 } } } as unknown as SystemStats;
    const run = (stats: SystemStats): Promise<void> => manager.updateSystem(testSystem, stats, [], allMetricsConfig());
    await run(withGpu);
    expect(adapter.states.get("systems.my_server.gpu.0.usage")?.val).to.equal(40);
    await run(gone);
    await run(gone);
    expect(adapter.states.has("systems.my_server.gpu.0.usage")).to.equal(false);
    await run(withGpu);
    expect(adapter.states.get("systems.my_server.gpu.0.usage")?.val).to.equal(40);
  });

  it.each([
    ["a new system", testStats],
    ["a system without a reading, refreshed from the stored tree", undefined],
  ])("a stop at any write ends an update of %s right there", async (_case, stats) => {
    if (!stats) {
      await managerOf(adapter).updateSystem(testSystem, testStats, [], allMetricsConfig());
    }
    // Runs the update on a copy of the tree and stops at write `at`; returns how many writes went out.
    const run = async (at: number): Promise<number> => {
      const own = createMockAdapter();
      adapter.objects.forEach((obj, id) => own.objects.set(id, structuredClone(obj)));
      const m = managerOf(own);
      await m.snapshotExistingStates();
      let writes = 0;
      const counted = <A extends unknown[]>(write: (...args: A) => Promise<void>): ((...args: A) => Promise<void>) => {
        return (...args) => {
          if (++writes === at) {
            m.stop();
          }
          return write(...args);
        };
      };
      own.extendObject = counted(own.extendObject);
      own.setState = counted(own.setState);
      own.setForeignObject = counted(own.setForeignObject);
      await m.updateSystem(testSystem, stats, [], allMetricsConfig());
      return writes;
    };
    const all = await run(0);
    expect(all).to.be.greaterThan(20);
    for (let at = 1; at <= all; at++) {
      expect(await run(at), `stopped at write ${at}`).to.equal(at);
    }
  });

  it("after stop() a cleanup deletes nothing any more", async () => {
    await manager.updateSystem(testSystem, testStats, [], allMetricsConfig());
    manager.stop();
    await manager.cleanupMetrics("my_server", noMetricsConfig());
    expect(adapter.delObjectCalls).to.deep.equal([]);
  });
});

// ---------------------------------------------------------------------------
// v0.19.0 — network monitors (Beszel 0.20.0), rows as a real Hub returns them
// ---------------------------------------------------------------------------

describe("StateManager — network monitors", () => {
  let adapter: MockAdapter;
  let manager: StateManager;
  const cfg = allMetricsConfig({ metrics_networkMonitors: true });

  beforeEach(async () => {
    adapter = createMockAdapter();
    manager = managerOf(adapter);
    await manager.snapshotExistingStates();
  });

  const val = (id: string): unknown => adapter.states.get(`systems.my_server.monitors.${id}`)?.val;
  const has = (id: string): boolean => adapter.objects.has(`systems.my_server.monitors.${id}`);

  // Measured on a 0.20.0 Hub (wire capture 2026-09-25), after the coercer.
  const tcp: NetworkMonitor = {
    id: "6f7021fd",
    system: "sys001",
    target: "127.0.0.1",
    protocol: "tcp",
    port: 18090,
    interval: 10,
    res: 360,
    resAvg1h: 333,
    resMin1h: 156,
    resMax1h: 469,
    loss1h: 0,
    enabled: true,
    updated: 1790318016012,
  };
  const unreachable: NetworkMonitor = {
    ...tcp,
    id: "8e65c174",
    port: 1,
    res: 0,
    resAvg1h: 0,
    resMin1h: 0,
    resMax1h: 0,
    loss1h: 100,
  };
  const neverMeasured: NetworkMonitor = {
    ...tcp,
    id: "b9c449bf",
    protocol: "dns",
    target: "example.invalid",
    port: 0,
    interval: 3600,
    res: 0,
    resAvg1h: 0,
    resMin1h: 0,
    resMax1h: 0,
    loss1h: 0,
    enabled: false,
    updated: undefined,
  };
  const run = (list: { monitor: NetworkMonitor; probe?: MonitorProbeStat }[]): Promise<void> =>
    manager.updateSystem(testSystem, testStats, [], cfg, true, { networkMonitors: list });

  it("writes response times in ms, the loss in %, and the TCP port", async () => {
    await run([{ monitor: tcp, probe: { monitor: tcp.id, total: 6, success: 6, created: 1790318016012 } }]);
    expect(adapter.objects.get("systems.my_server.monitors.tcp_127_0_0_1_18090")?.common.name).to.equal(
      "127.0.0.1:18090 (TCP)",
    );
    expect(val("tcp_127_0_0_1_18090.response")).to.equal(0.36);
    expect(val("tcp_127_0_0_1_18090.response_min_1h")).to.equal(0.156);
    expect(val("tcp_127_0_0_1_18090.loss_1h")).to.equal(0);
    expect(val("tcp_127_0_0_1_18090.port")).to.equal(18090);
    expect(val("tcp_127_0_0_1_18090.last_probe_loss")).to.equal(0);
    expect(val("tcp_127_0_0_1_18090.last_probe")).to.equal(1790318016012);
  });

  it("keeps the last probe while the Hub delivers none (its read failed, or no record yet)", async () => {
    await run([{ monitor: tcp, probe: { monitor: tcp.id, total: 4, success: 3, created: 1790318016012 } }]);
    await run([{ monitor: tcp }]);
    expect(val("tcp_127_0_0_1_18090.last_probe_loss")).to.equal(25);
    expect(val("tcp_127_0_0_1_18090.last_probe")).to.equal(1790318016012);
  });

  it("res = 0 with loss 100 is 'nothing answered' — no response time, 100 % loss", async () => {
    await run([{ monitor: unreachable, probe: { monitor: unreachable.id, total: 6, success: 0, created: 1 } }]);
    expect(val("tcp_127_0_0_1_1.response")).to.equal(null);
    expect(val("tcp_127_0_0_1_1.response_max_1h")).to.equal(null);
    expect(val("tcp_127_0_0_1_1.loss_1h")).to.equal(100);
    expect(val("tcp_127_0_0_1_1.last_probe_loss")).to.equal(100);
  });

  it("a monitor that never measured reads null everywhere and has no probe datapoints; no port for DNS", async () => {
    await run([{ monitor: neverMeasured }]);
    expect(val("dns_example_invalid.loss_1h")).to.equal(null);
    expect(val("dns_example_invalid.response")).to.equal(null);
    expect(val("dns_example_invalid.last_update")).to.equal(null);
    expect(val("dns_example_invalid.enabled")).to.equal(false);
    expect(has("dns_example_invalid.last_probe")).to.be.false;
    expect(has("dns_example_invalid.port")).to.be.false;
  });

  it("a disabled monitor keeps the last values the Hub stored", async () => {
    await run([{ monitor: { ...tcp, enabled: false } }]);
    expect(val("tcp_127_0_0_1_18090.enabled")).to.equal(false);
    expect(val("tcp_127_0_0_1_18090.response")).to.equal(0.36);
  });

  it("a changed target is a new monitor on the Hub — the old channel goes after two polls", async () => {
    await run([{ monitor: tcp }]);
    const moved = { ...tcp, id: "11111111", target: "10.0.0.2" };
    await run([{ monitor: moved }]);
    expect(has("tcp_127_0_0_1_18090")).to.be.true;
    await run([{ monitor: moved }]);
    expect(has("tcp_127_0_0_1_18090")).to.be.false;
    expect(has("tcp_10_0_0_2_18090")).to.be.true;
  });

  describe("the same target probed twice (Beszel 0.21.0: DNS server, 0.22.0: IP version)", () => {
    const dns: NetworkMonitor = { ...tcp, protocol: "dns", target: "example.com", port: 0 };
    const viaA: NetworkMonitor = { ...dns, id: "aaaaaaaa", server: "8.8.8.8", res: 1000 };
    const viaB: NetworkMonitor = { ...dns, id: "bbbbbbbb", server: "1.1.1.1", res: 2000 };
    /** Response and name of every monitor channel, by its id segment. */
    const channels = (): Record<string, unknown[]> =>
      Object.fromEntries(
        [...adapter.objects.entries()]
          .filter(([k, o]) => o.type === "channel" && /\.monitors\./.test(k))
          .map(([k, o]) => [k.split(".")[3], [o.common.name, val(`${k.split(".")[3]}.response`)]]),
      );

    it("gives each its own channel and names what sets it apart", async () => {
      await run([{ monitor: viaA }, { monitor: viaB }]);
      expect(Object.values(channels())).to.have.deep.members([
        ["example.com (DNS, 8.8.8.8)", 1],
        ["example.com (DNS, 1.1.1.1)", 2],
      ]);
    });

    it("tells IPv4 and IPv6 apart, and the monitor without a version keeps the plain name", async () => {
      const icmp: NetworkMonitor = { ...dns, protocol: "icmp" };
      await run([
        { monitor: { ...icmp, id: "44444444", ipVersion: 4, res: 4000 } },
        { monitor: { ...icmp, id: "66666666", ipVersion: 6, res: 6000 } },
        { monitor: { ...icmp, id: "00000000", res: 1000 } },
      ]);
      expect(val("icmp_example_com.response")).to.equal(1);
      expect(Object.values(channels())).to.have.deep.members([
        ["example.com (ICMP)", 1],
        ["example.com (ICMP, IPv4)", 4],
        ["example.com (ICMP, IPv6)", 6],
      ]);
    });

    it("a second one leaves the first where it is, also after a restart", async () => {
      await run([{ monitor: viaA }]);
      expect(val("dns_example_com.response")).to.equal(1);
      await run([{ monitor: viaA }, { monitor: viaB }]);
      const before = channels();
      expect(before.dns_example_com).to.deep.equal(["example.com (DNS, 8.8.8.8)", 1]);

      manager = await restartedOn(adapter);
      await run([{ monitor: viaB }, { monitor: viaA }]);
      expect(channels()).to.deep.equal(before);
    });

    describe.each([
      ["in the same run", false],
      ["after a restart", true],
    ])("the first one is missing %s", (_when, restart) => {
      it("for one poll: both keep their datapoints", async () => {
        await run([{ monitor: viaA }, { monitor: viaB }]);
        await run([{ monitor: viaB }, { monitor: viaA }]);
        // The one with the plain id is the smaller key, so A is the one with the suffix here.
        const before = channels();
        expect(before.dns_example_com).to.deep.equal(["example.com (DNS, 1.1.1.1)", 2]);
        if (restart) {
          manager = await restartedOn(adapter);
        }
        await run([{ monitor: viaA }]);
        expect(channels()).to.deep.equal(before);
        await run([{ monitor: viaA }, { monitor: viaB }]);
        expect(channels()).to.deep.equal(before);
      });

      it("for good: the other one keeps its own datapoints", async () => {
        await run([{ monitor: viaA }, { monitor: viaB }]);
        const { dns_example_com: _gone, ...rest } = channels();
        expect(Object.values(rest)).to.deep.equal([["example.com (DNS, 8.8.8.8)", 1]]);
        if (restart) {
          manager = await restartedOn(adapter);
        }
        await run([{ monitor: viaA }]);
        await run([{ monitor: viaA }]);
        await run([{ monitor: viaA }]);
        expect(channels()).to.deep.equal(rest);
      });
    });

    it("another DNS server at the same monitor brings its name along with its values", async () => {
      await run([{ monitor: viaA }]);
      await run([{ monitor: viaB }]);
      expect(channels()).to.deep.equal({ dns_example_com: ["example.com (DNS, 1.1.1.1)", 2] });
      const leaf = adapter.objects.get("systems.my_server.monitors.dns_example_com.response");
      expect(JSON.stringify(leaf?.common.name)).to.contain("1.1.1.1");
    });
  });

  it("goes by the name it has on the Hub (Beszel 0.22.0), its id stays", async () => {
    const name = (): unknown => adapter.objects.get("systems.my_server.monitors.tcp_127_0_0_1_18090")?.common.name;
    await run([{ monitor: tcp }]);
    await run([{ monitor: { ...tcp, name: "Hub API" } }]);
    expect(name()).to.equal("Hub API");
    await run([{ monitor: tcp }]);
    expect(name()).to.equal("127.0.0.1:18090 (TCP)");
  });

  it("an IPv6 TCP target shows with brackets, like the Hub UI", async () => {
    await run([{ monitor: { ...tcp, target: "fd00::1", port: 443 } }]);
    const ch = [...adapter.objects.entries()].find(([k]) => /monitors\.tcp_fd00_1_443$/.test(k));
    expect(ch?.[1].common.name).to.equal("[fd00::1]:443 (TCP)");
  });

  it("the toggle off creates nothing", async () => {
    await manager.updateSystem(testSystem, testStats, [], allMetricsConfig({ metrics_networkMonitors: false }), true, {
      networkMonitors: [{ monitor: tcp }],
    });
    expect([...adapter.objects.keys()].some(k => k.includes(".monitors"))).to.be.false;
  });
});
