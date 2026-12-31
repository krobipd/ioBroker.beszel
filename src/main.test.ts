import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

/** The instance's data folder of every adapter in this file. */
const data = vi.hoisted(() => ({ dir: "" }));
beforeEach(() => {
  data.dir = mkdtempSync(join(tmpdir(), "beszel-data-"));
});
afterEach(() => {
  rmSync(data.dir, { recursive: true, force: true });
});

// Stub the adapter-core base so BeszelAdapter can be instantiated without the
// ioBroker runtime. Methods main.ts uses are vi.fn / trivial impls; tests
// drive the private methods directly and assert on the injected fakes.
vi.mock("@iobroker/adapter-core", () => {
  class Adapter {
    public log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    public name = "beszel";
    public namespace = "beszel.0";
    public adapterDir = "/tmp";
    public config: Record<string, unknown> = {};
    public on = vi.fn();
    public setStateAsync = vi.fn(async () => {});
    public setState = vi.fn(async () => {});
    public getStatesAsync = vi.fn(() => Promise.resolve({}));
    public setObjectNotExistsAsync = vi.fn(async () => {});
    public extendObject = vi.fn(async () => {});
    public setInterval = vi.fn(() => ({}));
    public clearInterval = vi.fn();
    public setTimeout = vi.fn(() => ({}));
    public clearTimeout = vi.fn();
    public delay = vi.fn(async () => {});
    public sendTo = vi.fn();
    public extendForeignObjectAsync = vi.fn(async () => {});
    public getForeignObjectAsync = vi.fn(() => Promise.resolve(null));
    public getObjectListAsync = vi.fn(() => Promise.resolve({ rows: [] }));
    // The real one never returns; the start ends right behind it, so nothing may follow.
    public terminate = vi.fn();
    public registerNotification = vi.fn(async () => {});
    constructor(_opts: unknown) {}
  }
  return {
    Adapter,
    getAbsoluteInstanceDataDir: () => data.dir,
    I18n: {
      init: vi.fn(async () => {}),
      getTranslatedObject: (k: string) => ({ en: k }),
      translate: (k: string) => k,
    },
  };
});

import { HUB_API, HUB_SIGN_IN } from "./lib/api-limits";
import type { CallBudget } from "./lib/call-budget";
import { BeszelAdapter } from "./main";
import type { BeszelSystem, SystemDetails, SystemStats } from "./lib/types";

interface FakeClient {
  getSystems: ReturnType<typeof vi.fn>;
  getContainers: ReturnType<typeof vi.fn>;
  getZfsPoolDetails: ReturnType<typeof vi.fn>;
  getSmartDevices: ReturnType<typeof vi.fn>;
  getSystemdServices: ReturnType<typeof vi.fn>;
  getLatestStats: ReturnType<typeof vi.fn>;
  getSystemDetails: ReturnType<typeof vi.fn>;
  getNetworkMonitors: ReturnType<typeof vi.fn>;
  getLatestMonitorProbes: ReturnType<typeof vi.fn>;
  invalidateToken: ReturnType<typeof vi.fn>;
  cancelAll: ReturnType<typeof vi.fn>;
}

interface FakeStateMgr {
  removeRetiredStates: ReturnType<typeof vi.fn>;
  getExistingSystemNames: ReturnType<typeof vi.fn>;
  cleanupMetrics: ReturnType<typeof vi.fn>;
  prepareForPoll: ReturnType<typeof vi.fn>;
  updateSystem: ReturnType<typeof vi.fn>;
  cleanupSystems: ReturnType<typeof vi.fn>;
  snapshotExistingStates: ReturnType<typeof vi.fn>;
  takeChangeCounts: ReturnType<typeof vi.fn>;
  markAllOffline: ReturnType<typeof vi.fn>;
  knownSystemIds: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

function makeSystem(overrides: Partial<BeszelSystem> = {}): BeszelSystem {
  return { id: "sys001", name: "Server A", status: "up", host: "10.0.0.1", info: {}, ...overrides };
}

function errnoError(message: string, code: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/**
 * Typed access to the private fields/methods the orchestration tests drive.
 *
 * @param adapter Adapter instance under test
 */
function internalOf(adapter: BeszelAdapter): {
  client: FakeClient | null;
  stateManager: FakeStateMgr | null;
  isPolling: boolean;
  lastSystemCount: number;
  lastErrorCode: string;
  authFailCount: number;
  errorCount: number;
  pollRetryAt: number;
  failedSystems: Set<string>;
  systemDetails: Map<string, SystemDetails> | null;
  detailsAttempted: Set<string>;
  lastStatus: Map<string, string>;
  lastDetailFetch: number;
  extrasUnsupported: Set<string>;
  testClients: Set<{ cancelAll: () => void }>;
  pollTimer: unknown;
  config: Record<string, unknown>;
  log: {
    debug: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
  setStateAsync: ReturnType<typeof vi.fn>;
  setState: ReturnType<typeof vi.fn>;
  setObjectNotExistsAsync: ReturnType<typeof vi.fn>;
  extendObject: ReturnType<typeof vi.fn>;
  setInterval: ReturnType<typeof vi.fn>;
  clearInterval: ReturnType<typeof vi.fn>;
  extendForeignObjectAsync: ReturnType<typeof vi.fn>;
  getForeignObjectAsync: ReturnType<typeof vi.fn>;
  sendTo: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  registerNotification: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  classifyError: (err: unknown) => string;
  onReady: () => Promise<void>;
  ready: () => Promise<void>;
  onUnload: (cb: () => void) => void;
  onMessage: (obj: unknown) => Promise<void>;
  poll: () => Promise<void>;
} {
  return adapter as unknown as ReturnType<typeof internalOf>;
}

/**
 * Build an adapter with fake client/stateManager factories + valid config.
 *
 * @param configOverrides Instance settings that replace the valid defaults
 */
function setup(configOverrides: Record<string, unknown> = {}): {
  adapter: BeszelAdapter;
  client: FakeClient;
  stateMgr: FakeStateMgr;
  /** Args the adapter handed to its client factory (url, user, pass, timeoutMs). */
  clientArgs: unknown[][];
} {
  const adapter = new BeszelAdapter();
  const i = internalOf(adapter);
  i.config.url = "http://192.168.1.5:8090";
  i.config.username = "admin";
  i.config.password = "secret";
  i.config.pollInterval = 60;
  Object.assign(i.config, configOverrides);

  const client: FakeClient = {
    getSystems: vi.fn(() => Promise.resolve([makeSystem()])),
    getContainers: vi.fn(() => Promise.resolve([])),
    getZfsPoolDetails: vi.fn(() => Promise.resolve([])),
    getSmartDevices: vi.fn(() => Promise.resolve([])),
    getSystemdServices: vi.fn(() => Promise.resolve([])),
    getLatestStats: vi.fn(() => Promise.resolve(new Map<string, SystemStats>([["sys001", { cpu: 10 }]]))),
    getSystemDetails: vi.fn(() => Promise.resolve(new Map<string, SystemDetails>())),
    getNetworkMonitors: vi.fn(() => Promise.resolve([])),
    getLatestMonitorProbes: vi.fn(() => Promise.resolve(new Map())),
    invalidateToken: vi.fn(),
    cancelAll: vi.fn(),
  };
  const stateMgr: FakeStateMgr = {
    removeRetiredStates: vi.fn(async () => {}),
    getExistingSystemNames: vi.fn(() => []),
    cleanupMetrics: vi.fn(async () => {}),
    prepareForPoll: vi.fn(),
    updateSystem: vi.fn(async () => {}),
    cleanupSystems: vi.fn(async () => {}),
    snapshotExistingStates: vi.fn(async () => {}),
    markAllOffline: vi.fn(async () => {}),
    knownSystemIds: vi.fn(() => ["systems.server_a"]),
    stop: vi.fn(),
    // v0.11.0: default "nothing changed" so the datapoint line stays silent in
    // tests that don't exercise it; the counter tests override this.
    takeChangeCounts: vi.fn(() => ({ created: 0, removed: 0 })),
  };
  const clientArgs: unknown[][] = [];
  const internal = adapter as unknown as {
    makeClient: (...args: unknown[]) => FakeClient;
    makeStateManager: () => FakeStateMgr;
  };
  internal.makeClient = (...args: unknown[]) => {
    clientArgs.push(args);
    return client;
  };
  internal.makeStateManager = () => stateMgr;
  return { adapter, client, stateMgr, clientArgs };
}

/**
 * setup() + onReady() so client/stateManager are wired like in production.
 *
 * @param configOverrides Instance settings that replace the valid defaults
 */
async function setupReady(configOverrides: Record<string, unknown> = {}): Promise<{
  adapter: BeszelAdapter;
  client: FakeClient;
  stateMgr: FakeStateMgr;
  clientArgs: unknown[][];
}> {
  const ctx = setup(configOverrides);
  await internalOf(ctx.adapter).onReady();
  return ctx;
}

describe("BeszelAdapter classifyError", () => {
  const cases: Array<[string, unknown, string]> = [
    ["UNAUTHORIZED code", errnoError("401", "UNAUTHORIZED"), "UNAUTHORIZED"],
    ["FORBIDDEN code", errnoError("403", "FORBIDDEN"), "FORBIDDEN"],
    ["RATE_LIMITED code", errnoError("429", "RATE_LIMITED"), "RATE_LIMITED"],
    ["ENOTFOUND", errnoError("dns", "ENOTFOUND"), "NETWORK"],
    ["ECONNREFUSED", errnoError("refused", "ECONNREFUSED"), "NETWORK"],
    ["ECONNRESET", errnoError("reset", "ECONNRESET"), "NETWORK"],
    ["ENETUNREACH", errnoError("net", "ENETUNREACH"), "NETWORK"],
    ["EHOSTUNREACH", errnoError("host", "EHOSTUNREACH"), "NETWORK"],
    ["EAI_AGAIN", errnoError("dns-temp", "EAI_AGAIN"), "NETWORK"],
    ["ETIMEDOUT", errnoError("slow", "ETIMEDOUT"), "TIMEOUT"],
    ["self-signed certificate", errnoError("cert", "DEPTH_ZERO_SELF_SIGNED_CERT"), "TLS_ERROR"],
    ["certificate chain", errnoError("cert", "SELF_SIGNED_CERT_IN_CHAIN"), "TLS_ERROR"],
    ["unverifiable leaf", errnoError("cert", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"), "TLS_ERROR"],
    ["expired certificate", errnoError("cert", "CERT_HAS_EXPIRED"), "TLS_ERROR"],
    ["host name mismatch", errnoError("cert", "ERR_TLS_CERT_ALTNAME_INVALID"), "TLS_ERROR"],
    ["a rejected login", errnoError("400", "AUTH_FAILED"), "AUTH_FAILED"],
    ["an MFA login", errnoError("401", "MFA_REQUIRED"), "MFA_REQUIRED"],
    ["a non-API answer", errnoError("html", "INVALID_RESPONSE"), "INVALID_RESPONSE"],
    ["a truncated list", errnoError("pages", "TRUNCATED"), "TRUNCATED"],
    // N6: the client's own timeout now carries ETIMEDOUT (see above); a bare
    // "timed out" message with no code is no longer special-cased → UNKNOWN.
    ["timed-out message without a code", new Error("Request to /api timed out"), "UNKNOWN"],
    ["other errno code", errnoError("denied", "EACCES"), "EACCES"],
    ["Error without code", new Error("weird"), "UNKNOWN"],
    ["non-Error value", "boom", "UNKNOWN"],
    ["null", null, "UNKNOWN"],
  ];
  for (const [label, err, expected] of cases) {
    it(`classifies ${label} as ${expected}`, () => {
      const { adapter } = setup();
      expect(internalOf(adapter).classifyError(err)).to.equal(expected);
    });
  }
});

describe("BeszelAdapter onReady", () => {
  it("hands the client the trimmed URL — a pasted trailing space no longer breaks every request", async () => {
    const { clientArgs } = await setupReady({ url: " http://192.168.1.5:8090/ " });
    expect(clientArgs[0][0]).toBe("http://192.168.1.5:8090");
  });

  it("refuses credentials in the URL and never writes them to the log", async () => {
    const { adapter, clientArgs } = setup({ url: "http://user:topsecret@192.168.1.5:8090" });
    const i = internalOf(adapter);
    await i.onReady();
    expect(clientArgs).toHaveLength(0);
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("user name or password"));
    const logged = [...i.log.debug.mock.calls, ...i.log.error.mock.calls].flat().join("\n");
    expect(logged).not.toContain("topsecret");
  });

  it("answers messages only once the translations are there", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    const listens = (): boolean => i.on.mock.calls.some(call => call[0] === "message");
    const core = (await import("@iobroker/adapter-core")) as unknown as {
      I18n: { init: ReturnType<typeof vi.fn> };
    };
    let before = true;
    core.I18n.init.mockImplementationOnce(() => {
      before = listens();
      return Promise.resolve();
    });
    await i.onReady();
    expect(before).toBe(false);
    expect(listens()).toBe(true);
  });

  it("refuses to start without url/username/password (upgrade hint)", async () => {
    const { adapter, client } = setup({ url: "" });
    const i = internalOf(adapter);
    await i.onReady();
    // A settings error: a notification, and the controller waits for the user (code 11).
    expect(i.registerNotification).toHaveBeenCalledWith(
      "beszel",
      "userActionRequired",
      expect.stringContaining("are required"),
    );
    expect(i.terminate).toHaveBeenCalledWith(expect.any(String), 11);
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("URL, e-mail and password are required"));
    expect(i.client).toBeNull();
    expect(client.getSystems).not.toHaveBeenCalled();
  });

  it("refuses to start on an invalid hub URL", async () => {
    const { adapter } = setup({ url: "ftp://nope" });
    const i = internalOf(adapter);
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("invalid"));
    expect(i.client).toBeNull();
  });

  it("happy path: migrates, cleans existing systems' metrics, polls once, schedules the interval", async () => {
    const { adapter, client, stateMgr } = setup();
    const i = internalOf(adapter);
    stateMgr.getExistingSystemNames.mockReturnValue(["server_a", "old_box"]);
    await i.onReady();

    expect(stateMgr.removeRetiredStates).toHaveBeenCalledTimes(1);
    expect(stateMgr.cleanupMetrics).toHaveBeenCalledTimes(2);
    expect(client.getSystems).toHaveBeenCalledTimes(1); // first poll ran
    expect(i.setInterval).toHaveBeenCalledTimes(1);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("polling every 60s"));
  });

  it("v0.11.0: snapshots the existing states BEFORE the first cleanup or poll", async () => {
    const { adapter, stateMgr } = setup();
    const i = internalOf(adapter);
    const order: string[] = [];
    stateMgr.snapshotExistingStates.mockImplementation(() => {
      order.push("snapshot");
      return Promise.resolve();
    });
    stateMgr.cleanupMetrics.mockImplementation(() => {
      order.push("cleanup");
      return Promise.resolve();
    });
    stateMgr.updateSystem.mockImplementation(() => {
      order.push("poll");
      return Promise.resolve();
    });
    stateMgr.getExistingSystemNames.mockReturnValue(["server_a"]);
    await i.onReady();
    // Anything created or removed before the snapshot would be miscounted.
    expect(order).toEqual(["snapshot", "cleanup", "poll"]);
  });

  it("F3: fetches existing system names once and hands them to removeRetiredStates", async () => {
    const { adapter, stateMgr } = setup();
    const i = internalOf(adapter);
    stateMgr.getExistingSystemNames.mockReturnValue(["server_a", "old_box"]);
    await i.onReady();
    // The names are fetched once in onReady and threaded into the migration, so the
    // real StateManager needn't re-run the object view a second time on startup.
    expect(stateMgr.removeRetiredStates).toHaveBeenCalledWith(["server_a", "old_box"]);
  });

  it("reports disconnected at start (info.connection false before the first poll)", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    await i.onReady();
    expect(i.setState.mock.calls[0]).toEqual(["info.connection", { val: false, ack: true }]);
  });

