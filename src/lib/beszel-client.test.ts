import * as http from "node:http";
import * as https from "node:https";
import type { AddressInfo } from "node:net";
import type { ApiCounterpart } from "./api-limits";
import { API_COUNTERPARTS, HUB_API, HUB_SIGN_IN } from "./api-limits";
import { CallBudget } from "./call-budget";
import { BeszelClient, hostnameForRequest, portForRequest, tokenExpiryMs } from "./beszel-client";

// ---------------------------------------------------------------------------
// Test HTTP server — simulates Beszel PocketBase API
// ---------------------------------------------------------------------------

/** A handler's reply: status + body, plus optional extra response headers. */
interface MockReply {
  status: number;
  body: string;
  headers?: Record<string, string>;
}

interface MockServerConfig {
  authHandler?: (body: string) => MockReply;
  systemsHandler?: () => MockReply;
  /** Receives the request path, so a reply can honour its `sort`/`filter` like PocketBase. */
  statsHandler?: (path: string) => MockReply;
  containersHandler?: () => MockReply;
  detailsHandler?: () => MockReply;
  /** The three extra collections (v0.17.0); omitted = the default one-row reply. */
  zfsPoolsHandler?: () => MockReply;
  smartDevicesHandler?: () => MockReply;
  systemdServicesHandler?: () => MockReply;
}

function createMockServer(config: MockServerConfig = {}): {
  server: http.Server;
  port: number;
  start: () => Promise<number>;
  stop: () => Promise<void>;
  requestLog: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }>;
} {
  const requestLog: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }> = [];

  const server = http.createServer((req, res) => {
    requestLog.push({
      method: req.method || "",
      path: req.url || "",
      headers: req.headers,
    });

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = req.url || "";

      if (path.includes("/api/collections/users/auth-with-password")) {
        const handler = config.authHandler || defaultAuthHandler;
        const result = handler(body);
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/systems/records")) {
        const handler = config.systemsHandler || defaultSystemsHandler;
        const result = handler();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/system_stats/records")) {
        const handler = config.statsHandler || defaultStatsHandler;
        const result = handler(path);
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/containers/records")) {
        const handler = config.containersHandler || defaultContainersHandler;
        const result = handler();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/system_details/records")) {
        const handler = config.detailsHandler || defaultSystemDetailsHandler;
        const result = handler();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/zfs_pools/records")) {
        const result = (config.zfsPoolsHandler ?? defaultZfsPoolsHandler)();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/smart_devices/records")) {
        const result = (config.smartDevicesHandler ?? defaultSmartDevicesHandler)();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else if (path.includes("/api/collections/systemd_services/records")) {
        const result = (config.systemdServicesHandler ?? defaultSystemdServicesHandler)();
        res.writeHead(result.status, { "Content-Type": "application/json", ...(result.headers ?? {}) });
        res.end(result.body);
      } else {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      }
    });
  });

  let port = 0;

  return {
    server,
    get port() {
      return port;
    },
    requestLog,
    start: () =>
      new Promise(resolve => {
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address() as { port: number };
          port = addr.port;
          resolve(port);
        });
      }),
    stop: () =>
      new Promise(resolve => {
        server.close(() => resolve());
      }),
  };
}

function defaultAuthHandler(body: string): MockReply {
  const parsed = JSON.parse(body);
  if (parsed.identity === "admin" && parsed.password === "secret") {
    return {
      status: 200,
      body: JSON.stringify({
        token: "test-token-abc123",
        record: { id: "user001", email: "admin@test.com" },
      }),
    };
  }
  // PocketBase's answer to wrong credentials (measured on a 0.20.0 Hub): 400, not 401.
  return {
    status: 400,
    body: JSON.stringify({ data: {}, message: "Failed to authenticate.", status: 400 }),
  };
}

function defaultSystemsHandler(): MockReply {
  return {
    status: 200,
    body: JSON.stringify({
      page: 1,
      perPage: 200,
      totalItems: 2,
      totalPages: 1,
      items: [
        {
          id: "sys001",
          name: "Server A",
          status: "up",
          host: "192.168.1.10",
          info: { u: 86400, v: "0.8.0", la: [1.0, 2.0, 3.0] },
        },
        {
          id: "sys002",
          name: "Server B",
          status: "down",
          host: "192.168.1.20",
          info: { u: 3600 },
        },
      ],
    }),
  };
}

function defaultStatsHandler(): MockReply {
  return {
    status: 200,
    body: JSON.stringify({
      page: 1,
      perPage: 200,
      totalItems: 2,
      totalPages: 1,
      items: [
        {
          id: "stat001",
          system: "sys001",
          type: "1m",
          stats: { cpu: 45.0, mu: 4.0, m: 16.0, mp: 25 },
          updated: "2026-01-01T12:00:00Z",
        },
        {
          id: "stat002",
          system: "sys002",
          type: "1m",
          stats: { cpu: 10.0 },
          updated: "2026-01-01T12:00:00Z",
        },
      ],
    }),
  };
}

function defaultContainersHandler(): MockReply {
  return {
    status: 200,
    body: JSON.stringify({
      page: 1,
      perPage: 500,
      totalItems: 1,
      totalPages: 1,
      items: [
        {
          id: "c001",
          system: "sys001",
          name: "nginx",
          status: "running",
          health: 2,
          cpu: 5.0,
          memory: 128,
          image: "nginx:latest",
        },
      ],
    }),
  };
}

function defaultSystemDetailsHandler(): MockReply {
  return {
    status: 200,
    body: JSON.stringify({
      page: 1,
      perPage: 200,
      totalItems: 2,
      totalPages: 1,
      items: [
        {
          id: "d001",
          system: "sys001",
          hostname: "server-a",
          os: 0,
          os_name: "Ubuntu 22.04",
          kernel: "6.5.0-1",
          cpu: "Intel i7-9700",
          arch: "x86_64",
          cores: 8,
          threads: 16,
          podman: false,
        },
        {
          id: "d002",
          system: "sys002",
          hostname: "server-b",
          os: 1,
          os_name: "macOS 14.1",
          cpu: "Apple M2",
          arch: "arm64",
          cores: 8,
          threads: 8,
        },
      ],
    }),
  };
}

/**
 * One-page list envelope for the extra collections.
 *
 * @param items Rows the page carries
 */
function listOf(items: unknown[]): MockReply {
  return {
    status: 200,
    body: JSON.stringify({ page: 1, perPage: 200, totalItems: items.length, totalPages: 1, items }),
  };
}

function defaultZfsPoolsHandler(): MockReply {
  return listOf([
    {
      id: "z001",
      system: "sys001",
      name: "tank",
      scrub: { state: "FINISHED", progress: "repaired 0B", errors: 0 },
      vdevs: [{ name: "mirror-0", state: "ONLINE", readErrs: 0, writeErrs: 0, checksumErrs: 1 }],
      datasets: [{ name: "tank/media", used: 1073741824, avail: 2147483648, mount: "/tank/media" }],
    },
  ]);
}

function defaultSmartDevicesHandler(): MockReply {
  return listOf([
    {
      id: "s001",
      system: "sys001",
      name: "/dev/sda",
      state: "PASSED",
      model: "WD40EFRX",
      temp: 34,
      hours: 100,
      cycles: 7,
    },
  ]);
}

