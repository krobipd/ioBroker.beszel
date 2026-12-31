import { vi } from "vitest";
import type { BeszelClient } from "./beszel-client";
import { dispatchMessage, type MessageRouterDeps } from "./message-router";

// The router answers in the system language via adapter-core's I18n. Outside an adapter
// process the real module is not initialised, so the stand-in renders KEY plus the
// substituted arguments — a test then checks the catalog key AND the values, instead of
// pinning an English sentence.
vi.mock("@iobroker/adapter-core", () => ({
  I18n: {
    translate: (key: string, ...args: (string | number)[]): string => (args.length ? `${key}:${args.join("|")}` : key),
  },
}));

interface SentMessage {
  from: string;
  command: string;
  response: unknown;
  callback: ioBroker.MessageCallbackInfo | undefined;
}

interface TestHarness {
  sends: SentMessage[];
  logs: { level: "debug" | "warn"; msg: string }[];
  createdClients: { url: string; username: string; password: string; timeoutMs: number }[];
  /** v0.4.5: clients registered via `onTestClientCreated`. */
  registered: BeszelClient[];
  /** v0.4.5: clients de-registered via `onTestClientDone`. */
  completed: BeszelClient[];
  deps: MessageRouterDeps;
}

/**
 * Build a fresh test-harness with stub log/sendTo/createTestClient.
 *
 * @param checkConnectionResult Canned answer of the connection check, omitted = success
 * @param configuredUrl The Hub URL in the instance's settings
 */
function makeHarness(
  checkConnectionResult?: { success: true; systems: number } | { success: false; reason: string; code?: string },
  configuredUrl = "",
): TestHarness {
  const sends: SentMessage[] = [];
  const logs: { level: "debug" | "warn"; msg: string }[] = [];
  const createdClients: { url: string; username: string; password: string; timeoutMs: number }[] = [];
  const registered: BeszelClient[] = [];
  const completed: BeszelClient[] = [];

  const deps: MessageRouterDeps = {
    log: {
      debug: msg => logs.push({ level: "debug", msg }),
      warn: msg => logs.push({ level: "warn", msg }),
    },
    sendTo: (from, command, response, callback) => {
      sends.push({ from, command, response, callback });
    },
    configuredUrl,
    createTestClient: (url, username, password, timeoutMs) => {
      createdClients.push({ url, username, password, timeoutMs });
      return {
        checkConnection: () => Promise.resolve(checkConnectionResult ?? { success: true, systems: 2 }),
      } as unknown as BeszelClient;
    },
    onTestClientCreated: client => registered.push(client),
    onTestClientDone: client => completed.push(client),
  };

  return { sends, logs, createdClients, registered, completed, deps };
}

function buildMessage(overrides: Partial<ioBroker.Message>): ioBroker.Message {
  return {
    command: "checkConnection",
    // SEC-3a: checkConnection is gated to the admin/web config UI; the default
    // sender mimics the real admin "Test Connection" button origin.
    from: "system.adapter.admin.0",
    callback: { id: 1, message: "x", time: 0, ack: false },
    message: undefined,
    ...overrides,
  } as ioBroker.Message;
}