  it("a failing setup step is logged and the adapter STILL polls (v0.16.0)", async () => {
    // The defect: any rejected object call between I18n.init and setInterval logged one
    // line and returned before the timer was armed. The process stayed alive, polled
    // never again, and js-controller does not restart a daemon that is still running —
    // only a manual restart brought the instance back.
    const { adapter, stateMgr, client } = setup();
    const i = internalOf(adapter);
    stateMgr.removeRetiredStates.mockRejectedValue(new Error("db down"));
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("'retired states' failed"));
    expect(client.getSystems, "the first poll must still happen").toHaveBeenCalledTimes(1);
    expect(i.setInterval, "the poll timer must still be armed").toHaveBeenCalledTimes(1);
  });

  it("every guarded setup step survives its own failure", async () => {
    const { adapter, stateMgr } = setup();
    const i = internalOf(adapter);
    stateMgr.markAllOffline.mockRejectedValue(new Error("offline boom"));
    stateMgr.cleanupMetrics.mockRejectedValue(new Error("cleanup boom"));
    stateMgr.getExistingSystemNames.mockReturnValue(["server_a"]);
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("'offline markers' failed"));
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Metric cleanup for system 'server_a' failed"));
    expect(i.setInterval, "the poll timer must still be armed").toHaveBeenCalledTimes(1);
  });

  it("a start without the object snapshot ends, and the controller tries again", async () => {
    // Without it nobody knows which system owns which tree — running on would hand a
    // renamed system a second tree.
    const { adapter, stateMgr, client } = setup();
    const i = internalOf(adapter);
    stateMgr.snapshotExistingStates.mockRejectedValue(new Error("snapshot boom"));
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith("Start failed: snapshot boom");
    expect(i.terminate).toHaveBeenCalledWith("snapshot boom", 6);
    expect(client.getSystems).not.toHaveBeenCalled();
    expect(i.setInterval).not.toHaveBeenCalled();
  });

  it("a stop during the start is no start failure", async () => {
    const { adapter, stateMgr } = setup();
    const i = internalOf(adapter);
    stateMgr.snapshotExistingStates.mockImplementation(() => {
      i.onUnload(vi.fn());
      return Promise.reject(new Error("DB closed"));
    });
    await i.onReady();
    expect(i.log.error).not.toHaveBeenCalled();
    expect(i.terminate).not.toHaveBeenCalled();
  });

  it("one system's failed cleanup does not stop the others", async () => {
    const { adapter, stateMgr } = setup();
    const i = internalOf(adapter);
    stateMgr.getExistingSystemNames.mockReturnValue(["server_a", "server_b", "server_c"]);
    stateMgr.cleanupMetrics.mockImplementation((name: string) =>
      name === "server_b" ? Promise.reject(new Error("bad row")) : Promise.resolve(),
    );
    await i.onReady();
    expect(stateMgr.cleanupMetrics).toHaveBeenCalledTimes(3);
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("server_b"));
    expect(i.setInterval).toHaveBeenCalledTimes(1);
  });

  it("a failing I18n.init ends the start", async () => {
    // Without the translations every object name would reach the tree as a raw key.
    const { adapter } = setup();
    const i = internalOf(adapter);
    const core = (await import("@iobroker/adapter-core")) as unknown as {
      I18n: { init: ReturnType<typeof vi.fn> };
    };
    core.I18n.init.mockRejectedValueOnce(new Error("i18n gone"));
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith("Start failed: i18n gone");
    expect(i.setInterval).not.toHaveBeenCalled();
  });

  it("a configuration stop still ends WITHOUT a poll timer", async () => {
    // The other half of the rule: with no credentials there is nothing to poll, so
    // ending right there is the correct answer and must not be "recovered" from.
    const { adapter } = setup({ password: "" });
    const i = internalOf(adapter);
    await i.onReady();
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("are required"));
    expect(i.setInterval).not.toHaveBeenCalled();
  });

  it("says nothing about a plain-http Hub URL (v0.18.0)", async () => {
    // Plain http on the LAN is the normal Beszel deployment; the cleartext warning of
    // 0.5.x–0.17.x told every user what their own setup looks like (removed on request,
    // 2026-09-15). The URL is still validated — only the lecture is gone.
    const { adapter } = await setupReady(); // default url = http://192.168.1.5:8090 (remote http)
    expect(internalOf(adapter).log.warn).not.toHaveBeenCalledWith(expect.stringContaining("http"));
  });

  it("the scheduled callback really polls again — not just a timer that exists", async () => {
    // Audit 2026-08-22: `setInterval` is a mock, so a test that only asserts it
    // was called leaves the recurring poll completely unguarded — gutting the
    // callback body kept all 448 tests green. Capture the callback, run it, and
    // assert a SECOND poll actually reached the client.
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    expect(client.getSystems).toHaveBeenCalledTimes(1); // the onReady poll
    const tick = i.setInterval.mock.calls[0][0] as () => void;
    expect(typeof tick).toBe("function");
    tick();
    await new Promise(r => setImmediate(r)); // the callback fires poll() un-awaited
    expect(client.getSystems).toHaveBeenCalledTimes(2);
  });

  it("hands the configured poll interval and request timeout to timer + client", async () => {
    // Both values used to be unverifiable: the fixture's 60 s / default 15 s
    // matched a hardcoded mutant exactly, so ignoring the user's config was
    // invisible. Non-default values make the wiring provable.
    const { adapter, clientArgs } = await setupReady({ pollInterval: 120, requestTimeout: 30 });
    const i = internalOf(adapter);
    expect(i.setInterval.mock.calls[0][1]).toBe(120_000);
    expect(clientArgs[0][3]).toBe(30_000);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("polling every 120s"));
  });

  it("clamps an out-of-range poll interval before arming the timer", async () => {
    const { adapter } = await setupReady({ pollInterval: 5000 });
    expect(internalOf(adapter).setInterval.mock.calls[0][1]).toBe(300_000);
  });
});