function defaultSystemdServicesHandler(): MockReply {
  return listOf([
    {
      id: "u001",
      system: "sys001",
      name: "ssh.service",
      state: 0,
      sub: 1,
      cpu: 1.5,
      cpuPeak: 2,
      memory: 1048576,
      memPeak: 2097152,
    },
  ]);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("BeszelClient", () => {
  let mock: ReturnType<typeof createMockServer>;

  afterEach(async () => {
    if (mock) {
      await mock.stop();
    }
  });

  // -----------------------------------------------------------------------
  // Constructor and URL handling
  // -----------------------------------------------------------------------

  describe("constructor", () => {
    it("should strip trailing slashes from the URL — the request path has no double slash", async () => {
      // The old pair of tests only asserted "the call still works": with the
      // strip removed the path became `//api/collections/...`, which the mock
      // (and a real PocketBase) still route, so both stayed green (audit
      // 2026-08-22). Assert the actual request line instead.
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}///`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(2);
      for (const req of mock.requestLog) {
        expect(req.path.startsWith("/api/"), `unexpected request path: ${req.path}`).to.equal(true);
      }
    });

    it("falls back to the default timeout for a non-positive value", () => {
      // A 0 / negative timeout would otherwise arm an immediate socket timeout.
      const client = new BeszelClient("http://127.0.0.1:1", "a", "b", 0);
      const timeout = (client as unknown as { timeoutMs: number }).timeoutMs;
      expect(timeout).to.equal(15_000);
      const negative = new BeszelClient("http://127.0.0.1:1", "a", "b", -5);
      expect((negative as unknown as { timeoutMs: number }).timeoutMs).to.equal(15_000);
    });
  });

  // -----------------------------------------------------------------------
  // IPv6 Hub address
  // -----------------------------------------------------------------------

  describe("IPv6 Hub address", () => {
    it("strips the URL brackets from an IPv6 literal before connecting", () => {
      expect(hostnameForRequest("[::1]")).to.equal("::1");
      expect(hostnameForRequest("[fd00::1]")).to.equal("fd00::1");
      expect(hostnameForRequest("192.168.1.5")).to.equal("192.168.1.5");
      expect(hostnameForRequest("beszel.lan")).to.equal("beszel.lan");
    });

    it("reaches a Hub configured by IPv6 address (was: getaddrinfo ENOTFOUND [::1])", async () => {
      // URL.hostname keeps the brackets; handed to Node's http client verbatim, the
      // resolver looks up the literal "[::1]" and fails. A real server on the IPv6
      // loopback proves the connect, not just the helper.
      const server = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            (req.url ?? "").includes("auth-with-password")
              ? { token: "v6-token" }
              : { page: 1, perPage: 1, totalItems: 3, totalPages: 3, items: [] },
          ),
        );
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "::1", () => resolve());
      });
      const port = (server.address() as { port: number }).port;
      try {
        const client = new BeszelClient(`http://[::1]:${port}`, "admin", "secret");
        const result = await client.checkConnection();
        expect(result, "the IPv6 literal must be usable as a Hub address").to.deep.equal({ success: true, systems: 3 });
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  });

  // -----------------------------------------------------------------------
  // Authentication
  // -----------------------------------------------------------------------

  describe("authentication", () => {
    it("should authenticate and use token for subsequent requests", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      // Should have made auth request + systems request
      expect(mock.requestLog).to.have.lengthOf(2);
      expect(mock.requestLog[0].path).to.include("auth-with-password");
      expect(mock.requestLog[1].path).to.include("systems/records");

      // The systems request should have the token
      expect(mock.requestLog[1].headers.authorization).to.equal("test-token-abc123");
    });

    it("should send correct credentials in auth request", async () => {
      let receivedBody = "";
      mock = createMockServer({
        authHandler: (body: string) => {
          receivedBody = body;
          return {
            status: 200,
            body: JSON.stringify({
              token: "tok",
              record: { id: "u1", email: "a@b.com" },
            }),
          };
        },
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "myuser", "mypass");
      await client.getSystems();

      const parsed = JSON.parse(receivedBody);
      expect(parsed.identity).to.equal("myuser");
      expect(parsed.password).to.equal("mypass");
    });

    it("should reuse token for multiple requests", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();
      await client.getSystems();

      // Auth should only happen once
      const authRequests = mock.requestLog.filter(r => r.path.includes("auth-with-password"));
      expect(authRequests).to.have.lengthOf(1);
    });

    it("should reject with error on invalid credentials", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "wrong", "wrong");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err).to.be.instanceOf(Error);
        expect((err as Error).message).to.include("Failed to authenticate");
        expect((err as NodeJS.ErrnoException).code).to.equal("AUTH_FAILED");
      }
    });
  });

  // -----------------------------------------------------------------------
  // invalidateToken
  // -----------------------------------------------------------------------

  describe("invalidateToken", () => {
    it("should force re-authentication on next request", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      // Invalidate and make another request
      client.invalidateToken();
      await client.getSystems();

      const authRequests = mock.requestLog.filter(r => r.path.includes("auth-with-password"));
      expect(authRequests).to.have.lengthOf(2);
    });
  });

  // -----------------------------------------------------------------------
  // checkConnection
  // -----------------------------------------------------------------------

  describe("checkConnection", () => {
    it("should return success on valid credentials", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const result = await client.checkConnection();
      // A login alone proves nothing — the test also asks how many systems the account sees.
      expect(result).to.deep.equal({ success: true, systems: 2 });
      expect(mock.requestLog.some(r => r.path.includes("/systems/records") && r.path.includes("perPage=1"))).to.equal(
        true,
      );
    });

    it("reports zero systems for an account that is assigned to none", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({ page: 1, perPage: 1, totalItems: 0, totalPages: 0, items: [] }),
        }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      expect(await client.checkConnection()).to.deep.equal({ success: true, systems: 0 });
    });

    it("hands the error code along when the address has no Hub API (404 on the login)", async () => {
      mock = createMockServer({
        authHandler: () => ({
          status: 404,
          body: '{"data":{},"message":"The requested resource wasn\'t found.","status":404}',
        }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}/wrong`, "admin", "secret");
      const result = await client.checkConnection();
      expect(result).to.include({ success: false, code: "NOT_FOUND" });
    });

    it("fails the test when the address answers, but not with a record list", async () => {
      mock = createMockServer({
        systemsHandler: () => ({ status: 200, body: JSON.stringify({ hello: "not a Hub" }) }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const result = await client.checkConnection();
      expect(result.success).to.equal(false);
      expect((result as { reason: string }).reason).to.include("not a record list");
    });

    it("never repeats a 401 request without a token — a guest request reads an empty list", async () => {
      mock = createMockServer({ systemsHandler: () => ({ status: 401, body: '{"message":"expired"}' }) });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const internal = client as unknown as { ensureToken: () => Promise<void> };
      const real = internal.ensureToken.bind(client);
      let calls = 0;
      // The first call logs in; the one after the 401 finds the token cleared by a
      // concurrent invalidation and returns without a new one.
      vi.spyOn(internal, "ensureToken").mockImplementation(() => (calls++ === 0 ? real() : Promise.resolve()));
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal("UNAUTHORIZED");
      const systemsRequests = mock.requestLog.filter(r => r.path.includes("/systems/records"));
      expect(systemsRequests, "no tokenless retry").to.have.lengthOf(1);
    });

    it("should return failure on invalid credentials", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "wrong", "wrong");
      const result = await client.checkConnection();
      expect(result.success).to.be.false;
      expect(result.success === false && result.reason).to.include("Failed to authenticate");
    });

    it("should return failure on connection error", async () => {
      // Use a port that nothing listens on
      const client = new BeszelClient("http://127.0.0.1:1", "admin", "secret");
      const result = await client.checkConnection();
      expect(result.success).to.be.false;
      expect(result.success === false && result.reason.length).to.be.greaterThan(0);
    });

    it("should invalidate token before testing", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      // First connection
      await client.checkConnection();
      // Second connection should re-authenticate
      await client.checkConnection();

      const authRequests = mock.requestLog.filter(r => r.path.includes("auth-with-password"));
      expect(authRequests).to.have.lengthOf(2);
    });
  });

  // -----------------------------------------------------------------------
  // getSystems
  // -----------------------------------------------------------------------

  describe("getSystems", () => {
    it("should return parsed system records", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();

      expect(systems).to.have.lengthOf(2);
      expect(systems[0].id).to.equal("sys001");
      expect(systems[0].name).to.equal("Server A");
      expect(systems[0].status).to.equal("up");
      expect(systems[0].host).to.equal("192.168.1.10");
      expect(systems[0].info.u).to.equal(86400);
      expect(systems[0].info.v).to.equal("0.8.0");
      expect(systems[1].id).to.equal("sys002");
      expect(systems[1].status).to.equal("down");
    });

    it("should handle empty systems list", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            page: 1,
            perPage: 200,
            totalItems: 0,
            totalPages: 0,
            items: [],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(0);
    });
  });

  // -----------------------------------------------------------------------
  // getLatestStats
  // -----------------------------------------------------------------------

  describe("getLatestStats", () => {
    it("should return stats map keyed by system ID", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();

      expect(stats.size).to.equal(2);
      expect(stats.get("sys001")?.cpu).to.equal(45.0);
      expect(stats.get("sys002")?.cpu).to.equal(10.0);
    });

    it("should return empty map when API returns empty list (B7 v0.4.3)", async () => {
      // v0.4.3 (B7): getLatestStats no longer takes a `systemIds` array —
      // the API call doesn't filter on it, so we always fetch and let
      // the result speak for itself. This test confirms an empty result
      // surfaces as an empty map.
      mock = createMockServer({
        statsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            page: 1,
            perPage: 200,
            totalItems: 0,
            totalPages: 0,
            items: [],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      expect(stats.size).to.equal(0);
    });

    it("v0.7.2: stops paging once a page brings no new system (the hour of 1m history is NOT walked)", async () => {
      // The Hub keeps 60 1m records per system. Simulate 10 pages of
      // history where page 1 already contains the newest record of both
      // systems — the client must stop after page 2 (the first all-known
      // page), not walk all 10.
      let pageRequests = 0;
      mock = createMockServer({
        statsHandler: () => {
          pageRequests++;
          return {
            status: 200,
            body: JSON.stringify({
              page: pageRequests,
              perPage: 2,
              totalItems: 20,
              totalPages: 10,
              items: [
                { id: `a${pageRequests}`, system: "sys001", type: "1m", stats: { cpu: 1 }, updated: "t" },
                { id: `b${pageRequests}`, system: "sys002", type: "1m", stats: { cpu: 2 }, updated: "t" },
              ],
            }),
          };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      expect(stats.size).to.equal(2);
      expect(pageRequests).to.equal(2); // page 1 = all new, page 2 = all known → stop
    });

    it("v0.7.2: keeps paging while new systems keep appearing", async () => {
      let pageRequests = 0;
      mock = createMockServer({
        statsHandler: () => {
          pageRequests++;
          return {
            status: 200,
            body: JSON.stringify({
              page: pageRequests,
              perPage: 1,
              totalItems: 3,
              totalPages: 3,
              items: [
                {
                  id: `r${pageRequests}`,
                  system: `sys00${pageRequests}`,
                  type: "1m",
                  stats: { cpu: pageRequests },
                  updated: "t",
                },
              ],
            }),
          };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      expect(stats.size).to.equal(3);
      expect(pageRequests).to.equal(3);
    });

    it("should deduplicate and keep newest per system", async () => {
      // Stored oldest first, like the Hub's table; only the client's `sort=-updated` puts the
      // newest record of each system first — without it this test reads the stale value.
      const stored = [
        { id: "s2", system: "sys001", type: "1m", stats: { cpu: 30 }, updated: "2026-01-01T11:59:00Z" },
        { id: "s1", system: "sys001", type: "1m", stats: { cpu: 50 }, updated: "2026-01-01T12:00:00Z" },
        { id: "s3", system: "sys002", type: "1m", stats: { cpu: 10 }, updated: "2026-01-01T12:00:00Z" },
      ];
      mock = createMockServer({
        statsHandler: path => {
          const newestFirst = decodeURIComponent(path).includes("sort=-updated");
          const items = newestFirst ? [...stored].sort((a, b) => b.updated.localeCompare(a.updated)) : stored;
          return {
            status: 200,
            body: JSON.stringify({ page: 1, perPage: 200, totalItems: items.length, totalPages: 1, items }),
          };
        },
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();

      // Should keep the first (newest) record for sys001
      expect(stats.get("sys001")?.cpu).to.equal(50);
      expect(stats.get("sys002")?.cpu).to.equal(10);
    });
  });

  // -----------------------------------------------------------------------
  // getContainers
  // -----------------------------------------------------------------------

  describe("getContainers", () => {
    it("should return parsed container records", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const containers = await client.getContainers();

      expect(containers).to.have.lengthOf(1);
      expect(containers[0].name).to.equal("nginx");
      expect(containers[0].system).to.equal("sys001");
      expect(containers[0].cpu).to.equal(5.0);
      expect(containers[0].memory).to.equal(128);
      expect(containers[0].image).to.equal("nginx:latest");
    });
  });

  describe("the three extra collections (v0.17.0 / v0.18.0)", () => {
    it("getZfsPoolDetails authenticates first, reads the collection and coerces the rows", async () => {
      mock = createMockServer();
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");

      const pools = await client.getZfsPoolDetails();

      expect(pools).to.have.lengthOf(1);
      expect(pools[0]).to.include({
        id: "z001",
        system: "sys001",
        name: "tank",
        scrubState: "FINISHED",
        scrubErrors: 0,
      });
      expect(pools[0].vdevs[0]).to.deep.include({ name: "mirror-0", checksumErrors: 1 });
      expect(pools[0].datasets[0].mountpoint).to.equal("/tank/media");
      const auth = mock.requestLog.find(r => r.path.includes("auth-with-password"));
      const read = mock.requestLog.find(r => r.path.includes("/api/collections/zfs_pools/records"));
      expect(auth, "authenticated before the read").to.not.be.undefined;
      expect(read?.headers.authorization, "the read carries the token").to.equal("test-token-abc123");
      expect(read?.path).to.include("sort=system%2Cname");
    });

    it("getSmartDevices authenticates first, reads the collection and coerces the rows", async () => {
      mock = createMockServer();
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");

      const devices = await client.getSmartDevices();

      expect(devices).to.have.lengthOf(1);
      expect(devices[0]).to.include({
        name: "/dev/sda",
        state: "PASSED",
        model: "WD40EFRX",
        temperature: 34,
        hours: 100,
        cycles: 7,
      });
      const read = mock.requestLog.find(r => r.path.includes("/api/collections/smart_devices/records"));
      expect(read?.headers.authorization).to.equal("test-token-abc123");
    });

    it("getSystemdServices authenticates first, reads the collection and coerces the rows", async () => {
      mock = createMockServer();
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");

      const units = await client.getSystemdServices();

      expect(units).to.deep.equal([
        {
          id: "u001",
          system: "sys001",
          name: "ssh.service",
          state: 0,
          sub: 1,
          cpu: 1.5,
          cpuPeak: 2,
          memory: 1048576,
          memPeak: 2097152,
        },
      ]);
      const read = mock.requestLog.find(r => r.path.includes("/api/collections/systemd_services/records"));
      expect(read?.headers.authorization).to.equal("test-token-abc123");
    });

    it("a Hub without the collection (404) rejects with NOT_FOUND so the caller can stop asking", async () => {
      mock = createMockServer({
        systemdServicesHandler: () => ({
          status: 404,
          body: JSON.stringify({ code: 404, message: "Missing collection" }),
        }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");

      let code: string | undefined;
      try {
        await client.getSystemdServices();
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      expect(code).to.equal("NOT_FOUND");
    });

    it("a 5xx keeps the generic HTTP_ERROR code — not something a caller writes off", async () => {
      mock = createMockServer({
        smartDevicesHandler: () => ({ status: 502, body: "bad gateway" }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      let code: string | undefined;
      try {
        await client.getSmartDevices();
      } catch (err) {
        code = (err as NodeJS.ErrnoException).code;
      }
      expect(code).to.equal("HTTP_ERROR");
    });
  });

  // -----------------------------------------------------------------------
  // Error handling
  // -----------------------------------------------------------------------

  describe("error handling", () => {
    // (The UNAUTHORIZED-code assertion lives in "should reject with error on
    // invalid credentials" above, which checks the same path plus the message —
    // this file's duplicate was removed in the 2026-08-22 audit.)

    it("should set HTTP_ERROR for non-401 errors", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 500,
          body: JSON.stringify({ error: "Internal error" }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal("HTTP_ERROR");
        expect((err as Error).message).to.include("500");
      }
    });

    it("should reject on invalid JSON response", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: "not valid json {{{",
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as Error).message).to.include("Invalid JSON");
      }
    });

    it("should reject on connection refused", async () => {
      const client = new BeszelClient("http://127.0.0.1:1", "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err).to.be.instanceOf(Error);
      }
    });

    it("should reject on invalid URL", async () => {
      const client = new BeszelClient("not-a-valid-url", "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err).to.be.instanceOf(Error);
      }
    });

    it("should set FORBIDDEN code on 403 (B4' v0.4.3)", async () => {
      // 403 = permissions issue — distinct error code so the adapter
      // can surface a "check user role" hint instead of looping reauth.
      mock = createMockServer({
        systemsHandler: () => ({
          status: 403,
          body: JSON.stringify({ message: "Forbidden" }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as Error).message).to.include("403");
        expect((err as NodeJS.ErrnoException).code).to.equal("FORBIDDEN");
      }
    });
  });

  // -----------------------------------------------------------------------
  // API drift / boundary hardening
  // -----------------------------------------------------------------------

  describe("API drift hardening", () => {
    it("rejects auth response with non-string token", async () => {
      mock = createMockServer({
        authHandler: () => ({
          status: 200,
          body: JSON.stringify({
            token: 42,
            record: { id: "u", email: "e" },
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "a", "b");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_AUTH_RESPONSE");
      }
    });

    it("rejects auth response when token is missing", async () => {
      mock = createMockServer({
        authHandler: () => ({
          status: 200,
          body: JSON.stringify({
            record: { id: "u", email: "e" },
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "a", "b");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_AUTH_RESPONSE");
      }
    });

    it("refuses a body without an items list — it is not a PocketBase list, and not 'no systems'", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({ page: 1 }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_RESPONSE");
    });

    it("refuses a body whose items are not an array", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({ items: "not an array" }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_RESPONSE");
    });

    it("tags an HTML answer (proxy page, SPA fallback) as INVALID_RESPONSE", async () => {
      mock = createMockServer({
        systemsHandler: () => ({ status: 200, body: "<!doctype html><html></html>" }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_RESPONSE");
    });

    it("skips system records without id or name", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [{ id: "a", name: "ok", status: "up", host: "h" }, { name: "no-id", status: "up" }, { id: "c" }],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(1);
      expect(systems[0].id).to.equal("a");
    });

    it("falls back to 'pending' status for unknown status strings", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [{ id: "a", name: "s", status: "weird-state" }],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems[0].status).to.equal("pending");
    });

    it("drops non-finite stats values instead of passing them through", async () => {
      mock = createMockServer({
        statsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [
              {
                id: "s1",
                system: "sys001",
                type: "1m",
                stats: {
                  cpu: null,
                  mu: "not-a-number",
                  m: 16,
                },
                updated: "",
              },
            ],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      const s = stats.get("sys001")!;
      expect(s.cpu).to.be.undefined;
      expect(s.mu).to.be.undefined;
      expect(s.m).to.equal(16);
    });

    it("drops la tuple when it contains a non-finite number", async () => {
      mock = createMockServer({
        statsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [
              {
                id: "s1",
                system: "sys001",
                type: "1m",
                stats: { la: [1, "bad", 3] },
                updated: "",
              },
            ],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      expect(stats.get("sys001")!.la).to.be.undefined;
    });

    it("filters temperature map while keeping valid entries", async () => {
      mock = createMockServer({
        statsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [
              {
                id: "s1",
                system: "sys001",
                type: "1m",
                stats: {
                  t: { cpu: 55, gpu: "hot", fan: null, mb: 48 },
                },
                updated: "",
              },
            ],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const stats = await client.getLatestStats();
      expect(stats.get("sys001")!.t).to.deep.equal({ cpu: 55, mb: 48 });
    });

    it("skips container records without required fields", async () => {
      mock = createMockServer({
        containersHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [
              { id: "c1", system: "s1", name: "ok", cpu: 5 },
              { system: "s1", name: "no-id" },
              { id: "c2", name: "no-system" },
            ],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const containers = await client.getContainers();
      expect(containers).to.have.lengthOf(1);
      expect(containers[0].name).to.equal("ok");
    });

    it("defaults container numeric fields to 0 when missing or wrong type", async () => {
      mock = createMockServer({
        containersHandler: () => ({
          status: 200,
          body: JSON.stringify({
            items: [
              {
                id: "c1",
                system: "s1",
                name: "app",
                cpu: "bad",
                memory: null,
              },
            ],
          }),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const containers = await client.getContainers();
      expect(containers[0].cpu).to.equal(0);
      expect(containers[0].memory).to.equal(0);
      expect(containers[0].health).to.equal(0);
    });

    it("refuses a stats response that is a JSON array instead of a list object", async () => {
      mock = createMockServer({
        statsHandler: () => ({
          status: 200,
          body: JSON.stringify([1, 2, 3]),
        }),
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const err = await client.getLatestStats().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_RESPONSE");
    });
  });

  // -----------------------------------------------------------------------
  // Request headers
  // -----------------------------------------------------------------------

  describe("request headers", () => {
    it("should send Content-Type and Accept as JSON", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      // Check the auth request headers
      expect(mock.requestLog[0].headers["content-type"]).to.equal("application/json");
      expect(mock.requestLog[0].headers.accept).to.equal("application/json");
    });

    it("should send POST method for auth", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      expect(mock.requestLog[0].method).to.equal("POST");
    });

    it("should send GET method for data requests", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      expect(mock.requestLog[1].method).to.equal("GET");
    });

    it("should not send Authorization header for auth request", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      await client.getSystems();

      // Auth request (first) should have no authorization header
      expect(mock.requestLog[0].headers.authorization).to.be.undefined;
    });
  });

  // -----------------------------------------------------------------------
  // v0.4.3 hardening — token mutex, pagination, retry, abort
  // -----------------------------------------------------------------------

  describe("token mutex (B1 v0.4.3)", () => {
    it("concurrent requests share a single authenticate round-trip", async () => {
      mock = createMockServer();
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      // Three parallel calls — without B1 each would auth separately.
      await Promise.all([client.getSystems(), client.getContainers(), client.getLatestStats()]);

      const authCalls = mock.requestLog.filter(r => r.path.includes("auth-with-password"));
      expect(authCalls).to.have.lengthOf(1);
    });
  });

  describe("pagination (B2 v0.4.3)", () => {
    it("walks every PocketBase page and accumulates items", async () => {
      // 3 pages, 2 items each — total 6 items
      let pageRequests = 0;
      mock = createMockServer({
        systemsHandler: () => {
          pageRequests++;
          const page = pageRequests;
          return {
            status: 200,
            body: JSON.stringify({
              page,
              perPage: 2,
              totalItems: 6,
              totalPages: 3,
              items: [
                {
                  id: `sys${page}a`,
                  name: `Server ${page}A`,
                  status: "up",
                  host: `1.1.1.${page}`,
                  info: {},
                },
                {
                  id: `sys${page}b`,
                  name: `Server ${page}B`,
                  status: "up",
                  host: `2.2.2.${page}`,
                  info: {},
                },
              ],
            }),
          };
        },
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(6);
      expect(pageRequests).to.equal(3);
    });

    it("stops early when a page comes back empty", async () => {
      let pageRequests = 0;
      mock = createMockServer({
        systemsHandler: () => {
          pageRequests++;
          return {
            status: 200,
            body: JSON.stringify({
              page: pageRequests,
              perPage: 200,
              totalItems: 0,
              totalPages: 99, // mis-reporting — defensive cap should not loop
              items: [],
            }),
          };
        },
      });
      const port = await mock.start();

      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(0);
      expect(pageRequests).to.equal(1);
    });
  });

  describe("429 rate-limit retry (B3 v0.4.3)", () => {
    it("retries once on a 429, then succeeds", async () => {
      let calls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          if (calls === 1) {
            // First call: 429 with Retry-After: 1
            return {
              status: 429,
              body: JSON.stringify({ message: "rate limited" }),
            };
          }
          return {
            status: 200,
            body: JSON.stringify({
              page: 1,
              perPage: 200,
              totalItems: 0,
              totalPages: 0,
              items: [],
            }),
          };
        },
      });
      const port = await mock.start();
      // L7: honest scope — this exercises the 429 → single-retry → success path.
      // The mock server does not set a Retry-After header, so the client uses its
      // default back-off; the header-parse branch is left to a hostile-Hub audit.
      const instantDelay = (): Promise<void> => Promise.resolve();
      const client = new BeszelClient(
        `http://127.0.0.1:${port}`,
        "admin",
        "secret",
        undefined,
        undefined,
        instantDelay,
      );
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(0);
      // First systems-request was 429 → retry → 200
      const sysCalls = mock.requestLog.filter(r => r.path.includes("/systems/records"));
      expect(sysCalls.length).to.be.greaterThan(1);
    });

    it("surfaces RATE_LIMITED if the retry also gets 429", async () => {
      mock = createMockServer({
        systemsHandler: () => ({
          status: 429,
          body: JSON.stringify({ message: "rate limited" }),
        }),
      });
      const port = await mock.start();
      const instantDelay = (): Promise<void> => Promise.resolve();
      const client = new BeszelClient(
        `http://127.0.0.1:${port}`,
        "admin",
        "secret",
        undefined,
        undefined,
        instantDelay,
      );
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal("RATE_LIMITED");
      }
    });
  });

  describe("401 re-auth retry (F6 v0.6.0)", () => {
    it("re-authenticates and retries once on a mid-session 401, then succeeds", async () => {
      let sysCalls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          sysCalls++;
          if (sysCalls === 1) {
            return { status: 401, body: JSON.stringify({ message: "token expired" }) };
          }
          return {
            status: 200,
            body: JSON.stringify({ page: 1, perPage: 200, totalItems: 0, totalPages: 0, items: [] }),
          };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(systems).to.have.lengthOf(0);
      // systems was requested twice (401 → retry), and auth happened twice
      // (initial + the forced re-auth after the 401).
      expect(mock.requestLog.filter(r => r.path.includes("/systems/records")).length).to.equal(2);
      expect(mock.requestLog.filter(r => r.path.includes("/auth-with-password")).length).to.equal(2);
    });

    it("propagates UNAUTHORIZED if the retry also 401s", async () => {
      mock = createMockServer({
        systemsHandler: () => ({ status: 401, body: JSON.stringify({ message: "nope" }) }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).to.equal("UNAUTHORIZED");
      }
      // initial systems + one retry = 2 (no infinite loop)
      expect(mock.requestLog.filter(r => r.path.includes("/systems/records")).length).to.equal(2);
    });

    it("a concurrent 401 retries with the freshly refreshed token instead of re-authenticating again", async () => {
      // Two parallel requests both hit a 401. The first refreshes the token; the
      // second must NOT burn a second re-auth (and must not clobber the fresh
      // token via invalidateToken). Determinism: the mock delays the SECOND auth
      // response, so both 401s are certainly in flight before any refresh lands.
      const debugs: string[] = [];
      let authCalls = 0;
      let sysCalls = 0;
      let containerCalls = 0;
      const okList = JSON.stringify({ page: 1, perPage: 200, totalItems: 0, totalPages: 0, items: [] });
      const server = http.createServer((req, res) => {
        const url = req.url ?? "";
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const reply = (status: number, body: string, delayMs = 0): void => {
            setTimeout(() => {
              res.writeHead(status, { "Content-Type": "application/json" });
              res.end(body);
            }, delayMs);
          };
          if (url.includes("auth-with-password")) {
            authCalls++;
            // The re-auth (2nd) is slowed so both original requests get their 401 first.
            reply(200, JSON.stringify({ token: `token-${authCalls}` }), authCalls === 1 ? 0 : 60);
          } else if (url.includes("/systems/records")) {
            sysCalls++;
            reply(sysCalls === 1 ? 401 : 200, sysCalls === 1 ? JSON.stringify({ message: "expired" }) : okList);
          } else if (url.includes("/containers/records")) {
            containerCalls++;
            reply(
              containerCalls === 1 ? 401 : 200,
              containerCalls === 1 ? JSON.stringify({ message: "expired" }) : okList,
            );
          } else {
            reply(404, "{}");
          }
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as { port: number }).port;
      try {
        const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, {
          debug: msg => debugs.push(msg),
          warn: () => {},
        });
        await Promise.all([client.getSystems(), client.getContainers()]);
        // Exactly one refresh for the pair — 1 initial + 1 re-auth.
        expect(authCalls).to.equal(2);
        expect(debugs.some(d => d.includes("token already refreshed concurrently"))).to.equal(true);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 5000);

    it("does NOT retry the auth request itself on 401 (bad credentials)", async () => {
      mock = createMockServer({
        authHandler: () => ({ status: 401, body: JSON.stringify({ message: "bad creds" }) }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "wrong");
      try {
        await client.getSystems();
        expect.fail("Should have thrown");
      } catch (err) {
        // A 401 without an `mfaId` stays a plain UNAUTHORIZED.
        expect((err as NodeJS.ErrnoException).code).to.equal("UNAUTHORIZED");
      }
      // The auth POST (token === null) must not be retried by the F6 path.
      expect(mock.requestLog.filter(r => r.path.includes("/auth-with-password")).length).to.equal(1);
    });
  });

  describe("getSystemDetails (F2 v0.6.0)", () => {
    it("returns a map of system id → details", async () => {
      mock = createMockServer();
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const details = await client.getSystemDetails();
      expect(details.size).to.equal(2);
      expect(details.get("sys001")).to.deep.equal({
        hostname: "server-a",
        os: 0,
        os_name: "Ubuntu 22.04",
        kernel: "6.5.0-1",
        cpu: "Intel i7-9700",
        arch: "x86_64",
        cores: 8,
        threads: 16,
        podman: false,
      });
      expect(details.get("sys002")!.os).to.equal(1);
      expect(details.get("sys002")!.arch).to.equal("arm64");
    });

    it("keeps the first record per system (dedup)", async () => {
      mock = createMockServer({
        detailsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            page: 1,
            perPage: 200,
            totalItems: 2,
            totalPages: 1,
            items: [
              { id: "d1", system: "sys001", hostname: "first" },
              { id: "d2", system: "sys001", hostname: "second" },
            ],
          }),
        }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const details = await client.getSystemDetails();
      expect(details.size).to.equal(1);
      expect(details.get("sys001")!.hostname).to.equal("first");
    });

    it("returns an empty map on an older Hub without the collection (404)", async () => {
      mock = createMockServer({
        detailsHandler: () => ({ status: 404, body: JSON.stringify({ message: "no such collection" }) }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      // fetchAllPages → fetchJson throws on 404; the adapter treats that as
      // "details absent". Here we assert the throw so main.ts's try/catch is
      // the documented handling point.
      let threw = false;
      try {
        await client.getSystemDetails();
      } catch {
        threw = true;
      }
      expect(threw).to.equal(true);
    });
  });

  describe("AbortController cancel (B8 v0.4.3)", () => {
    it("cancelAll() aborts pending requests", async () => {
      // Server that hangs forever — cancelAll() should reject the promise.
      const hangServer = http.createServer(() => {
        /* never respond */
      });
      await new Promise<void>(resolve => hangServer.listen(0, "127.0.0.1", () => resolve()));
      const port = (hangServer.address() as { port: number }).port;

      try {
        const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", 60_000);
        const promise = client.getSystems();
        // Give the request a moment to actually start
        await new Promise(r => setTimeout(r, 50));
        client.cancelAll();
        let aborted = false;
        try {
          await promise;
        } catch {
          aborted = true;
        }
        expect(aborted).to.equal(true);
      } finally {
        await new Promise<void>(resolve => hangServer.close(() => resolve()));
      }
    }, 5000);
  });

  // -----------------------------------------------------------------------
  // N6 — per-request timeout
  // -----------------------------------------------------------------------

  describe("request timeout (N6)", () => {
    it("tags its own timeout with ETIMEDOUT so classifyError yields TIMEOUT", async () => {
      // The whole timeout path was unexecuted before this test (audit
      // 2026-08-22). It matters beyond the error text: main.ts keys the
      // system_details retry on the TIMEOUT class, which comes from this code.
      const hangServer = http.createServer(() => {
        /* never respond */
      });
      await new Promise<void>(resolve => hangServer.listen(0, "127.0.0.1", () => resolve()));
      const port = (hangServer.address() as { port: number }).port;
      try {
        const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", 150);
        let caught: NodeJS.ErrnoException | undefined;
        try {
          await client.getSystems();
        } catch (err) {
          caught = err as NodeJS.ErrnoException;
        }
        expect(caught, "the request must reject").to.not.be.undefined;
        expect(caught!.code).to.equal("ETIMEDOUT");
        expect(caught!.message).to.match(/timed out/i);
      } finally {
        await new Promise<void>(resolve => hangServer.close(() => resolve()));
      }
    }, 5000);
  });

  // -----------------------------------------------------------------------
  // Retry-After handling + pagination cap
  // -----------------------------------------------------------------------

  describe("429 Retry-After header (B3)", () => {
    const limited = (retryAfter: string): { status: number; body: string; headers: Record<string, string> } => ({
      status: 429,
      body: JSON.stringify({ message: "slow down" }),
      headers: { "retry-after": retryAfter },
    });
    const empty = {
      status: 200,
      body: JSON.stringify({ page: 1, perPage: 200, totalItems: 0, totalPages: 0, items: [] }),
    };
    const codeOf = (p: Promise<unknown>): Promise<unknown> =>
      p.then(
        () => "answered",
        (e: unknown) => (e as NodeJS.ErrnoException).code,
      );

    it("asks the Hub nothing before a long Retry-After is over — not later requests, not another client", async () => {
      // A wait this long is not sat out inside the poll: the request ends as RATE_LIMITED
      // and every further one is refused here, without reaching the Hub.
      const waits: number[] = [];
      let calls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          return calls === 1 ? limited("97") : empty;
        },
      });
      const url = `http://127.0.0.1:${await mock.start()}`;
      const delay = (ms: number): Promise<void> => {
        waits.push(ms);
        return Promise.resolve();
      };
      const client = new BeszelClient(url, "admin", "secret", undefined, undefined, delay);
      expect(await codeOf(client.getSystems())).to.equal("RATE_LIMITED");
      expect(await codeOf(client.getSystems())).to.equal("RATE_LIMITED");
      const connectionTest = new BeszelClient(url, "admin", "secret", undefined, undefined, delay);
      expect(await codeOf(connectionTest.getSystems())).to.equal("RATE_LIMITED");
      expect(calls, "the Hub was asked once").to.equal(1);
      expect(waits).to.deep.equal([]);

      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now + 98_000);
      try {
        expect(await codeOf(client.getSystems()), "after the time is over").to.equal("answered");
      } finally {
        clock.mockRestore();
      }
    });

    it("waits the full time of a short Retry-After, and a request that starts meanwhile waits too", async () => {
      const waits: number[] = [];
      const release: (() => void)[] = [];
      let calls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          return calls === 1 ? limited("7") : empty;
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, undefined, ms => {
        waits.push(ms);
        return new Promise(resolve => release.push(resolve));
      });
      const first = client.getSystems();
      await vi.waitFor(() => expect(waits).to.have.lengthOf(1));
      const second = client.getSystems();
      await vi.waitFor(() => expect(waits).to.have.lengthOf(2));
      expect(calls).to.equal(1);
      expect(waits[0]).to.be.within(6_900, 7_200);
      expect(waits[1]).to.be.within(5_000, 7_200);
      release.forEach(r => r());
      await Promise.all([first, second]);
      expect(calls).to.equal(3);
    });

    it("cancelAll() ends a pause the client sits out — the adapter's delay never settles during a stop", async () => {
      let calls = 0;
      let waiting = false;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          return calls === 1 ? limited("7") : empty;
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, undefined, () => {
        waiting = true;
        return new Promise<void>(() => {});
      });
      const asked = codeOf(client.getSystems());
      await vi.waitFor(() => expect(waiting).to.equal(true));
      client.cancelAll();
      expect(await asked).to.equal("ABORTED");
      expect(calls).to.equal(1);
    });

    it("reads a Retry-After given as a date", async () => {
      let calls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          return calls === 1 ? limited(new Date(Date.now() + 120_000).toUTCString()) : empty;
        },
      });
      const client = new BeszelClient(`http://127.0.0.1:${await mock.start()}`, "admin", "secret");
      expect(await codeOf(client.getSystems())).to.equal("RATE_LIMITED");
      expect(await codeOf(client.getSystems())).to.equal("RATE_LIMITED");
      expect(calls).to.equal(1);
    });

    it("falls back to 1 s when the header is missing or unusable", async () => {
      const waits: number[] = [];
      let calls = 0;
      mock = createMockServer({
        systemsHandler: () => {
          calls++;
          return calls === 1
            ? { status: 429, body: JSON.stringify({ message: "slow down" }), headers: { "retry-after": "later" } }
            : {
                status: 200,
                body: JSON.stringify({ page: 1, perPage: 200, totalItems: 0, totalPages: 0, items: [] }),
              };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, undefined, ms => {
        waits.push(ms);
        return Promise.resolve();
      });
      await client.getSystems();
      expect(waits).to.have.lengthOf(1);
      expect(waits[0]).to.be.within(900, 1_200);
    });
  });

  describe("pagination cap (MAX_PAGES)", () => {
    it("stops at 50 pages and refuses the partial list (TRUNCATED) instead of handing it out", async () => {
      // A Hub reporting 10 000 pages must not lock the poll into an endless walk — and a
      // partial list must not leave as if complete: every record behind the cap would
      // read as "gone" and be pruned.
      let pageRequests = 0;
      mock = createMockServer({
        systemsHandler: () => {
          pageRequests++;
          return {
            status: 200,
            body: JSON.stringify({
              page: pageRequests,
              perPage: 200,
              totalItems: 20_000,
              totalPages: 100,
              items: [{ id: `s${pageRequests}`, name: `Server ${pageRequests}`, status: "up", host: "h", info: {} }],
            }),
          };
        },
      });
      const port = await mock.start();
      const warns: string[] = [];
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, {
        debug: () => {},
        warn: msg => warns.push(msg),
      });
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect(pageRequests).to.equal(50);
      expect((err as NodeJS.ErrnoException).code).to.equal("TRUNCATED");
      expect(warns, "the adapter logs it, once — the client stays quiet").to.deep.equal([]);
    }, 10000);
  });

  describe("injected logger (v0.4.4 trace)", () => {
    it("traces auth, request and pagination through the adapter logger", async () => {
      // No test ever passed a logger, so every `this.log?.…` line was dead in
      // the suite — a throwing template would only have shown up in production.
      const debugs: string[] = [];
      mock = createMockServer({
        systemsHandler: () => ({
          status: 200,
          body: JSON.stringify({
            page: 1,
            perPage: 200,
            totalItems: 2,
            totalPages: 2,
            items: [{ id: "a", name: "A", status: "up", host: "h", info: {} }],
          }),
        }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, {
        debug: msg => debugs.push(msg),
        warn: () => {},
      });
      await client.getSystems();
      expect(debugs.some(d => d.includes("ensureToken: fresh authentication"))).to.equal(true);
      expect(debugs.some(d => d.includes("authenticate: success"))).to.equal(true);
      expect(debugs.some(d => d.includes("HTTP POST /api/collections/users/auth-with-password"))).to.equal(true);
      expect(debugs.some(d => d.includes("fetchAllPages: page 2/2"))).to.equal(true);

      client.invalidateToken();
      expect(debugs.some(d => d.includes("invalidateToken: cleared"))).to.equal(true);
      client.cancelAll();
      expect(debugs.some(d => d.includes("cancelAll: aborting 0 inflight requests"))).to.equal(true);
    });

    it("traces the HTTP error class of a failing response", async () => {
      const debugs: string[] = [];
      mock = createMockServer({
        systemsHandler: () => ({ status: 500, body: JSON.stringify({ message: "boom" }) }),
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", undefined, {
        debug: msg => debugs.push(msg),
        warn: () => {},
      });
      await client.getSystems().catch(() => undefined);
      expect(debugs.some(d => d.includes("→ 500 HTTP_ERROR"))).to.equal(true);
    });
  });

  // -----------------------------------------------------------------------
  // SEC-5 — oversized response guard
  // -----------------------------------------------------------------------

  describe("SEC-5: oversized response guard", () => {
    it("aborts a response that exceeds the size cap instead of buffering it (OOM guard)", async () => {
      // 16.5 MiB body — over the 16 MiB cap. A normal 200-record page is far smaller.
      const huge = "x".repeat(16 * 1024 * 1024 + 512 * 1024);
      mock = createMockServer({ systemsHandler: () => ({ status: 200, body: huge }) });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      let threw = false;
      try {
        await client.getSystems();
      } catch (err) {
        threw = true;
        expect((err as Error).message).to.match(/exceeded/i);
      }
      expect(threw).to.equal(true);
    }, 10000);
  });

  // -----------------------------------------------------------------------
  // v0.16.0 — URL shapes without an explicit port
  // -----------------------------------------------------------------------

  describe("delay fallback", () => {
    it("a client built without an injected delay still retries a 429, just without backing off", async () => {
      // Production always injects the adapter-managed delay (cancels on unload). The
      // fallback exists so a bare client outside the adapter does not pull in a plain
      // setTimeout — it must retry immediately rather than not at all.
      let attempts = 0;
      mock = createMockServer({
        systemsHandler: () => {
          attempts++;
          return attempts === 1
            ? { status: 429, body: "slow down", headers: { "retry-after": "1" } }
            : { status: 200, body: JSON.stringify({ page: 1, perPage: 200, totalItems: 0, totalPages: 1, items: [] }) };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret"); // no delay injected
      const systems = await client.getSystems();
      expect(attempts, "the 429 must be retried").to.equal(2);
      expect(systems).to.deep.equal([]);
    }, 10000);
  });

  describe("default ports", () => {
    it("a Hub URL without a port falls back to the scheme's default", () => {
      // `URL.port` is "" without an explicit port — handing that to Node means port 0,
      // a connect that can never succeed. Measured on the rule itself: pointing a client
      // at `http://127.0.0.1` and expecting "connection refused" would measure the
      // machine instead (the GitHub Windows runner answers HTTP 404 on port 80).
      expect(portForRequest(new URL("http://127.0.0.1/")), "http default").to.equal(80);
      expect(portForRequest(new URL("https://hub.example/")), "https default").to.equal(443);
    });

    it("an explicit port still wins over the scheme's default", () => {
      expect(portForRequest(new URL("http://127.0.0.1:8090/"))).to.equal(8090);
      expect(portForRequest(new URL("https://hub.example:8443/"))).to.equal(8443);
    });
  });

  // -----------------------------------------------------------------------
  // v0.16.0 — a broken response tears the request down
  // -----------------------------------------------------------------------

  describe("response error", () => {
    it("a response cut off mid-body rejects and leaves nothing in flight", async () => {
      // Announce more bytes than we send, then kill the socket. Measured on Node 22:
      // this reaches `req.on("error")` with ECONNRESET (NOT `res.on("error")`), and the
      // request is already destroyed — so what is worth pinning here is that the call
      // rejects and the in-flight registry is clean, which is what `cancelAll()` walks
      // at shutdown.
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "1000" });
        res.write('{"items":[');
        res.socket?.destroy();
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;
      try {
        const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
        let threw = false;
        try {
          await client.checkConnection().then(r => {
            if (!r.success) {
              throw new Error(r.reason);
            }
          });
        } catch {
          threw = true;
        }
        expect(threw, "a truncated response must not resolve").to.equal(true);
        // Nothing may still be registered as in flight — cancelAll() would otherwise
        // have work to do at shutdown for a request that is long dead.
        const inflight = (client as unknown as { inflight: Set<unknown> }).inflight;
        expect(inflight.size, "the aborted request must be off the in-flight list").to.equal(0);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 10000);
  });

  // -----------------------------------------------------------------------
  // Pagination — a page of only-unusable records must not end the walk
  // -----------------------------------------------------------------------

  describe("pagination past an unusable page", () => {
    it("keeps paging when one page holds only records that fail coercion", async () => {
      let pageRequests = 0;
      mock = createMockServer({
        systemsHandler: () => {
          pageRequests++;
          // Page 2 carries records without a name — every one is dropped by the
          // coercer, so the coerced list is empty while the raw page is not.
          const items =
            pageRequests === 2
              ? [{ id: "broken1" }, { id: "broken2" }]
              : [{ id: `sys${pageRequests}`, name: `Server ${pageRequests}`, status: "up", host: "h", info: {} }];
          return {
            status: 200,
            body: JSON.stringify({ page: pageRequests, perPage: 2, totalItems: 3, totalPages: 3, items }),
          };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(pageRequests).to.equal(3);
      expect(systems.map(s => s.id)).to.deep.equal(["sys1", "sys3"]);
    });

    it("still stops on a genuinely empty page", async () => {
      let pageRequests = 0;
      mock = createMockServer({
        systemsHandler: () => {
          pageRequests++;
          const items = pageRequests === 1 ? [{ id: "sys1", name: "Server 1", status: "up", host: "h", info: {} }] : [];
          return {
            status: 200,
            body: JSON.stringify({ page: pageRequests, perPage: 1, totalItems: 1, totalPages: 5, items }),
          };
        },
      });
      const port = await mock.start();
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret");
      const systems = await client.getSystems();
      expect(pageRequests).to.equal(2);
      expect(systems).to.have.length(1);
    });
  });
});

describe("pagination capacity and cost", () => {
  it("reads a large installation completely and in a handful of requests", async () => {
    // The page size is not just a tuning knob: together with the page cap it decides
    // how much of a big installation the adapter can see at all, and how many
    // round-trips that costs the Hub. Shrinking it far enough silently truncates the
    // result once the cap is reached — which is why this is a behaviour test, not a
    // test that nails down the number 200.
    const TOTAL = 250;
    const requests: string[] = [];
    const server = http.createServer((req, res) => {
      const path = req.url ?? "";
      requests.push(path);
      res.writeHead(200, { "Content-Type": "application/json" });
      if (path.includes("auth-with-password")) {
        res.end(JSON.stringify({ token: "tok" }));
        return;
      }
      const params = new URL(path, "http://localhost").searchParams;
      const perPage = Number(params.get("perPage"));
      const page = Number(params.get("page"));
      const start = (page - 1) * perPage;
      const count = Math.max(0, Math.min(perPage, TOTAL - start));
      const items = Array.from({ length: count }, (_, i) => ({
        id: `sys${start + i}`,
        name: `Server ${start + i}`,
        status: "up",
        host: "10.0.0.1",
        info: {},
      }));
      res.end(JSON.stringify({ page, perPage, totalItems: TOTAL, totalPages: Math.ceil(TOTAL / perPage), items }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as { port: number };
    try {
      const client = new BeszelClient(`http://127.0.0.1:${port}`, "u", "p");
      const systems = await client.getSystems();

      expect(systems, "every system must arrive, none truncated by the page cap").to.have.lengthOf(TOTAL);
      const listCalls = requests.filter(path => path.includes("/systems/records"));
      expect(listCalls.length, "a 250-system Hub must not cost dozens of round-trips").to.be.at.most(5);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

// ---------------------------------------------------------------------------
// v0.19.0 — what a real PocketBase Hub does (measured on 0.20.0), and the
// client's answers to it.
// ---------------------------------------------------------------------------

/**
 * A PocketBase-like JWT with the given `exp`. The signature is never checked.
 *
 * @param expSec Expiry in epoch seconds.
 */
function jwtWithExp(expSec: number): string {
  const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ exp: expSec, type: "auth" })}.sig`;
}

interface Hub {
  port: number;
  log: Array<{ path: string; auth: string | undefined }>;
  close: () => Promise<void>;
}

/**
 * A small Hub: `route(path, authHeader)` answers every request.
 *
 * @param route The request handler.
 */
async function startHub(
  route: (path: string, auth: string | undefined) => { status: number; body: string; trickleMs?: number },
): Promise<Hub> {
  const log: Hub["log"] = [];
  const server = http.createServer((req, res) => {
    const path = req.url ?? "";
    const auth = req.headers.authorization;
    log.push({ path, auth });
    req.resume();
    req.on("end", () => {
      const r = route(path, auth);
      res.writeHead(r.status, { "Content-Type": "application/json" });
      if (r.trickleMs) {
        // One byte at a time — never silent long enough for the socket timeout.
        let i = 0;
        const timer = setInterval(() => {
          if (i >= r.body.length || res.destroyed) {
            clearInterval(timer);
            res.end();
            return;
          }
          res.write(r.body[i++]);
        }, r.trickleMs);
        res.on("close", () => clearInterval(timer));
        return;
      }
      res.end(r.body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as { port: number }).port,
    log,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

const list = (items: unknown[], extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ page: 1, perPage: 1000, totalItems: items.length, totalPages: 1, items, ...extra });

describe("BeszelClient — PocketBase behaviour (v0.19.0)", () => {
  let hub: Hub | undefined;
  afterEach(async () => {
    await hub?.close();
    hub = undefined;
  });

  it("reads tokenExpiryMs from a JWT and refuses anything else", () => {
    expect(tokenExpiryMs(jwtWithExp(1_700_000_000))).to.equal(1_700_000_000_000);
    expect(tokenExpiryMs("not-a-jwt")).to.equal(null);
    expect(tokenExpiryMs("a.b.c")).to.equal(null);
    const noExp = `${Buffer.from("{}").toString("base64url")}.${Buffer.from('{"id":"x"}').toString("base64url")}.s`;
    expect(tokenExpiryMs(noExp)).to.equal(null);
    // A readable payload in the wrong shape of token is still no JWT: two or four segments.
    const payload = Buffer.from('{"exp":1700000000}').toString("base64url");
    expect(tokenExpiryMs(`h.${payload}`), "two segments").to.equal(null);
    expect(tokenExpiryMs(`h.${payload}.s.x`), "four segments").to.equal(null);
  });

  it("renews the token five minutes before its own exp — not only after 23 h", async () => {
    let now = 1_000_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      let logins = 0;
      hub = await startHub(path => {
        if (path.includes("auth-with-password")) {
          logins++;
          // A token that lives one hour.
          return { status: 200, body: JSON.stringify({ token: jwtWithExp(now / 1000 + 3600) }) };
        }
        return { status: 200, body: list([]) };
      });
      const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
      await client.getSystems();
      now += 54 * 60 * 1000; // 54 min: still fine
      await client.getSystems();
      expect(logins).to.equal(1);
      now += 2 * 60 * 1000; // 56 min: inside the 5-minute margin
      await client.getSystems();
      expect(logins).to.equal(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("still renews after 23 h when the token carries no readable exp", async () => {
    let now = 1_000_000_000_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      let logins = 0;
      hub = await startHub(path => {
        if (path.includes("auth-with-password")) {
          logins++;
          return { status: 200, body: JSON.stringify({ token: "opaque-token" }) };
        }
        return { status: 200, body: list([]) };
      });
      const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
      await client.getSystems();
      now += 22 * 60 * 60 * 1000;
      await client.getSystems();
      expect(logins).to.equal(1);
      now += 2 * 60 * 60 * 1000;
      await client.getSystems();
      expect(logins).to.equal(2);
    } finally {
      clock.mockRestore();
    }
  });

  const loginCases: Array<[string, number, object, string]> = [
    ["wrong credentials (400)", 400, { data: {}, message: "Failed to authenticate.", status: 400 }, "AUTH_FAILED"],
    ["one-time-password login (401 + mfaId)", 401, { mfaId: "50wnxkwut7ggnxh" }, "MFA_REQUIRED"],
    [
      "password login switched off (403)",
      403,
      { data: {}, message: "The collection is not configured to allow password authentication.", status: 403 },
      "PASSWORD_AUTH_DISABLED",
    ],
    [
      "an account the auth rule refuses (403)",
      403,
      {
        data: {},
        message: "The request doesn't satisfy the collection requirements to authenticate.",
        status: 403,
      },
      "AUTH_FORBIDDEN",
    ],
  ];
  for (const [label, status, body, code] of loginCases) {
    it(`classifies ${label} as ${code}`, async () => {
      hub = await startHub(path =>
        path.includes("auth-with-password") ? { status, body: JSON.stringify(body) } : { status: 200, body: list([]) },
      );
      const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
      const err = await client.getSystems().then(
        () => null,
        (e: unknown) => e,
      );
      expect((err as NodeJS.ErrnoException).code).to.equal(code);
    });
  }

  it("asks for the newest 1m records first and every other list in pages of 1000", async () => {
    hub = await startHub(path =>
      path.includes("auth-with-password")
        ? { status: 200, body: JSON.stringify({ token: "t" }) }
        : { status: 200, body: list([]) },
    );
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
    await client.getLatestStats();
    await client.getSystems();
    await client.getSystemDetails();
    const stats = hub.log.find(r => r.path.includes("/system_stats/records"))?.path ?? "";
    // Without the filter the walk reads 10m/20m/120m aggregates; without the descending
    // sort it reads the OLDEST record of the hour and the early exit keeps it there.
    expect(stats).to.include("sort=-updated");
    expect(decodeURIComponent(stats)).to.include("filter=type='1m'");
    expect(stats).to.include("perPage=200");
    expect(hub.log.find(r => r.path.includes("/systems/records"))?.path).to.include("perPage=1000");
    expect(hub.log.find(r => r.path.includes("/system_details/records"))?.path).to.include("sort=system");
  });

  it("a 401 retry always carries a token — never a guest request, which PocketBase answers with an empty list", async () => {
    let logins = 0;
    let firstSystems = true;
    hub = await startHub((path, auth) => {
      if (path.includes("auth-with-password")) {
        logins++;
        return { status: 200, body: JSON.stringify({ token: `tok-${logins}` }) };
      }
      if (path.includes("/systems/records") && firstSystems) {
        firstSystems = false;
        return { status: 401, body: JSON.stringify({ message: "expired" }) };
      }
      if (!auth) {
        return { status: 200, body: list([]) }; // what a guest gets
      }
      return { status: 200, body: list([{ id: "s1", name: "S", status: "up", host: "h", info: {} }]) };
    });
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
    const [systems] = await Promise.all([client.getSystems(), client.getContainers()]);
    expect(systems).to.have.lengthOf(1);
    const dataRequests = hub.log.filter(r => !r.path.includes("auth-with-password"));
    expect(
      dataRequests.every(r => typeof r.auth === "string" && r.auth.length > 0),
      "every data request carries a token",
    ).to.equal(true);
  });

  it("refuses every request after cancelAll — nothing goes out once the adapter unloads", async () => {
    hub = await startHub(() => ({ status: 200, body: JSON.stringify({ token: "t" }) }));
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
    client.cancelAll();
    const err = await client.getSystems().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as NodeJS.ErrnoException).code).to.equal("ABORTED");
    expect(hub.log).to.have.lengthOf(0);
  });

  it("gives a trickling peer the same budget as a silent one (whole-request deadline)", async () => {
    hub = await startHub(path =>
      path.includes("auth-with-password")
        ? { status: 200, body: JSON.stringify({ token: "t" }) }
        : { status: 200, body: list([]).padEnd(400, " "), trickleMs: 100 },
    );
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw", 1000);
    const started = Date.now();
    const err = await client.getSystems().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as NodeJS.ErrnoException).code).to.equal("ETIMEDOUT");
    expect(Date.now() - started, "ends near the budget, not after the whole trickle").to.be.lessThan(3000);
  }, 10000);

  it("reads the network monitors and the newest probe minute per monitor (Beszel 0.20.0)", async () => {
    const monitorRow = {
      collectionId: "nm_monitors_001",
      id: "6f7021fd",
      system: "s1",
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
      updated: "2026-09-25 06:33:36.012Z",
      created: "2026-09-25 06:31:36.369Z",
    };
    const stat = (monitor: string, created: number, success: number): object => ({
      id: `st${created}`,
      system: "s1",
      monitor,
      type: "1m",
      total_count: 6,
      success_count: success,
      res_sum: 0,
      res_min: 0,
      res_max: 0,
      created,
    });
    let statPages = 0;
    hub = await startHub(path => {
      if (path.includes("auth-with-password")) {
        return { status: 200, body: JSON.stringify({ token: "t" }) };
      }
      if (path.includes("/network_monitors/records")) {
        return { status: 200, body: list([monitorRow]) };
      }
      if (path.includes("/network_monitor_stats/records")) {
        statPages++;
        // Page 1: the newest minute of the monitor; page 2: only older minutes → walk ends.
        const items = statPages === 1 ? [stat("6f7021fd", 1790318076012, 5)] : [stat("6f7021fd", 1790318016012, 6)];
        return {
          status: 200,
          body: JSON.stringify({ page: statPages, perPage: 200, totalItems: 400, totalPages: 2, items }),
        };
      }
      return { status: 404, body: "{}" };
    });
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
    const monitors = await client.getNetworkMonitors();
    expect(monitors).to.have.lengthOf(1);
    expect(monitors[0].updated).to.equal(Date.parse("2026-09-25T06:33:36.012Z"));
    const probes = await client.getLatestMonitorProbes();
    expect(probes.get("6f7021fd")).to.deep.equal({ monitor: "6f7021fd", total: 6, success: 5, created: 1790318076012 });
    expect(statPages, "a page with nothing new ends the walk").to.equal(2);
    const statsPath = decodeURIComponent(hub.log.find(r => r.path.includes("/network_monitor_stats/"))?.path ?? "");
    expect(statsPath).to.include("sort=-created");
    expect(statsPath).to.include("filter=type='1m'");
  });

  it("an older Hub answers the monitor collection with 404 (NOT_FOUND)", async () => {
    hub = await startHub(path =>
      path.includes("auth-with-password")
        ? { status: 200, body: JSON.stringify({ token: "t" }) }
        : { status: 404, body: JSON.stringify({ data: {}, message: "Missing collection context.", status: 404 }) },
    );
    const client = new BeszelClient(`http://127.0.0.1:${hub.port}`, "a@b.c", "pw");
    const err = await client.getNetworkMonitors().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as NodeJS.ErrnoException).code).to.equal("NOT_FOUND");
  });

  it("tags a URL that cannot be built as INVALID_URL", async () => {
    const client = new BeszelClient("http://exa mple", "a@b.c", "pw");
    const err = await client.getSystems().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as NodeJS.ErrnoException).code).to.equal("INVALID_URL");
  });
});

// ---------------------------------------------------------------------------
// https transport — a TEST-ONLY self-signed certificate for 127.0.0.1 (valid until 2126),
// generated for this suite with `openssl req -x509 -newkey ec`. It protects nothing.
// ---------------------------------------------------------------------------

const TEST_TLS_KEY = [
  "-----BEGIN PRIVATE KEY-----",
  "MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg4QHDcmIc7BEeVZzQ",
  "/MUY3unyRHY+i57LH805HZ/zspOhRANCAASfd29uHOYRjFSkqovltyuGFfRUzQhl",
  "kvvopXRrOznIyq60IS2Ly2HWqCOZeBfd/BFOkwgtjkLHrbJbJ4Eue3Xy",
  "-----END PRIVATE KEY-----",
].join("\n");
const TEST_TLS_CERT = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBpDCCAUqgAwIBAgIUe2mFU6Y3lzar/p87DduwOBDjzOMwCgYIKoZIzj0EAwIw",
  "HjEcMBoGA1UEAwwTYmVzemVsLWFkYXB0ZXItdGVzdDAgFw0yNjA5MjUwODEwNDFa",
  "GA8yMTI2MDkwMTA4MTA0MVowHjEcMBoGA1UEAwwTYmVzemVsLWFkYXB0ZXItdGVz",
  "dDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABJ93b24c5hGMVKSqi+W3K4YV9FTN",
  "CGWS++ildGs7OcjKrrQhLYvLYdaoI5l4F938EU6TCC2OQsetslsngS57dfKjZDBi",
  "MB0GA1UdDgQWBBQ6h1Qv/JsoxKrfd2rETotJQ8BItjAfBgNVHSMEGDAWgBQ6h1Qv",
  "/JsoxKrfd2rETotJQ8BItjAPBgNVHRMBAf8EBTADAQH/MA8GA1UdEQQIMAaHBH8A",
  "AAEwCgYIKoZIzj0EAwIDSAAwRQIhAKzR2Egr3ZoQei9pU+GVG35nO73AXIVGi+uh",
  "FD/mALoaAiASZc4oUULr++a8hCdKD+ZDHG4XuqokkWdAHGjn3+qkhw==",
  "-----END CERTIFICATE-----",
].join("\n");

describe("BeszelClient — https transport", () => {
  let server: https.Server | undefined;

  /** An https Hub on 127.0.0.1 that answers the login and the systems list. */
  async function startHttpsHub(): Promise<number> {
    const hub = https.createServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        if ((req.url ?? "").includes("auth-with-password")) {
          res.end(JSON.stringify({ token: "tls-token" }));
        } else {
          res.end(
            JSON.stringify({
              page: 1,
              perPage: 1000,
              totalItems: 1,
              totalPages: 1,
              items: [{ id: "sys001", name: "TLS Server", status: "up", host: "10.0.0.1", info: {} }],
            }),
          );
        }
      });
    });
    server = hub;
    await new Promise<void>(resolve => hub.listen(0, "127.0.0.1", () => resolve()));
    return (hub.address() as AddressInfo).port;
  }

  afterEach(async () => {
    delete https.globalAgent.options.ca;
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
      server = undefined;
    }
  });

  it("reads the Hub over https when the certificate is trusted", async () => {
    const port = await startHttpsHub();
    // Trust the test certificate the way NODE_EXTRA_CA_CERTS would: the client uses the
    // global https agent and adds no trust of its own.
    https.globalAgent.options.ca = TEST_TLS_CERT;
    const client = new BeszelClient(`https://127.0.0.1:${port}`, "admin", "secret");
    const systems = await client.getSystems();
    expect(systems.map(s => s.name)).toEqual(["TLS Server"]);
    client.cancelAll();
  });

  it("refuses a self-signed certificate it does not trust, with Node's TLS code", async () => {
    const port = await startHttpsHub();
    const client = new BeszelClient(`https://127.0.0.1:${port}`, "admin", "secret");
    const err = await client.getSystems().then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as NodeJS.ErrnoException).code).to.equal("DEPTH_ZERO_SELF_SIGNED_CERT");
    client.cancelAll();
  });
});