describe("dispatchMessage", () => {
  describe("default-branch contract (H4 v0.4.4 regression)", () => {
    it("sendTo({ error: <translated 'unknown command'> }) for an unrecognised command", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ command: "totallyMadeUpCommand" }), h.deps);

      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].command).to.equal("totallyMadeUpCommand");
      expect(h.sends[0].response).to.deep.equal({ error: "msgUnknownCommand" });
      expect(h.sends[0].callback).to.not.equal(undefined);
    });

    it("emits a debug-line tagged with the unknown command name", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ command: "weirdCmd" }), h.deps);

      const debugMsgs = h.logs.filter(l => l.level === "debug").map(l => l.msg);
      expect(debugMsgs.some(m => m.includes("unknown command 'weirdCmd'"))).to.equal(true);
    });

    it("never leaves callback ungerufen — sendTo is always invoked exactly once", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ command: "x" }), h.deps);
      await dispatchMessage(buildMessage({ command: "y" }), h.deps);
      await dispatchMessage(buildMessage({ command: "z" }), h.deps);

      expect(h.sends).to.have.lengthOf(3);
      for (const s of h.sends) {
        expect(s.callback).to.not.equal(undefined);
      }
    });
  });

  describe("entry log", () => {
    it("emits H1 entry-debug BEFORE the callback early-return — broadcast still visible", async () => {
      const h = makeHarness();
      await dispatchMessage({ command: "broadcast", from: "x", message: {} } as ioBroker.Message, h.deps);

      // No sendTo because no callback, but the entry-debug must have fired.
      expect(h.sends).to.have.lengthOf(0);
      const debugMsgs = h.logs.filter(l => l.level === "debug").map(l => l.msg);
      expect(debugMsgs.some(m => m.includes("onMessage: command='broadcast'"))).to.equal(true);
      expect(debugMsgs.some(m => m.includes("has-callback=false"))).to.equal(true);
    });
  });

  describe("checkConnection", () => {
    it("missing url/username/password → sendTo with error message", async () => {
      const h = makeHarness();
      await dispatchMessage(
        buildMessage({ command: "checkConnection", message: { url: "", username: "u", password: "p" } }),
        h.deps,
      );

      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].response).to.deep.equal({ error: "msgCredentialsRequired" });
      expect(h.createdClients).to.have.lengthOf(0);
    });

    it("complete config → creates testClient with creds and forwards the result", async () => {
      const h = makeHarness({ success: true, systems: 2 });
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "http://h", username: "u", password: "p" },
        }),
        h.deps,
      );

      expect(h.createdClients).to.deep.equal([{ url: "http://h", username: "u", password: "p", timeoutMs: 15000 }]);
      expect(h.sends).to.have.lengthOf(1);
      // H1: success maps to the { result } contract the admin ConfigSendto reads —
      // as the translated catalog text, not an English constant.
      expect(h.sends[0].response).to.deep.equal({ result: "msgConnected:2" });
    });

    it("a login that sees no systems is shown as an error with the assignment hint", async () => {
      const h = makeHarness({ success: true, systems: 0 });
      await dispatchMessage(
        buildMessage({ command: "checkConnection", message: { url: "http://h", username: "u", password: "p" } }),
        h.deps,
      );
      expect(h.sends[0].response).to.deep.equal({ error: "msgConnectedNoSystems" });
    });

    it("tests the URL the instance will use: trimmed, and refused with the instance's own reasons", async () => {
      const trimmed = makeHarness({ success: true, systems: 1 });
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: " http://h:8090/ ", username: "u", password: "p" },
        }),
        trimmed.deps,
      );
      expect(trimmed.createdClients[0].url).to.equal("http://h:8090");

      for (const url of ["http://h/?x=1", "http://h/#frag", "http://user:pw@h", "ftp://h"]) {
        const h = makeHarness({ success: true, systems: 1 });
        await dispatchMessage(
          buildMessage({ command: "checkConnection", message: { url, username: "u", password: "p" } }),
          h.deps,
        );
        expect(h.createdClients, url).to.have.lengthOf(0);
        expect(String((h.sends[0].response as { error?: string }).error), url).to.match(/^msgUrlInvalid:/);
      }
    });

    it("runs the test with the timeout the instance is configured with (v0.18.0)", async () => {
      const h = makeHarness({ success: true, systems: 2 });
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "http://h", username: "u", password: "p", requestTimeout: "7" },
        }),
        h.deps,
      );
      expect(h.createdClients[0].timeoutMs).to.equal(7000);
    });

    it("H1: a FAILED connection maps to { error } — never a false-positive success", async () => {
      const h = makeHarness({ success: false, reason: "Authentication failed — check username and password" });
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "http://h", username: "u", password: "wrong" },
        }),
        h.deps,
      );

      expect(h.sends).to.have.lengthOf(1);
      // The admin reads ONLY response.error/result. A failure MUST carry `error`
      // (not success/message) or ConfigSendto falls through to a green "Ok". The text
      // is the translated failure line carrying the raw reason.
      expect(h.sends[0].response).to.deep.equal({
        error: "msgConnectionFailed:Authentication failed — check username and password",
      });
      expect(h.sends[0].response).to.not.have.property("success");
    });

    it("a 404 names the likely mistake instead of the raw answer", async () => {
      const h = makeHarness({ success: false, reason: "HTTP 404: {}", code: "NOT_FOUND" });
      await dispatchMessage(
        buildMessage({ command: "checkConnection", message: { url: "http://h/wrong", username: "u", password: "p" } }),
        h.deps,
      );
      expect(h.sends[0].response).to.deep.equal({ error: "msgHubNotFound" });
    });

    it("any other failure keeps the raw reason", async () => {
      const h = makeHarness({ success: false, reason: "HTTP 500: boom", code: "HTTP_ERROR" });
      await dispatchMessage(
        buildMessage({ command: "checkConnection", message: { url: "http://h", username: "u", password: "p" } }),
        h.deps,
      );
      expect(h.sends[0].response).to.deep.equal({ error: "msgConnectionFailed:HTTP 500: boom" });
    });
  });

  describe("obj.message coercion (v0.5.0 S3)", () => {
    it("treats null obj.message like missing-fields (no throw on property access)", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ message: null }), h.deps);

      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].response).to.deep.equal({ error: "msgCredentialsRequired" });
      expect(h.createdClients).to.have.lengthOf(0);
    });

    it("treats string obj.message like missing-fields (no throw)", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ message: "junk" }), h.deps);

      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].response).to.have.property("error");
      expect(h.createdClients).to.have.lengthOf(0);
    });

    it("treats array obj.message like missing-fields", async () => {
      const h = makeHarness();
      await dispatchMessage(buildMessage({ message: [] }), h.deps);

      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].response).to.have.property("error");
    });
  });

  describe("test-client lifecycle hooks (v0.4.5 cancelAll-Latency)", () => {
    it("calls onTestClientCreated then onTestClientDone — adapter can track + abort at onUnload", async () => {
      const h = makeHarness({ success: true, systems: 2 });
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "http://h", username: "u", password: "p" },
        }),
        h.deps,
      );

      expect(h.registered).to.have.lengthOf(1);
      expect(h.completed).to.have.lengthOf(1);
      // The same client instance must travel through both hooks so the
      // adapter's Set add/delete matches up.
      expect(h.registered[0]).to.equal(h.completed[0]);
    });

    it("onTestClientDone fires even when checkConnection throws — Set never leaks", async () => {
      const sends: SentMessage[] = [];
      const registered: BeszelClient[] = [];
      const completed: BeszelClient[] = [];
      const failingClient = {
        checkConnection: () => {
          return Promise.reject(new Error("boom"));
        },
      } as unknown as BeszelClient;
      const deps: MessageRouterDeps = {
        log: { debug: () => {}, warn: () => {} },
        sendTo: (from, command, response, callback) => {
          sends.push({ from, command, response, callback });
        },
        configuredUrl: "",
        createTestClient: () => failingClient,
        onTestClientCreated: c => registered.push(c),
        onTestClientDone: c => completed.push(c),
      };
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "http://h", username: "u", password: "p" },
        }),
        deps,
      );

      // The throw is caught by the outer try/catch — but the finally
      // around the testClient must still call onTestClientDone so the
      // adapter's Set stays clean.
      expect(registered).to.have.lengthOf(1);
      expect(completed).to.have.lengthOf(1);
      expect(registered[0]).to.equal(completed[0]);
      // Outer catch sends the failure response via the { error } contract.
      expect(sends).to.have.lengthOf(1);
      expect(sends[0].response).to.have.property("error");
    });

    it("missing-config path does NOT register a test-client (none was created)", async () => {
      const h = makeHarness();
      await dispatchMessage(
        buildMessage({
          command: "checkConnection",
          message: { url: "", username: "u", password: "p" },
        }),
        h.deps,
      );

      expect(h.registered).to.have.lengthOf(0);
      expect(h.completed).to.have.lengthOf(0);
    });
  });

  describe("origin gate (SEC-3a)", () => {
    it("tests the configured Hub for a script, however its address is written", async () => {
      const h = makeHarness({ success: true, systems: 2 }, "http://hub:8090/ ");
      await dispatchMessage(
        buildMessage({
          from: "system.adapter.javascript.0",
          message: { url: "http://hub:8090", username: "u", password: "p" },
        }),
        h.deps,
      );
      expect(h.sends[0].response).to.deep.equal({ result: "msgConnected:2" });
      expect(h.logs.filter(l => l.level === "warn")).to.deep.equal([]);
    });

    it("rejects a script while no Hub is configured, with and without an address", async () => {
      for (const url of ["http://h", "", undefined]) {
        const h = makeHarness({ success: true, systems: 2 });
        await dispatchMessage(
          buildMessage({ from: "system.adapter.javascript.0", message: { url, username: "u", password: "p" } }),
          h.deps,
        );
        expect(h.createdClients).to.have.lengthOf(0);
        expect(h.sends.map(s => s.response)).to.deep.equal([{ error: "msgAdminOnly" }]);
      }
    });

    it("rejects any other address from a non-UI origin (e.g. a script) without making the request", async () => {
      const h = makeHarness({ success: true, systems: 2 }, "http://hub:8090");
      await dispatchMessage(
        buildMessage({
          from: "system.adapter.javascript.0",
          message: { url: "http://h", username: "u", password: "p" },
        }),
        h.deps,
      );
      // SSRF guard: no outbound test-client is ever created for a script origin.
      expect(h.createdClients).to.have.lengthOf(0);
      expect(h.sends).to.have.lengthOf(1);
      expect(h.sends[0].response).to.deep.equal({ error: "msgAdminOnly" });
      // the reject is visible at warn (so an unexpected-but-legit origin is recoverable).
      expect(h.logs.some(l => l.level === "warn" && l.msg.includes("rejected"))).to.equal(true);
    });

    it("allows checkConnection when the origin is missing (fail-safe — button must work)", async () => {
      const h = makeHarness({ success: true, systems: 2 });
      await dispatchMessage(
        buildMessage({
          from: undefined,
          message: { url: "http://h", username: "u", password: "p" },
        }),
        h.deps,
      );
      expect(h.createdClients).to.have.lengthOf(1);
    });

    it("allows checkConnection from the web config UI", async () => {
      const h = makeHarness({ success: true, systems: 2 });
      await dispatchMessage(
        buildMessage({
          from: "system.adapter.web.0",
          message: { url: "http://h", username: "u", password: "p" },
        }),
        h.deps,
      );
      expect(h.createdClients).to.have.lengthOf(1);
    });
  });
});