describe("BeszelAdapter onUnload", () => {
  it("stops the state manager first, so a running system update cannot write online after the markers", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    const callback = vi.fn();
    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
    expect(stateMgr.stop).toHaveBeenCalledTimes(1);
  });

  it("clears the poll timer, cancels prod + test clients and always calls back", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    const testClient = { cancelAll: vi.fn() };
    i.testClients.add(testClient);

    const callback = vi.fn();
    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));

    expect(i.clearInterval).toHaveBeenCalled();
    expect(i.pollTimer).toBeUndefined();
    expect(client.cancelAll).toHaveBeenCalled();
    expect(testClient.cancelAll).toHaveBeenCalled();
    expect(i.testClients.size).toBe(0);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("calls back only after a start that was still running has ended, and that start sets nothing up", async () => {
    const { adapter, client, stateMgr, clientArgs } = setup();
    const i = internalOf(adapter);
    let release!: () => void;
    stateMgr.snapshotExistingStates.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
    const handler = i.on.mock.calls.find(call => call[0] === "ready")?.[1] as () => Promise<void>;
    const starting = handler();
    await vi.waitFor(() => expect(stateMgr.snapshotExistingStates).toHaveBeenCalled());

    const order: string[] = [];
    stateMgr.markAllOffline.mockImplementationOnce(() => {
      order.push("markers");
      return Promise.resolve();
    });
    i.onUnload(() => order.push("callback"));
    await new Promise(resolve => setImmediate(resolve));
    expect(order).toEqual([]);

    release();
    await starting;
    await vi.waitFor(() => expect(order).toContain("callback"));
    expect(order).toEqual(["markers", "callback"]);
    expect(clientArgs).toHaveLength(0);
    expect(client.getSystems).not.toHaveBeenCalled();
    expect(i.terminate).not.toHaveBeenCalled();
  });

  it("calls back only after the running poll has ended; a poll skipped meanwhile does not hide it", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    let release!: () => void;
    stateMgr.updateSystem.mockImplementationOnce(() => new Promise<void>(resolve => (release = resolve)));
    stateMgr.updateSystem.mockClear();
    const running = i.poll();
    await vi.waitFor(() => expect(stateMgr.updateSystem).toHaveBeenCalled());
    await i.poll(); // the next tick, skipped

    const callback = vi.fn();
    i.onUnload(callback);
    await new Promise(resolve => setImmediate(resolve));
    expect(callback).not.toHaveBeenCalled();

    release();
    await running;
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
  });

  it("an offline marker follows the write it overtakes, and the callback waits for every write in line", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const order: string[] = [];
    const waiting = new Map<string, () => void>();
    i.setState.mockImplementation(async (id: string, state: { val: unknown }) => {
      await new Promise<void>(resolve => waiting.set(id, resolve));
      order.push(`${id}=${String(state.val)}`);
    });
    const known = (adapter as unknown as { knownStates: { put: (id: string, val: unknown) => Promise<void> } })
      .knownStates;
    void known.put("systems.server_a.info.online", true);
    void known.put("info.systemsTotal", 7); // nobody awaits this one
    i.onUnload(() => order.push("callback"));
    for (let n = 0; n < 10; n++) {
      for (const [id, release] of waiting) {
        if (id !== "info.systemsTotal") {
          waiting.delete(id);
          release();
        }
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    expect(order).not.toContain("callback");
    expect(order.filter(line => line.startsWith("systems.server_a.info.online"))).toEqual([
      "systems.server_a.info.online=true",
      "systems.server_a.info.online=false",
    ]);
    waiting.get("info.systemsTotal")?.();
    await vi.waitFor(() => expect(order.slice(-2)).toEqual(["info.systemsTotal=7", "callback"]));
  });

  it("a stop while the rollup is written leaves the three sums at the values of the stop", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const { knownStates } = adapter as unknown as { knownStates: { forgetUnder: (prefix: string) => void } };
    knownStates.forgetUnder("info");
    const last = new Map<string, unknown>();
    let release: () => void = () => undefined;
    i.setState.mockClear(); // the start wrote the sums as well
    i.setState.mockImplementation(async (id: string, state: { val: unknown }) => {
      if (id === "info.systemsTotal") {
        await new Promise<void>(resolve => (release = resolve));
      }
      last.set(id, state.val);
    });
    const polling = i.poll();
    await vi.waitFor(() => expect(i.setState).toHaveBeenCalledWith("info.systemsTotal", expect.anything()));
    const stopped = new Promise<void>(resolve => i.onUnload(resolve));
    release();
    await Promise.all([polling, stopped]);
    expect(last.get("info.systemsTotal")).toBeGreaterThan(0);
    expect(last.get("info.systemsOnline")).toBe(0);
    expect(last.get("info.systemsAllOnline")).toBe(false);
  });

  it("a restart writes nothing the database holds already — one bulk read, no write", async () => {
    const { adapter, client } = setup();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValue(errnoError("refused", "ECONNREFUSED"));
    const { getStatesAsync } = adapter as unknown as { getStatesAsync: ReturnType<typeof vi.fn> };
    getStatesAsync.mockResolvedValue({
      "beszel.0.info.connection": { val: false, ack: true, q: 0 },
      "beszel.0.info.systemsOnline": { val: 0, ack: true, q: 0 },
      "beszel.0.info.systemsAllOnline": { val: false, ack: true, q: 0 },
      "beszel.0.systems.server_a.info.online": { val: false, ack: true, q: 0 },
    });
    await i.onReady();
    await new Promise<void>(resolve => i.onUnload(resolve));
    expect(i.setState).not.toHaveBeenCalled();
    expect(getStatesAsync).toHaveBeenCalledTimes(1);
  });

  it("starts no poll once the adapter is being stopped", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    i.onUnload(vi.fn());
    client.getSystems.mockClear();
    await i.poll();
    expect(client.getSystems).not.toHaveBeenCalled();
  });

  it("still calls back when cleanup throws (debug breadcrumb only)", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.cancelAll.mockImplementation(() => {
      throw new Error("already closed");
    });
    const callback = vi.fn();
    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("onUnload error"));
  });

  it("the manifest must not declare stopInstance, or none of this runs at all", () => {
    // Measured against the live js-controller 7.2.2 on 2026-08-27: with
    // `supportedMessages.stopInstance` the host sends a message and then kills the
    // process unconditionally — `onUnload` never runs and every state written while
    // shutting down is dead code. This is a property of the MANIFEST, so no amount
    // of shutdown code can defend it — only this test can.
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "io-package.json"), "utf8")) as {
      common: { supportedMessages?: Record<string, unknown> };
    };
    // The WHOLE key, not just this one flag: an empty object or any all-false list has
    // the same effect on the message box.
    expect(manifest.common.supportedMessages).toBeUndefined();
  });

  it("tells the controller we are done only AFTER the last state was written", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a"]);
    const order: string[] = [];
    // Resolves on a LATER turn of the event loop, like a real database round trip —
    // an `async () => push()` would record the write synchronously and the test
    // would pass even with the callback fired first.
    i.setState.mockImplementation(
      (id: string) =>
        new Promise<void>(resolve =>
          setTimeout(() => {
            order.push(`write:${id}`);
            resolve();
          }, 0),
        ),
    );
    const callback = vi.fn(() => order.push("callback"));

    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));

    expect(order[order.length - 1]).toBe("callback");
    expect(order).toContain("write:systems.server_a.info.online");
    expect(order).toContain("write:info.connection");
  });

  it("calls back even when a shutdown write is rejected by a dying states database", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.setState.mockRejectedValue(new Error("states db is gone"));
    const callback = vi.fn();

    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
  });
});

describe("BeszelAdapter shutdown while a poll is in flight", () => {
  it("a system update that fails because the shutdown closed the databases is no warning, and nothing follows it", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    let release: () => void = () => {};
    stateMgr.updateSystem.mockClear();
    stateMgr.updateSystem.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          release = () => reject(new Error("DB closed"));
        }),
    );
    stateMgr.cleanupSystems.mockClear();
    i.log.warn.mockClear();
    i.setState.mockClear();
    const polling = i.poll();
    await vi.waitFor(() => expect(stateMgr.updateSystem).toHaveBeenCalled());
    const callback = vi.fn();
    i.onUnload(callback);
    release();
    await polling;
    expect(i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("Failed to update system"));
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Failed to update system"));
    // The unloaded check behind the updates: no rollup after the shutdown.
    expect(i.setState).not.toHaveBeenCalledWith("info.systemsTotal", expect.anything());
  });

  it("a stop during the fresh login after an empty list writes no system", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    let release: (v: BeszelSystem[]) => void = () => {};
    client.getSystems.mockReset();
    client.getSystems
      .mockResolvedValueOnce([])
      .mockImplementationOnce(() => new Promise<BeszelSystem[]>(resolve => (release = resolve)));
    stateMgr.updateSystem.mockClear();
    const polling = i.poll();
    await vi.waitFor(() => expect(client.getSystems).toHaveBeenCalledTimes(2));
    i.onUnload(vi.fn());
    release([makeSystem()]);
    await polling;
    expect(stateMgr.updateSystem).not.toHaveBeenCalled();
  });

  it("a stop while the hardware details are read writes no system and asks the Hub nothing more", async () => {
    const { adapter, client, stateMgr } = setup({
      metrics_smart: true,
      metrics_services: true,
      metrics_servicesDetails: true,
      metrics_networkMonitors: true,
    });
    const i = internalOf(adapter);
    let release: (v: Map<string, SystemDetails>) => void = () => {};
    client.getSystemDetails.mockImplementation(
      () => new Promise<Map<string, SystemDetails>>(resolve => (release = resolve)),
    );
    const starting = i.onReady();
    await vi.waitFor(() => expect(client.getSystemDetails).toHaveBeenCalled());
    i.onUnload(vi.fn());
    release(new Map());
    await starting;
    expect(stateMgr.updateSystem).not.toHaveBeenCalled();
    // The details request was the one cancelAll aborted; the collections after it must not go out.
    expect(client.getSmartDevices).not.toHaveBeenCalled();
    expect(client.getSystemdServices).not.toHaveBeenCalled();
    expect(client.getNetworkMonitors).not.toHaveBeenCalled();
  });

  it("does not log the aborted poll as an error and writes nothing after onUnload", async () => {
    // onUnload → cancelAll() aborts the request in flight; the poll's Promise.all
    // rejects with a code-less "Request aborted". That used to reach handlePollError
    // as "Poll failed (UNKNOWN)" at ERROR level (Sentry-reported) plus a round of
    // offline writes on top of the final ones onUnload had just made.
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    let rejectSystems!: (err: Error) => void;
    client.getSystems.mockImplementationOnce(
      () =>
        new Promise<BeszelSystem[]>((_resolve, reject) => {
          rejectSystems = reject;
        }),
    );
    const running = i.poll();
    client.cancelAll.mockImplementation(() => rejectSystems(new Error("Request aborted")));
    i.log.error.mockClear();
    i.log.warn.mockClear();
    i.setState.mockClear();
    const callback = vi.fn();

    i.onUnload(callback);
    await running;
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));

    expect(i.log.error).not.toHaveBeenCalled();
    expect(i.log.warn).not.toHaveBeenCalled();
    // Only the final writes of the stop itself, each once — nothing of the poll's error path.
    expect(i.setState.mock.calls.map(call => call[0] as string).sort()).toEqual([
      "info.connection",
      "info.systemsAllOnline",
      "info.systemsOnline",
      "systems.server_a.info.online",
    ]);
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Poll ended by shutdown"));
  });

  it("drops the result of a poll that completes after onUnload instead of writing it", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    let resolveSystems!: (systems: BeszelSystem[]) => void;
    client.getSystems.mockImplementationOnce(
      () =>
        new Promise<BeszelSystem[]>(resolve => {
          resolveSystems = resolve;
        }),
    );
    const running = i.poll();
    stateMgr.updateSystem.mockClear();
    i.setState.mockClear();

    i.onUnload(vi.fn());
    resolveSystems([makeSystem()]); // the Hub answered a moment too late
    await running;

    expect(stateMgr.updateSystem).not.toHaveBeenCalled();
    expect(i.setState).not.toHaveBeenCalledWith("info.connection", { val: true, ack: true });
  });

  it("drops a poll whose DETAIL requests are what the shutdown aborted (v0.18.0)", async () => {
    // The three start requests are done; the shutdown lands while the extra collections
    // are in flight. Those rejections are caught as non-fatal inside fetchExtras — so
    // without the second check the fan-out would still run and write `info.online = true`
    // over the offline states onUnload just wrote.
    const { adapter, client, stateMgr } = await setupReady({
      metrics_services: true,
      metrics_servicesDetails: true,
    });
    const i = internalOf(adapter);
    let rejectUnits!: (err: Error) => void;
    client.getSystemdServices.mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectUnits = reject;
        }),
    );
    const callsBefore = client.getSystemdServices.mock.calls.length;
    const running = i.poll();
    // Let the poll get PAST its first shutdown check (the three start requests are
    // answered) and into the stalled unit request — only then does the shutdown land.
    await vi.waitFor(() => expect(client.getSystemdServices.mock.calls.length).toBe(callsBefore + 1));
    stateMgr.updateSystem.mockClear();
    stateMgr.prepareForPoll.mockClear();
    stateMgr.cleanupSystems.mockClear();
    client.cancelAll.mockImplementation(() => rejectUnits(new Error("Request aborted")));

    i.onUnload(vi.fn());
    await running;

    expect(stateMgr.prepareForPoll).not.toHaveBeenCalled();
    expect(stateMgr.updateSystem).not.toHaveBeenCalled();
    expect(stateMgr.cleanupSystems).not.toHaveBeenCalled();
  });

  it("onReady stops after a first poll that the shutdown interrupted — no timer, no 'started' line (v0.18.0)", async () => {
    // js-controller refuses setInterval during shutdown (with a warning) and returns
    // undefined; the adapter must not even try, nor announce a start that is over.
    const { adapter, client } = setup();
    const i = internalOf(adapter);
    let resolveSystems!: (systems: BeszelSystem[]) => void;
    client.getSystems.mockImplementationOnce(
      () =>
        new Promise<BeszelSystem[]>(resolve => {
          resolveSystems = resolve;
        }),
    );
    const starting = i.onReady();
    await vi.waitFor(() => expect(client.getSystems).toHaveBeenCalled());
    i.setInterval.mockClear();
    i.log.info.mockClear();

    i.onUnload(vi.fn());
    resolveSystems([makeSystem()]);
    await starting;

    expect(i.setInterval).not.toHaveBeenCalled();
    expect(i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("started"));
  });

  it("a container fetch aborted by the shutdown is not a warning either", async () => {
    const { adapter, client } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    let rejectContainers!: (err: Error) => void;
    client.getContainers.mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectContainers = reject;
        }),
    );
    const running = i.poll();
    client.cancelAll.mockImplementation(() => rejectContainers(new Error("Request aborted")));
    i.log.warn.mockClear();

    i.onUnload(vi.fn());
    await running;

    expect(i.log.warn).not.toHaveBeenCalled();
  });
});