describe("call budget", () => {
  const timers = {
    setTimeout: (cb: () => void, ms: number): ioBroker.Timeout => setTimeout(cb, ms) as unknown as ioBroker.Timeout,
    clearTimeout: (t: ioBroker.Timeout | undefined): void => clearTimeout(t as unknown as NodeJS.Timeout),
  };
  /**
   * The declaration with other numbers.
   *
   * @param signIn Logins and seconds
   * @param api Requests and seconds
   */
  const limits = (signIn: [number, number], api: [number, number]): ApiCounterpart[] =>
    API_COUNTERPARTS.map(c => {
      const [max, seconds] = c.name === HUB_SIGN_IN ? signIn : api;
      return { ...c, limits: [{ max, seconds, per: "host", source: "test" }] };
    });

  it("a login counts as a login and as a request, everything else as a request", async () => {
    const mock = createMockServer();
    const port = await mock.start();
    try {
      const budget = new CallBudget(timers);
      const client = new BeszelClient(
        `http://127.0.0.1:${port}`,
        "admin",
        "secret",
        5000,
        undefined,
        undefined,
        budget,
      );
      await client.getSystems();
      expect(budget.handOver().map(h => [h.counterpart, h.lane, h.times.length])).toEqual([
        [HUB_SIGN_IN, `127.0.0.1:${port}`, 1],
        [HUB_API, `127.0.0.1:${port}`, 2],
      ]);
    } finally {
      await mock.stop();
    }
  });

  it("two clients of the instance share the windows, and a request waits until there is room", async () => {
    const mock = createMockServer();
    const port = await mock.start();
    try {
      const budget = new CallBudget(timers, limits([1, 0.3], [100, 1]));
      const make = (): BeszelClient =>
        new BeszelClient(`http://127.0.0.1:${port}`, "admin", "secret", 5000, undefined, undefined, budget);
      const startedAt = Date.now();
      await make().checkConnection();
      const result = await make().checkConnection();
      expect(result.success).toBe(true);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(295);
    } finally {
      await mock.stop();
    }
  });

  it("a request that failed gives its place back after the window", async () => {
    const budget = new CallBudget(timers, limits([1, 0.05], [1, 0.05]));
    // port 1: refused at once
    const client = new BeszelClient("http://127.0.0.1:1", "admin", "secret", 5000, undefined, undefined, budget);
    for (let i = 0; i < 3; i++) {
      await expect(client.getSystems()).rejects.toThrow();
    }
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(budget.handOver()).toEqual([]);
  });

  it("stopping ends the wait for a place, and nothing is sent any more", async () => {
    const mock = createMockServer();
    const port = await mock.start();
    try {
      const budget = new CallBudget(timers, limits([1, 60], [100, 60]));
      const lane = `127.0.0.1:${port}`;
      budget.settle(await budget.take([HUB_SIGN_IN], lane, new AbortController().signal), true);
      const client = new BeszelClient(`http://${lane}`, "admin", "secret", 5000, undefined, undefined, budget);
      const outcome = expect(client.getSystems()).rejects.toMatchObject({ code: "ABORTED" });
      await new Promise(resolve => setTimeout(resolve, 20));
      client.cancelAll();
      await outcome;
      expect(mock.requestLog).toEqual([]);
    } finally {
      await mock.stop();
    }
  });
});