describe("BeszelAdapter poll — happy path", () => {
  it("updates every system, marks connected and resolves safeNames first", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    const sysA = makeSystem();
    const sysB = makeSystem({ id: "sys002", name: "Server B" });
    client.getSystems.mockResolvedValue([sysA, sysB]);
    stateMgr.updateSystem.mockClear();

    await i.poll();

    expect(stateMgr.prepareForPoll).toHaveBeenCalledWith([sysA, sysB]);
    expect(stateMgr.updateSystem).toHaveBeenCalledTimes(2);
    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: true, ack: true });
    expect(i.lastSystemCount).toBe(2);
  });

  it("skips overlapping polls (in-flight guard)", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    let release!: (v: BeszelSystem[]) => void;
    client.getSystems.mockImplementationOnce(
      () =>
        new Promise<BeszelSystem[]>(resolve => {
          release = resolve;
        }),
    );
    const first = i.poll();
    await i.poll(); // must bail out via isPolling
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("previous poll still running"));
    release([]);
    await first;
  });

  it("fetches containers only when the toggle is on", async () => {
    const { adapter, client } = await setupReady({ metrics_containers: false });
    client.getContainers.mockClear();
    await internalOf(adapter).poll();
    expect(client.getContainers).not.toHaveBeenCalled();

    const on = await setupReady({ metrics_containers: true });
    await internalOf(on.adapter).poll();
    expect(on.client.getContainers).toHaveBeenCalled();
  });

  it("F1: passes containersAvailable=false to updateSystem when the container fetch fails", async () => {
    const { adapter, client, stateMgr } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    client.getContainers.mockRejectedValue(errnoError("403", "FORBIDDEN"));
    stateMgr.updateSystem.mockClear();

    await i.poll();

    // A failed container fetch must reach the StateManager as containersAvailable=false
    // (5th arg) so it freezes the container tree instead of pruning it.
    expect(stateMgr.updateSystem).toHaveBeenCalled();
    expect(stateMgr.updateSystem.mock.calls[0][4]).toBe(false);
  });

  it("F1: passes containersAvailable=true when the container fetch succeeds", async () => {
    const { adapter, stateMgr } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    stateMgr.updateSystem.mockClear();

    await i.poll();

    expect(stateMgr.updateSystem.mock.calls[0][4]).toBe(true);
  });

  it("DP4: writes the fleet rollup — total, online and the all-up flag", async () => {
    // The rollup states were written but never asserted: blanking them out, or
    // pinning allUp to true, kept the suite green (audit 2026-08-22).
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockResolvedValue([
      makeSystem(),
      makeSystem({ id: "sys002", name: "Server B", status: "down" }),
      makeSystem({ id: "sys003", name: "Server C" }),
    ]);
    await i.poll();
    expect(i.setState).toHaveBeenCalledWith("info.systemsTotal", { val: 3, ack: true });
    expect(i.setState).toHaveBeenCalledWith("info.systemsOnline", { val: 2, ack: true });
    expect(i.setState).toHaveBeenCalledWith("info.systemsAllOnline", { val: false, ack: true });
  });

  it("DP4: allUp is true only when every system reports up", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockResolvedValue([makeSystem(), makeSystem({ id: "sys002", name: "Server B" })]);
    await i.poll();
    expect(i.setState).toHaveBeenCalledWith("info.systemsAllOnline", { val: true, ack: true });
  });

  it("v0.11.0: reports the datapoints a poll created and removed", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.takeChangeCounts.mockReturnValue({ created: 12, removed: 3 });
    i.log.info.mockClear();
    await i.poll();
    expect(i.log.info).toHaveBeenCalledWith("Object tree updated: created 12 datapoint(s), removed 3 datapoint(s)");
  });

  it("names both sides of the balance, the unchanged one with 0", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);

    stateMgr.takeChangeCounts.mockReturnValue({ created: 4, removed: 0 });
    i.log.info.mockClear();
    await i.poll();
    expect(i.log.info).toHaveBeenCalledWith("Object tree updated: created 4 datapoint(s), removed 0 datapoint(s)");

    stateMgr.takeChangeCounts.mockReturnValue({ created: 0, removed: 7 });
    i.log.info.mockClear();
    await i.poll();
    expect(i.log.info).toHaveBeenCalledWith("Object tree updated: created 0 datapoint(s), removed 7 datapoint(s)");
  });

  it("v0.11.0: stays silent when the object tree did not change", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.takeChangeCounts.mockReturnValue({ created: 0, removed: 0 });
    i.log.info.mockClear();
    await i.poll();
    // A plain restart must not add a line to the user's log every minute.
    expect(i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("Object tree updated"));
  });

  it("the three fleet rollup states are instance objects — they exist from the install on", () => {
    // Created lazily on the first successful poll until v0.12.x: a fresh install with
    // the Hub unreachable had none of them, and the shutdown/error paths had to guard
    // on "were they created yet". nut2 ships its summary states in the manifest; so
    // does beszel now. The property lives in io-package.json — only this test can hold it.
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "io-package.json"), "utf8")) as {
      instanceObjects: Array<{ _id: string; type: string; common: Record<string, unknown> }>;
    };
    const byId = new Map(manifest.instanceObjects.map(o => [o._id, o]));
    expect(byId.get("info.systemsTotal")?.common).toMatchObject({ type: "number", role: "value", def: 0 });
    expect(byId.get("info.systemsOnline")?.common).toMatchObject({ type: "number", role: "value", def: 0 });
    expect(byId.get("info.systemsAllOnline")?.common).toMatchObject({ type: "boolean", role: "indicator" });
    // No default here: js-controller writes one from the manifest like a real value before `onReady`,
    // and the move from `info.systemsAllUp` would then keep it instead of the user's old value.
    expect(byId.get("info.systemsAllOnline")?.common).not.toHaveProperty("def");
  });

  it("every manifest object is refreshed at runtime, so an existing tree gets the new texts", async () => {
    // js-controller creates instanceObjects only where they are MISSING. Without an
    // explicit extendObject a corrected name/description reaches fresh installs only,
    // while the manifest and every gate look green (fleet rule, krobi 2026-09-03).
    const manifest = JSON.parse(readFileSync(join(__dirname, "..", "io-package.json"), "utf8")) as {
      instanceObjects: Array<{ _id: string }>;
    };
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const touched = i.extendObject.mock.calls.map(c => c[0] as string);
    for (const obj of manifest.instanceObjects) {
      expect(touched, `${obj._id} must be refreshed in onReady`).toContain(obj._id);
    }
  });

  it("refreshes the manifest objects WITHOUT preserve — the old name must not survive", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    const call = i.extendObject.mock.calls.find(c => c[0] === "info.systemsTotal");
    expect(call, "info.systemsTotal must be refreshed").toBeDefined();
    // A third argument would be the preserve option — that is exactly what froze the
    // English wording on upgraded installations.
    expect(call![2]).toBeUndefined();
    expect((call![1] as { common: Record<string, unknown> }).common.desc).toBeDefined();
  });

  it("DP4: never creates the rollup objects at runtime — the manifest owns them", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    await i.poll();
    expect(i.setObjectNotExistsAsync).not.toHaveBeenCalled();
  });

  it("groups several containers of the SAME system into one list", async () => {
    const { adapter, client, stateMgr } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    client.getContainers.mockResolvedValue([
      { id: "c1", system: "sys001", name: "nginx", status: "running", health: 2, cpu: 1, memory: 10, image: "n" },
      { id: "c2", system: "sys001", name: "pg", status: "running", health: 2, cpu: 1, memory: 10, image: "p" },
    ]);
    stateMgr.updateSystem.mockClear();
    await i.poll();
    const passed = stateMgr.updateSystem.mock.calls[0][2] as Array<{ id: string }>;
    expect(passed.map(c => c.id)).toEqual(["c1", "c2"]);
  });

  it("F5: passes each system only its own containers (grouped by the poll)", async () => {
    const { adapter, client, stateMgr } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    client.getSystems.mockResolvedValue([makeSystem(), makeSystem({ id: "sys002", name: "Server B" })]);
    client.getContainers.mockResolvedValue([
      { id: "c1", system: "sys001", name: "nginx", status: "running", health: 2, cpu: 1, memory: 10, image: "n" },
      { id: "c2", system: "sys002", name: "pg", status: "running", health: 2, cpu: 1, memory: 10, image: "p" },
    ]);
    stateMgr.updateSystem.mockClear();

    await i.poll();

    const containersFor = (id: string): string[] => {
      const call = stateMgr.updateSystem.mock.calls.find(c => (c[0] as BeszelSystem).id === id);
      return (call?.[2] as Array<{ id: string }>).map(c => c.id);
    };
    expect(containersFor("sys001")).toEqual(["c1"]);
    expect(containersFor("sys002")).toEqual(["c2"]);
  });
});

describe("BeszelAdapter poll — per-system failure dedup", () => {
  it("warns on the first failure, demotes repeats to debug, clears on success", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.updateSystem.mockRejectedValue(new Error("redis hiccup"));

    await i.poll();
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Failed to update system 'Server A'"));
    expect(i.failedSystems.has("sys001")).toBe(true);

    i.log.warn.mockClear();
    await i.poll();
    expect(i.log.warn).not.toHaveBeenCalled(); // repeat → debug
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Failed to update system 'Server A'"));

    stateMgr.updateSystem.mockResolvedValue(undefined);
    await i.poll();
    expect(i.failedSystems.has("sys001")).toBe(false);
  });

  it("one bad system does not poison the others", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    const sysA = makeSystem();
    const sysB = makeSystem({ id: "sys002", name: "Server B" });
    client.getSystems.mockResolvedValue([sysA, sysB]);
    stateMgr.updateSystem.mockImplementation((system: BeszelSystem) => {
      if (system.id === "sys001") {
        return Promise.reject(new Error("bad records"));
      }
      return Promise.resolve();
    });

    await i.poll();
    expect(i.failedSystems.has("sys001")).toBe(true);
    expect(i.failedSystems.has("sys002")).toBe(false);
    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: true, ack: true });
  });
});

describe("BeszelAdapter poll — error classification routing", () => {
  it("UNAUTHORIZED invalidates the token and escalates: 3× error, then suppression notice, then debug", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValue(errnoError("401", "UNAUTHORIZED"));

    for (let n = 1; n <= 3; n++) {
      i.log.error.mockClear();
      i.pollRetryAt = 0; // step over the back-off — this test is about the log lines
      await i.poll();
      expect(client.invalidateToken).toHaveBeenCalled();
      expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("Login to the Beszel Hub failed"));
    }
    i.log.error.mockClear();
    i.pollRetryAt = 0;
    await i.poll(); // 4th
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("suppressing further login errors"));
    i.log.error.mockClear();
    i.pollRetryAt = 0;
    await i.poll(); // 5th
    expect(i.log.error).not.toHaveBeenCalled();
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Login still failing (attempt 5)"));
  });

  it("names the likely cause of each kind of failed login", async () => {
    const hints: Array<[string, string]> = [
      ["AUTH_FAILED", "wrong e-mail or password"],
      ["MFA_REQUIRED", "one-time password"],
      ["PASSWORD_AUTH_DISABLED", "password login is switched off"],
      ["AUTH_FORBIDDEN", "not verified"],
      ["UNAUTHORIZED", "rejected the login"],
    ];
    for (const [code, hint] of hints) {
      const { adapter, client } = await setupReady();
      const i = internalOf(adapter);
      client.getSystems.mockRejectedValue(errnoError("login", code));
      i.log.error.mockClear();
      await i.poll();
      expect(i.log.error, code).toHaveBeenCalledWith(expect.stringContaining(hint));
      expect(i.authFailCount, code).toBe(1);
    }
  });

  it("asks a Hub that keeps answering with errors less often, at most 5 minutes apart", async () => {
    const { adapter, client } = await setupReady({ pollInterval: 60 });
    const i = internalOf(adapter);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      client.getSystems.mockRejectedValue(errnoError("HTTP 500", "HTTP_ERROR"));
      await i.poll();
      await i.poll();
      expect(i.pollRetryAt, "no back-off before the third failure").toBe(0);
      await i.poll();
      expect(i.pollRetryAt).toBe(now + 60_000);

      client.getSystems.mockClear();
      await i.poll(); // inside the back-off
      expect(client.getSystems).not.toHaveBeenCalled();

      for (let n = 0; n < 5; n++) {
        now = i.pollRetryAt;
        await i.poll();
      }
      expect(i.pollRetryAt - now, "capped at 5 minutes").toBe(5 * 60 * 1000);

      client.getSystems.mockResolvedValue([makeSystem()]);
      now = i.pollRetryAt;
      await i.poll();
      expect(i.errorCount).toBe(0);
      expect(i.pollRetryAt).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("asks with every poll while nobody answers, and leaves a 429 to its own waiting time", async () => {
    for (const code of ["ECONNREFUSED", "ETIMEDOUT", "RATE_LIMITED"]) {
      const { adapter, client } = await setupReady();
      const i = internalOf(adapter);
      client.getSystems.mockRejectedValue(errnoError("no", code));
      client.getSystems.mockClear();
      for (let n = 0; n < 5; n++) {
        await i.poll();
      }
      expect(client.getSystems, code).toHaveBeenCalledTimes(5);
    }
  });

  it("stops sending the password every poll once the login keeps failing (1, 2, 4 … intervals, at most 15 min)", async () => {
    const { adapter, client } = await setupReady({ pollInterval: 60 });
    const i = internalOf(adapter);
    let now = 1_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      client.getSystems.mockRejectedValue(errnoError("400", "AUTH_FAILED"));
      await i.poll();
      await i.poll();
      expect(i.pollRetryAt, "no back-off before the third failure").toBe(0);
      await i.poll(); // third failure: wait one interval
      expect(i.pollRetryAt).toBe(now + 60_000);

      client.getSystems.mockClear();
      await i.poll(); // inside the back-off
      expect(client.getSystems, "no login attempt while backing off").not.toHaveBeenCalled();

      now += 60_000;
      await i.poll(); // fourth failure: two intervals
      expect(client.getSystems).toHaveBeenCalled();
      expect(i.pollRetryAt).toBe(now + 120_000);

      for (let n = 0; n < 10; n++) {
        now = i.pollRetryAt;
        await i.poll();
      }
      expect(i.pollRetryAt - now, "capped at 15 minutes").toBe(15 * 60 * 1000);

      client.getSystems.mockResolvedValue([makeSystem()]);
      now = i.pollRetryAt;
      await i.poll();
      expect(i.authFailCount).toBe(0);
      expect(i.pollRetryAt).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it("logs in afresh ONCE when a Hub that had systems suddenly returns none (dead token)", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    client.invalidateToken.mockClear();
    client.getSystems.mockReset();
    // The dead token reads as an empty list; after the new login the list is back.
    client.getSystems.mockResolvedValueOnce([]).mockResolvedValueOnce([makeSystem()]);
    await i.poll();
    expect(client.invalidateToken).toHaveBeenCalledTimes(1);
    expect(client.getSystems).toHaveBeenCalledTimes(2);
    expect(stateMgr.updateSystem).toHaveBeenCalled();
    expect(i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("returns no systems"));
  });

  it("tells once that the account sees no systems when the list stays empty after a fresh login", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockResolvedValue([]);
    client.invalidateToken.mockClear();
    stateMgr.cleanupSystems.mockClear();
    await i.poll();
    expect(client.invalidateToken).toHaveBeenCalledTimes(1);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("returns no systems for this account"));
    // An empty answer never deletes devices (v0.13.0).
    expect(stateMgr.cleanupSystems).not.toHaveBeenCalled();

    i.log.info.mockClear();
    client.invalidateToken.mockClear();
    await i.poll();
    expect(client.invalidateToken, "one fresh login per empty streak").not.toHaveBeenCalled();
    expect(i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("returns no systems"));

    client.getSystems.mockResolvedValue([makeSystem()]);
    await i.poll(); // the streak ends
    client.getSystems.mockResolvedValue([]);
    await i.poll();
    expect(client.invalidateToken, "a new streak may log in again").toHaveBeenCalledTimes(1);
  });

  it("auth-fail counter resets after a successful poll", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValueOnce(errnoError("401", "UNAUTHORIZED"));
    await i.poll();
    expect(i.authFailCount).toBe(1);
    await i.poll(); // succeeds again
    expect(i.authFailCount).toBe(0);
  });

  it("FORBIDDEN on a data request warns without a role hint (Beszel's lists filter, they do not refuse)", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValue(errnoError("403", "FORBIDDEN"));
    await i.poll();
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("refused a data request (403)"));
    expect(i.log.error).not.toHaveBeenCalledWith(expect.stringContaining("role"));
  });

  it("names the likely cause of an untrusted certificate, a non-API answer and a truncated list", async () => {
    const cases: Array<[string, string]> = [
      ["DEPTH_ZERO_SELF_SIGNED_CERT", "certificate is not trusted"],
      ["INVALID_RESPONSE", "does the URL point at the Hub"],
      ["TRUNCATED", "more records than the adapter reads"],
      ["NOT_FOUND", "not found at this URL"],
    ];
    for (const [code, text] of cases) {
      const { adapter, client } = await setupReady();
      const i = internalOf(adapter);
      client.getSystems.mockRejectedValue(errnoError("x", code));
      await i.poll();
      expect(i.log.warn, code).toHaveBeenCalledWith(expect.stringContaining(text));
      expect(i.setState, code).toHaveBeenCalledWith("info.connection", { val: false, ack: true });
    }
  });

  it("a cut-off detail collection warns once and then keeps quiet", async () => {
    const { adapter, client } = setup({ metrics_smart: true });
    const i = internalOf(adapter);
    client.getSmartDevices.mockRejectedValue(errnoError("pages", "TRUNCATED"));
    await i.onReady();
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("more smart_devices records"));
    i.log.warn.mockClear();
    i.lastDetailFetch = 0; // the next detail read is due
    await i.poll();
    expect(client.getSmartDevices).toHaveBeenCalledTimes(2);
    expect(i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("more smart_devices records"));
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("smart_devices fetch failed"));
  });

  it("the same poll failure a second time goes to debug as ongoing", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValue(errnoError("HTTP 500: x", "HTTP_ERROR"));
    await i.poll();
    i.log.error.mockClear();
    await i.poll();
    expect(i.log.error).not.toHaveBeenCalled();
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Poll failed (ongoing)"));
  });

  it("RATE_LIMITED says once that the adapter waits (warn)", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockRejectedValue(errnoError("429", "RATE_LIMITED"));
    await i.poll();
    await i.poll();
    const lines = i.log.warn.mock.calls.filter(([line]: unknown[]) =>
      String(line).includes("refuses requests for now"),
    );
    expect(lines).toHaveLength(1);
  });

  it("an unreachable Hub is a state, not a log line: NETWORK and TIMEOUT stay at debug, also when they alternate", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    i.log.warn.mockClear();
    i.log.error.mockClear();
    client.getSystems.mockRejectedValueOnce(errnoError("refused", "ECONNREFUSED"));
    await i.poll();
    client.getSystems.mockRejectedValueOnce(errnoError("slow", "ETIMEDOUT"));
    await i.poll();
    client.getSystems.mockRejectedValueOnce(errnoError("dns", "ENOTFOUND"));
    await i.poll();
    expect(i.log.warn).not.toHaveBeenCalled();
    expect(i.log.error).not.toHaveBeenCalled();
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("not reachable (NETWORK)"));
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("not reachable (TIMEOUT)"));
    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: false, ack: true });
  });

  it("marks disconnected on failure and logs the recovery exactly once", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    // mockClear first: onReady already wrote `info.connection = false` before the
    // first poll, so without this the assertion below passes even when the error
    // path never touches the state at all (audit 2026-08-22 — the old test was
    // green with the whole write removed).
    i.setState.mockClear();
    client.getSystems.mockRejectedValueOnce(errnoError("refused", "ECONNREFUSED"));
    await i.poll();
    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: false, ack: true });

    await i.poll(); // success
    // The Hub was merely unreachable — its return is a state change, not news.
    expect(i.log.info).not.toHaveBeenCalledWith("Connection restored");
    expect(i.log.debug).toHaveBeenCalledWith("Connection restored");
    expect(i.lastErrorCode).toBe("");

    // After a real failure the recovery is reported, exactly once.
    client.getSystems.mockRejectedValueOnce(errnoError("502", "HTTP_ERROR"));
    await i.poll();
    await i.poll();
    expect(i.log.info).toHaveBeenCalledWith("Connection restored");
    i.log.info.mockClear();
    await i.poll(); // steady state — no repeated restore info
    expect(i.log.info).not.toHaveBeenCalledWith("Connection restored");
  });

  it("does not mark disconnected while polls keep succeeding", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.setState.mockClear();
    await i.poll();
    expect(i.setState).not.toHaveBeenCalledWith("info.connection", { val: false, ack: true });
  });

  it("SEC-1: a generic poll error keeps Hub content out of the error-level log", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    // an HTTP_ERROR carries a Hub response-body snippet in its message.
    client.getSystems.mockRejectedValue(errnoError("HTTP 500: secret-hub-body", "HTTP_ERROR"));
    await i.poll();
    // error-level line (captured by opt-in Sentry) carries only the error class.
    expect(i.log.error).toHaveBeenCalledWith("Poll failed (HTTP_ERROR)");
    expect(i.log.error).not.toHaveBeenCalledWith(expect.stringContaining("secret-hub-body"));
    // the full detail is still available at debug for diagnostics.
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("secret-hub-body"));
  });
});

describe("BeszelAdapter poll — empty-systems guard", () => {
  it("does NOT clean up devices when a transient empty list arrives", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    await i.poll(); // lastSystemCount = 1
    stateMgr.cleanupSystems.mockClear();

    client.getSystems.mockResolvedValue([]);
    await i.poll();
    expect(stateMgr.cleanupSystems).not.toHaveBeenCalled();
  });

  it("does NOT clean up on an empty result even on the first poll after restart (F1)", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    client.getSystems.mockResolvedValue([]);
    stateMgr.cleanupSystems.mockClear();
    i.lastSystemCount = 0; // fresh instance, e.g. right after a restart
    await i.poll();
    // F1: an empty (transient / startup) systems response must NEVER wipe the
    // existing device trees — cleanupSystems runs only on a non-empty result.
    // A genuinely empty install has nothing to clean up anyway.
    expect(stateMgr.cleanupSystems).not.toHaveBeenCalled();
  });
});

// H2: the container-prune debounce moved out of main.ts into StateManager's
// per-group pruneGroup (tested in state-manager.test.ts). main.ts no longer
// computes a skipContainerPrune flag, so its dedicated F2 test is gone.

describe("BeszelAdapter poll — system_details cadence (F2)", () => {
  it("fetches details once for a new system and attaches them", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    const details: SystemDetails = { hostname: "srv-a", cores: 8 };
    client.getSystemDetails.mockResolvedValue(new Map([["sys001", details]]));

    await i.onReady(); // first poll fetches + attaches
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);
    const system = stateMgr.updateSystem.mock.calls[0][0] as BeszelSystem;
    expect(system.details).toEqual(details);

    // Steady state: same system id → no refetch.
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);
  });

  it("refetches when a never-seen system id appears", async () => {
    const { adapter, client } = await setupReady({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);

    client.getSystems.mockResolvedValue([makeSystem(), makeSystem({ id: "sysNEW", name: "Newcomer" })]);
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(2);
  });

  it("a failed details fetch is non-fatal and not retried every poll (attempted marker)", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystemDetails.mockRejectedValue(errnoError("404", "NOT_FOUND"));

    await i.onReady(); // first poll hits the 404
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("system_details fetch failed (non-fatal"));
    expect(stateMgr.updateSystem).toHaveBeenCalled(); // poll continued
    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: true, ack: true });

    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1); // 404'd Hub → no hammering
  });

  it("a 5xx from a proxy on the details read is retried, not taken as final (same rule as the extras)", async () => {
    const { adapter, client } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystemDetails.mockRejectedValueOnce(errnoError("502", "HTTP_ERROR"));
    await i.onReady();
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(2);
  });

  it("F3: a TRANSIENT details fetch error is NOT marked attempted and is retried next poll", async () => {
    const { adapter, client } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystemDetails.mockRejectedValue(errnoError("conn refused", "ECONNREFUSED"));

    await i.onReady(); // first poll: a NETWORK failure must not suppress the fetch
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);
    expect(i.detailsAttempted.size).to.equal(0); // not marked → will retry

    await i.poll(); // retries because nothing was marked attempted
    expect(client.getSystemDetails).toHaveBeenCalledTimes(2);
  });

  it("F3: a TIMEOUT is transient too — retried, not marked attempted", async () => {
    // The retry guard names two transient classes; only NETWORK was covered, so
    // dropping TIMEOUT from the condition went unnoticed (audit 2026-08-22).
    const { adapter, client } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystemDetails.mockRejectedValue(errnoError("slow hub", "ETIMEDOUT"));

    await i.onReady();
    expect(i.detailsAttempted.size).to.equal(0);
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(2);
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("willRetry=true"));
  });

  it("reads the details even with System info disabled — the device icon needs the OS", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_agentVersion: false });
    client.getSystemDetails.mockImplementation(() =>
      Promise.resolve(new Map<string, SystemDetails>([["sys001", { os: 2, hostname: "win" }]])),
    );
    await internalOf(adapter).onReady();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);
    // …and hands them over: the registry decides (per toggle) whether `info.*` gets written.
    const [system, , , , , , detailsAvailable] = stateMgr.updateSystem.mock.calls[0] as unknown[];
    expect((system as BeszelSystem).details).to.deep.equal({ os: 2, hostname: "win" });
    expect(detailsAvailable).to.equal(true);
  });

  it("marks the details UNKNOWN (not available) while no read has succeeded yet", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_agentVersion: true });
    client.getSystemDetails.mockRejectedValue(errnoError("slow hub", "ETIMEDOUT"));
    await internalOf(adapter).onReady();
    const [, , , , , , detailsAvailable] = stateMgr.updateSystem.mock.calls[0] as unknown[];
    expect(detailsAvailable).to.equal(false);
  });

  it("re-reads the details when a system comes back UP — the Hub refreshed them on reconnect", async () => {
    const { adapter, client } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystems.mockImplementation(() => Promise.resolve([makeSystem({ status: "up" })]));
    await i.onReady();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(1);
    await i.poll();
    expect(client.getSystemDetails, "steady up: no re-read").toHaveBeenCalledTimes(1);
    client.getSystems.mockImplementation(() => Promise.resolve([makeSystem({ status: "down" })]));
    await i.poll();
    expect(client.getSystemDetails, "going down alone re-reads nothing").toHaveBeenCalledTimes(1);
    client.getSystems.mockImplementation(() => Promise.resolve([makeSystem({ status: "up" })]));
    await i.poll();
    expect(client.getSystemDetails, "back up: the Hub has fresh details").toHaveBeenCalledTimes(2);
    await i.poll();
    expect(client.getSystemDetails, "and then it is quiet again").toHaveBeenCalledTimes(2);
  });

  it("reads the details of a pending system once it connects for the first time", async () => {
    const { adapter, client } = setup({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    client.getSystems.mockImplementation(() => Promise.resolve([makeSystem({ status: "pending" })]));
    await i.onReady();
    await i.poll();
    expect(client.getSystemDetails, "pending is attempted once, then left alone").toHaveBeenCalledTimes(1);
    client.getSystems.mockImplementation(() => Promise.resolve([makeSystem({ status: "up" })]));
    await i.poll();
    expect(client.getSystemDetails).toHaveBeenCalledTimes(2);
  });
});

describe("BeszelAdapter poll — v0.7.2 bookkeeping pruning", () => {
  it("drops failedSystems/detailsAttempted/lastStatus/systemDetails entries of removed systems", async () => {
    const { adapter, client } = await setupReady({ metrics_agentVersion: true });
    const i = internalOf(adapter);
    i.failedSystems.add("Old Box");
    i.detailsAttempted.add("sysOLD");
    i.lastStatus.set("sysOLD", "up");
    i.systemDetails!.set("sysOLD", { hostname: "old" });

    client.getSystems.mockResolvedValue([makeSystem()]);
    await i.poll();

    expect(i.failedSystems.has("Old Box")).toBe(false);
    expect(i.detailsAttempted.has("sysOLD")).toBe(false);
    expect(i.lastStatus.has("sysOLD")).toBe(false);
    expect(i.systemDetails!.has("sysOLD")).toBe(false);
    // Current system's bookkeeping survives.
    expect(i.detailsAttempted.has("sys001")).toBe(true);
    expect(i.lastStatus.get("sys001")).toBe("up");
  });

  it("keeps the bookkeeping when a transient empty list arrives (same guard as cleanup)", async () => {
    const { adapter, client } = await setupReady();
    const i = internalOf(adapter);
    await i.poll();
    i.failedSystems.add("Server A");

    client.getSystems.mockResolvedValue([]);
    await i.poll();
    expect(i.failedSystems.has("Server A")).toBe(true);
  });
});

describe("BeszelAdapter onMessage", () => {
  it("answers unknown commands instead of leaving the callback hanging", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    await i.onMessage({
      command: "noSuchCommand",
      from: "system.adapter.admin.0",
      callback: { id: 1, message: "x", time: 0, ack: false },
    });
    expect(i.sendTo).toHaveBeenCalledWith(
      "system.adapter.admin.0",
      "noSuchCommand",
      // the adapter-core stand-in renders the catalog key of the translated text
      { error: "msgUnknownCommand" },
      expect.anything(),
    );
  });

  it("wires checkConnection end-to-end: real test-client, registered and released again", async () => {
    // The onMessage dependency block (client factory + the two lifecycle hooks)
    // was never executed by a test — only the router was tested in isolation.
    // Port 1 refuses instantly, so this exercises the whole wiring without a
    // stub client and without a slow network wait.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    await i.onMessage({
      command: "checkConnection",
      from: "system.adapter.admin.0",
      callback: { id: 1, message: "x", time: 0, ack: false },
      message: { url: "http://127.0.0.1:1", username: "u", password: "p" },
    });
    const [, command, response] = i.sendTo.mock.calls[0] as [string, string, { error?: string }];
    expect(command).toBe("checkConnection");
    expect(response.error, "a refused connection must surface as an error").toBeTruthy();
    // The short-lived client must be gone again — otherwise onUnload would try
    // to abort a completed client and the Set would grow without bound.
    expect(i.testClients.size).toBe(0);
  }, 10000);

  it("hands the router the Hub address of the settings", async () => {
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.config.url = "http://127.0.0.1:1";
    for (const url of ["http://127.0.0.1:1", "http://127.0.0.1:2"]) {
      await i.onMessage({
        command: "checkConnection",
        from: "system.adapter.javascript.0",
        callback: { id: 1, message: "x", time: 0, ack: false },
        message: { url, username: "u", password: "p" },
      });
    }
    const answers = i.sendTo.mock.calls.map((c: unknown[]) => (c[2] as { error?: string }).error);
    expect(answers).toHaveLength(2);
    expect(answers[0]).not.toBe("msgAdminOnly");
    expect(answers[1]).toBe("msgAdminOnly");
  }, 10000);

  it("logs instead of crashing when the message handler itself throws", async () => {
    // A malformed payload (no `command` accessor at all) reaches the router and
    // blows up there; the boundary try/catch must turn that into one error line.
    const { adapter } = await setupReady();
    const i = internalOf(adapter);
    i.sendTo.mockImplementation(() => {
      throw new Error("broker gone");
    });
    await i.onMessage({
      command: "noSuchCommand",
      from: "system.adapter.admin.0",
      callback: { id: 1, message: "x", time: 0, ack: false },
    });
    expect(i.log.error).toHaveBeenCalledWith(expect.stringContaining("onMessage failed: broker gone"));
  });
});

describe("BeszelAdapter poll — container availability dedup (L3)", () => {
  it("warns once while the container fetch keeps failing, then traces", async () => {
    const { adapter, client } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    client.getContainers.mockRejectedValue(errnoError("403", "FORBIDDEN"));

    await i.poll();
    expect(i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Container fetch failed"));

    i.log.warn.mockClear();
    await i.poll();
    expect(i.log.warn).not.toHaveBeenCalled();
    expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Container fetch failed"));
  });

  it("reports recovery once when the container fetch works again", async () => {
    const { adapter, client } = await setupReady({ metrics_containers: true });
    const i = internalOf(adapter);
    client.getContainers.mockRejectedValueOnce(errnoError("403", "FORBIDDEN"));
    await i.poll();

    i.log.info.mockClear();
    await i.poll(); // fetch succeeds again
    expect(i.log.info).toHaveBeenCalledWith("Container data is available again");

    i.log.info.mockClear();
    await i.poll(); // steady state — no repeat
    expect(i.log.info).not.toHaveBeenCalledWith("Container data is available again");
  });

  it.each(["ECONNREFUSED", "ETIMEDOUT"])(
    "an unreachable Hub (%s) is no news, and neither is its return",
    async code => {
      const { adapter, client } = await setupReady({ metrics_containers: true });
      const i = internalOf(adapter);
      client.getContainers.mockRejectedValueOnce(errnoError("gone", code));
      i.log.info.mockClear();
      i.log.warn.mockClear();

      await i.poll();
      expect(i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Container fetch failed"));
      await i.poll();
      expect(i.log.warn).not.toHaveBeenCalled();
      expect(i.log.info).not.toHaveBeenCalled();
    },
  );

  it("does not touch the Hub when the container toggle is off (no failure state either)", async () => {
    const { adapter, client, stateMgr } = await setupReady({ metrics_containers: false });
    const i = internalOf(adapter);
    stateMgr.updateSystem.mockClear();
    await i.poll();
    expect(client.getContainers).not.toHaveBeenCalled();
    // Toggle-off is "nothing to show", not a failure → containersAvailable stays true.
    expect(stateMgr.updateSystem.mock.calls[0][4]).toBe(true);
  });
});

describe("BeszelAdapter poll — guards", () => {
  it("does nothing when the adapter never finished booting (no client)", async () => {
    const { adapter, client } = setup(); // onReady deliberately NOT run
    const i = internalOf(adapter);
    await i.poll();
    expect(client.getSystems).not.toHaveBeenCalled();
    expect(i.setState).not.toHaveBeenCalled();
  });
});

describe("BeszelAdapter stale online indicators", () => {
  it("clears the online indicators at startup, after the snapshot and before the first poll", async () => {
    const { adapter, stateMgr, client } = setup();
    const order: string[] = [];
    stateMgr.snapshotExistingStates.mockImplementation(() => {
      order.push("snapshot");
      return Promise.resolve();
    });
    stateMgr.markAllOffline.mockImplementation(() => {
      order.push("markAllOffline");
      return Promise.resolve();
    });
    client.getSystems.mockImplementation(() => {
      order.push("poll");
      return Promise.resolve([makeSystem()]);
    });

    await internalOf(adapter).onReady();

    expect(order).toEqual(["snapshot", "markAllOffline", "poll"]);
  });

  it("clears the online indicators even when the start is refused (credentials to re-enter after an upgrade)", async () => {
    // The early return used to come BEFORE the offline marking: every system kept
    // the previous run's green dot for good, next to info.connection = false.
    const { adapter, stateMgr, client } = setup({ url: "" });
    await internalOf(adapter).onReady();
    expect(stateMgr.snapshotExistingStates).toHaveBeenCalledTimes(1);
    expect(stateMgr.markAllOffline).toHaveBeenCalledTimes(1);
    expect(client.getSystems).not.toHaveBeenCalled();
  });

  it("clears the online indicators on an invalid Hub URL too", async () => {
    const { adapter, stateMgr } = setup({ url: "ftp://nope" });
    await internalOf(adapter).onReady();
    expect(stateMgr.markAllOffline).toHaveBeenCalledTimes(1);
  });

  it("marks every known system offline when the adapter stops", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a", "systems.server_b"]);
    i.setState.mockClear();

    i.onUnload(vi.fn());

    expect(i.setState).toHaveBeenCalledWith("systems.server_a.info.online", { val: false, ack: true });
    expect(i.setState).toHaveBeenCalledWith("systems.server_b.info.online", { val: false, ack: true });
  });

  it("still completes the shutdown when there is no system yet", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue([]);
    const callback = vi.fn();

    i.onUnload(callback);

    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));
  });

  it("marks the systems offline when the Hub cannot be reached", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a"]);
    client.getSystems.mockRejectedValue(errnoError("refused", "ECONNREFUSED"));
    i.setState.mockClear();

    await i.poll();

    expect(i.setState).toHaveBeenCalledWith("info.connection", { val: false, ack: true });
    expect(i.setState).toHaveBeenCalledWith("systems.server_a.info.online", { val: false, ack: true });
  });

  it("takes the fleet rollup offline with it", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a"]);
    client.getSystems.mockRejectedValue(errnoError("refused", "ECONNREFUSED"));
    i.setState.mockClear();

    await i.poll();

    expect(i.setState).toHaveBeenCalledWith("info.systemsOnline", { val: 0, ack: true });
    expect(i.setState).toHaveBeenCalledWith("info.systemsAllOnline", { val: false, ack: true });
  });

  it("writes the rollup offline values on a failed FIRST poll too — the states exist from the install on", async () => {
    const { adapter, client, stateMgr } = setup();
    const i = internalOf(adapter);
    // Hub is down from the very first poll. The rollup states are instance objects,
    // so there is no "not created yet" — the summary must say 0 / false right away.
    client.getSystems.mockRejectedValue(errnoError("refused", "ECONNREFUSED"));
    stateMgr.knownSystemIds.mockReturnValue([]);
    await i.onReady();

    expect(i.setState).toHaveBeenCalledWith("info.systemsOnline", { val: 0, ack: true });
    expect(i.setState).toHaveBeenCalledWith("info.systemsAllOnline", { val: false, ack: true });
  });

  it("keeps the last status of every system while the Hub is gone and when the adapter stops", async () => {
    const { adapter, client, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a"]);
    client.getSystems.mockRejectedValue(errnoError("refused", "ECONNREFUSED"));
    i.setState.mockClear();

    await i.poll();
    await new Promise<void>(resolve => i.onUnload(resolve));

    const written = i.setState.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(written).toContain("systems.server_a.info.online");
    expect(written).not.toContain("systems.server_a.info.status");
  });
});

describe("BeszelAdapter drops the settings keys an earlier version declared", () => {
  it("nulls the four peak switches of 0.17.x and ends the start — the write restarts the instance", async () => {
    const { adapter, client } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValue({
      common: {},
      native: { metrics_cpuPeak: true, metrics_memoryPeak: false, metrics_diskPeak: true, metrics_networkPeak: false },
    });
    await i.onReady();
    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith("system.adapter.beszel.0", {
      native: { metrics_cpuPeak: null, metrics_memoryPeak: null, metrics_diskPeak: null, metrics_networkPeak: null },
    });
    expect(client.getSystems).not.toHaveBeenCalled();
  });

  it("an installation without them starts normally", async () => {
    const { adapter, client } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValue({ common: {}, native: { metrics_cpu: true, metrics_cpuPeak: null } });
    await i.onReady();
    expect(i.extendForeignObjectAsync).not.toHaveBeenCalledWith(
      "system.adapter.beszel.0",
      expect.objectContaining({ native: expect.anything() }),
    );
    expect(client.getSystems).toHaveBeenCalled();
  });
});

describe("BeszelAdapter clears the stopInstance flag it used to ship with", () => {
  // Measured on the live server 2026-08-27: dropping the entry from the manifest only
  // helps FRESH installs. An upgrade merges the manifest into the existing instance
  // object and never removes a key, so `stopInstance: true` survives — the host keeps
  // killing the process and every shutdown write stays dead code.
  it("switches the flag off when the instance object still carries it", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValue({
      common: { supportedMessages: { stopInstance: true, checkConnection: true } },
    });

    await i.onReady();

    // The WHOLE key goes, not just the flag. `supportedMessages` is a positive list:
    // an object whose entries are all `false` tells js-controller "no messages at all",
    // so the adapter never subscribes and the Test-Connection button dies silently.
    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith("system.adapter.beszel.0", {
      common: { supportedMessages: null },
    });
  });

  it("stops the start right there — the host is already restarting the instance", async () => {
    const { adapter, client, stateMgr } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValue({
      common: { supportedMessages: { stopInstance: true } },
    });

    await i.onReady();

    // Carrying on would work against a process that is already going down: failed
    // state writes and a closed objects database in the user's log (live-measured).
    expect(client.getSystems).not.toHaveBeenCalled();
    expect(stateMgr.snapshotExistingStates).not.toHaveBeenCalled();
    expect(i.setInterval).not.toHaveBeenCalled();
  });

  it("corrects an instance that an EARLIER fix left on { stopInstance: false }", async () => {
    // The old guard keyed on `stopInstance` being truthy, so once it had written
    // `{ stopInstance: false }` itself it never matched again and left the half-corrected
    // object standing for good. In govee-smart that state killed the message box; beszel
    // escaped only because its manifest carried `checkConnection: true` until v0.11.x and
    // the merge keeps that entry. Correcting on "the key exists at all" ends the loop.
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockResolvedValue({
      common: { supportedMessages: { stopInstance: false } },
    });

    await i.onReady();

    expect(i.extendForeignObjectAsync).toHaveBeenCalledWith("system.adapter.beszel.0", {
      common: { supportedMessages: null },
    });
  });

  it("writes nothing on a fresh install that never had the entry", async () => {
    const { adapter } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockImplementation((id: string) =>
      Promise.resolve(id === "system.adapter.beszel.0" ? { common: { name: "beszel" } } : null),
    );

    await i.onReady();

    expect(i.extendForeignObjectAsync).not.toHaveBeenCalled();
  });

  it("starts up normally when the instance object cannot be read", async () => {
    const { adapter, client } = setup();
    const i = internalOf(adapter);
    i.getForeignObjectAsync.mockRejectedValue(new Error("objects db unreachable"));

    await i.onReady();

    expect(client.getSystems).toHaveBeenCalledTimes(1);
  });

  it("takes the fleet rollup down on shutdown too, not just the single systems", async () => {
    const { adapter, stateMgr } = await setupReady();
    const i = internalOf(adapter);
    stateMgr.knownSystemIds.mockReturnValue(["systems.server_a"]);
    i.setState.mockClear();
    const callback = vi.fn();

    i.onUnload(callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalledTimes(1));

    expect(i.setState).toHaveBeenCalledWith("info.systemsOnline", { val: 0, ack: true });
    expect(i.setState).toHaveBeenCalledWith("info.systemsAllOnline", { val: false, ack: true });
  });
});

describe("BeszelAdapter — cadence of the detail collections (v0.17.0)", () => {
  it("reads the two SLOW collections once, not on every poll", async () => {
    // The Hub refreshes ZFS details roughly hourly and SMART data even more rarely.
    // Reading them every 60s would be load on the Hub for data that cannot have changed.
    const { adapter, client } = await setupReady({
      metrics_zfs: true,
      metrics_zfsDetails: true,
      metrics_smart: true,
    });
    const i = internalOf(adapter);
    await i.poll();
    await i.poll();
    await i.poll();
    expect(client.getZfsPoolDetails.mock.calls.length, "zfs_pools once").to.equal(1);
    expect(client.getSmartDevices.mock.calls.length, "smart_devices once").to.equal(1);
  });

  it("reads the systemd units on EVERY poll — the Hub rewrites that table every sample", async () => {
    const { adapter, client } = await setupReady({
      metrics_services: true,
      metrics_servicesDetails: true,
    });
    const i = internalOf(adapter);
    await i.poll();
    await i.poll();
    expect(client.getSystemdServices.mock.calls.length).to.be.greaterThan(1);
  });

  it("asks for nothing while all three toggles are off", async () => {
    const { adapter, client } = await setupReady({});
    await internalOf(adapter).poll();
    expect(client.getZfsPoolDetails.mock.calls.length).to.equal(0);
    expect(client.getSmartDevices.mock.calls.length).to.equal(0);
    expect(client.getSystemdServices.mock.calls.length).to.equal(0);
  });

  it("a failing detail fetch costs neither the other collections nor the poll", async () => {
    const { adapter, client } = setup({
      metrics_zfs: true,
      metrics_zfsDetails: true,
      metrics_smart: true,
    });
    client.getZfsPoolDetails.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    await internalOf(adapter).onReady();
    expect(client.getSmartDevices.mock.calls.length, "the other one still ran").to.equal(1);
  });

  it("stops asking for a collection the Hub does not have (404) until the next restart (v0.18.0)", async () => {
    // An older Hub without `systemd_services` used to cost one dead request per poll —
    // for the life of the process.
    const { adapter, client } = setup({ metrics_services: true, metrics_servicesDetails: true });
    const i = internalOf(adapter);
    client.getSystemdServices.mockImplementation(() => Promise.reject(errnoError("HTTP 404", "NOT_FOUND")));
    await i.onReady();
    await i.poll();
    await i.poll();
    expect(client.getSystemdServices).toHaveBeenCalledTimes(1);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("systemd_services"));
  });

  it("treats 403 (no read rule for this user) as definitive too", async () => {
    const { adapter, client } = setup({ metrics_smart: true });
    const i = internalOf(adapter);
    client.getSmartDevices.mockImplementation(() => Promise.reject(errnoError("HTTP 403", "FORBIDDEN")));
    i.lastDetailFetch = 0;
    await i.onReady();
    i.lastDetailFetch = 0; // pretend the 15 minutes passed
    await i.poll();
    expect(client.getSmartDevices).toHaveBeenCalledTimes(1);
  });

  it("retries a transient failure of a slow collection after the usual 15 minutes, not every poll", async () => {
    const { adapter, client } = setup({ metrics_smart: true });
    const i = internalOf(adapter);
    client.getSmartDevices.mockImplementation(() => Promise.reject(errnoError("slow hub", "ETIMEDOUT")));
    await i.onReady();
    await i.poll();
    await i.poll();
    expect(client.getSmartDevices, "not retried on the very next polls").toHaveBeenCalledTimes(1);
    i.lastDetailFetch = 0; // the 15 minutes are over
    await i.poll();
    expect(client.getSmartDevices).toHaveBeenCalledTimes(2);
    expect(i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("smart_devices"));
  });

  it("a 5xx from the Hub is transient as well — the collection is not written off", async () => {
    const { adapter, client } = setup({ metrics_services: true, metrics_servicesDetails: true });
    const i = internalOf(adapter);
    client.getSystemdServices.mockImplementation(() => Promise.reject(errnoError("HTTP 502", "HTTP_ERROR")));
    await i.onReady();
    await i.poll();
    expect(client.getSystemdServices).toHaveBeenCalledTimes(2);
  });
});

describe("BeszelAdapter — what each system gets from the detail collections (v0.18.0)", () => {
  /**
   * The `extras` argument `updateSystem` received for a system id in the LAST poll.
   *
   * @param stateMgr The fake state manager whose `updateSystem` calls are inspected.
   * @param id Hub id of the system.
   */
  const extrasFor = (stateMgr: FakeStateMgr, id: string): Record<string, unknown> | undefined => {
    const calls = stateMgr.updateSystem.mock.calls as unknown[][];
    const call = [...calls].reverse().find(c => (c[0] as BeszelSystem).id === id);
    return call?.[5] as Record<string, unknown> | undefined;
  };
  const twoSystems = [makeSystem(), makeSystem({ id: "sys002", name: "Server B" })];

  it("hands EVERY polled system an explicit list after a successful read — an empty one prunes", async () => {
    // Only sys001 has a SMART device. The old seeding only marked systems that already
    // had a record, so a system whose last device was pulled kept it forever.
    // The slow collections are read on the FIRST poll (onReady) and then not for 15 min,
    // so the fixtures go in before the start.
    const { adapter, client, stateMgr } = setup({ metrics_smart: true });
    client.getSystems.mockImplementation(() => Promise.resolve(twoSystems));
    client.getSmartDevices.mockImplementation(() =>
      Promise.resolve([{ id: "d1", system: "sys001", name: "sda", state: "PASSED" }]),
    );
    await internalOf(adapter).onReady();
    expect(extrasFor(stateMgr, "sys001")?.smartDevices).to.have.lengthOf(1);
    expect(extrasFor(stateMgr, "sys002")?.smartDevices, "no record → explicit empty list").to.deep.equal([]);
  });

  it("hands each system its own storage pool details from the zfs_pools read", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_zfs: true, metrics_zfsDetails: true });
    client.getSystems.mockImplementation(() => Promise.resolve(twoSystems));
    const pool = { id: "z1", system: "sys002", name: "tank", health: "ONLINE" };
    client.getZfsPoolDetails.mockImplementation(() => Promise.resolve([pool]));
    await internalOf(adapter).onReady();
    expect(extrasFor(stateMgr, "sys002")?.zfsPools).to.deep.equal([pool]);
    expect(extrasFor(stateMgr, "sys001")?.zfsPools, "no pool → explicit empty list").to.deep.equal([]);
  });

  it("hands nobody a list for a collection whose read failed — not even a system with rows elsewhere", async () => {
    const { adapter, client, stateMgr } = setup({
      metrics_smart: true,
      metrics_services: true,
      metrics_servicesDetails: true,
    });
    client.getSystems.mockImplementation(() => Promise.resolve(twoSystems));
    client.getSystemdServices.mockImplementation(() =>
      Promise.resolve([{ id: "u1", system: "sys001", name: "sshd.service", state: "active", sub: "running" }]),
    );
    client.getSmartDevices.mockImplementation(() => Promise.reject(new Error("404 collection missing")));
    await internalOf(adapter).onReady();
    for (const id of ["sys001", "sys002"]) {
      expect(extrasFor(stateMgr, id)?.smartDevices, `${id}: failed read must not look like "nothing there"`).to.be
        .undefined;
    }
    expect(extrasFor(stateMgr, "sys001")?.systemdServices).to.have.lengthOf(1);
    expect(extrasFor(stateMgr, "sys002")?.systemdServices).to.deep.equal([]);
  });

  it("leaves the slow collections out of the extras on the polls between their reads", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_zfs: true, metrics_zfsDetails: true });
    client.getSystems.mockImplementation(() => Promise.resolve(twoSystems));
    const i = internalOf(adapter);
    await i.onReady();
    expect(extrasFor(stateMgr, "sys002")?.zfsPools, "first poll reads").to.deep.equal([]);
    await i.poll();
    expect(extrasFor(stateMgr, "sys002")?.zfsPools, "second poll: not read → not handed over").to.be.undefined;
  });
});

describe("BeszelAdapter — network monitors (v0.19.0)", () => {
  const monitor = {
    id: "m1",
    system: "sys001",
    target: "1.1.1.1",
    protocol: "icmp",
    port: 0,
    interval: 60,
    res: 900,
    resAvg1h: 900,
    resMin1h: 800,
    resMax1h: 1000,
    loss1h: 0,
    enabled: true,
    updated: 1,
  };

  it("hands every system its monitors with the newest probe minute, every poll", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_networkMonitors: true });
    const probe = { monitor: "m1", total: 1, success: 1, created: 2 };
    client.getNetworkMonitors.mockResolvedValue([monitor]);
    client.getLatestMonitorProbes.mockResolvedValue(new Map([["m1", probe]]));
    await internalOf(adapter).onReady();
    await internalOf(adapter).poll();
    expect(client.getNetworkMonitors).toHaveBeenCalledTimes(2);
    const extras = stateMgr.updateSystem.mock.calls.at(-1)?.[5] as { networkMonitors?: unknown[] };
    expect(extras.networkMonitors).toEqual([{ monitor, probe }]);
  });

  it("a Hub without the collection (404, < 0.20) is asked once and told once", async () => {
    const { adapter, client } = setup({ metrics_networkMonitors: true });
    client.getNetworkMonitors.mockRejectedValue(errnoError("404", "NOT_FOUND"));
    const i = internalOf(adapter);
    await i.onReady();
    await i.poll();
    expect(client.getNetworkMonitors).toHaveBeenCalledTimes(1);
    expect(i.log.info).toHaveBeenCalledWith(expect.stringContaining("network_monitors"));
    expect(i.extrasUnsupported.has("monitors")).toBe(true);
  });

  it("a failed probe-minute read keeps the monitors (without the probe)", async () => {
    const { adapter, client, stateMgr } = setup({ metrics_networkMonitors: true });
    client.getNetworkMonitors.mockResolvedValue([monitor]);
    client.getLatestMonitorProbes.mockRejectedValue(errnoError("slow", "ETIMEDOUT"));
    await internalOf(adapter).onReady();
    const extras = stateMgr.updateSystem.mock.calls.at(-1)?.[5] as { networkMonitors?: unknown[] };
    expect(extras.networkMonitors).toEqual([{ monitor, probe: undefined }]);
  });

  it("the toggle off asks nothing", async () => {
    const { adapter, client } = setup({ metrics_networkMonitors: false });
    await internalOf(adapter).onReady();
    expect(client.getNetworkMonitors).not.toHaveBeenCalled();
  });
});

describe("call budget across a restart", () => {
  it("hands the places of the last minute to the next process", async () => {
    const first = setup();
    const budget = (first.adapter as unknown as { budget: CallBudget }).budget;
    budget.settle(await budget.take([HUB_SIGN_IN, HUB_API], "hub:8090", new AbortController().signal), true);
    await new Promise<void>(resolve => internalOf(first.adapter).onUnload(resolve));

    const second = setup();
    await internalOf(second.adapter).onReady();
    const held = (second.adapter as unknown as { budget: CallBudget }).budget.handOver();
    expect(held.map(h => [h.counterpart, h.lane, h.times.length])).toEqual([
      [HUB_SIGN_IN, "hub:8090", 1],
      [HUB_API, "hub:8090", 1],
    ]);
  });

  it("a data folder that cannot be written does not keep the stop from finishing", async () => {
    const { adapter } = setup();
    const root = data.dir;
    const file = join(root, "file");
    writeFileSync(file, "");
    data.dir = join(file, "below-a-file");
    await new Promise<void>(resolve => internalOf(adapter).onUnload(resolve));
    data.dir = root;
    expect(internalOf(adapter).log.debug).toHaveBeenCalledWith(expect.stringMatching(/^call budget not kept: /));
    expect(internalOf(adapter).setState).toHaveBeenCalledWith("info.connection", { val: false, ack: true });
  });
});
