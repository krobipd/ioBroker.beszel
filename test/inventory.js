/* global describe, it, before, after */
"use strict";
// test/inventory.js — the adapter's part of the object inventory (round 203, R203-1). The fixed part — every helper,
// every suite, the root hook — is the fleet master test/inventory-core.js, byte-identical in every adapter; this file
// holds only what the adapter knows: the places below, each with its contract, and suites of its own. It calls the
// fixed part once, at its end. Suites of its own go into `suites(suite)` of that call, with `suiteState`/`restoreState`
// for the bindings they write outside a suite (the D06 contract); a helper of the fixed part is read by name —
// `const { NS, dumpObjects } = require("./inventory-core.js");`.
const inventory = require("./inventory-core.js");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call is one "work-wait" line of the
// D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const {
  ADAPTER,
  ADAPTER_DIR,
  ALIAS_ROOT,
  FIRST_LANGUAGE,
  INVENTORY,
  NS,
  RESOURCE_DIR,
  adapterEnv,
  clearInstanceData,
  dumpObjects,
  internals,
  playControllerRestarts,
  resetInstanceNative,
  setSystemLanguage,
} = require("./inventory-core.js");

// The counterpart is a stand-in Beszel Hub (test/fixtures/inventory/hub.json, in the wire form of a Beszel 0.20.0 Hub —
// json/v2: omitempty numbers and bools arrive as 0/false, omitzero fields are left out). It carries a fully equipped
// Linux system with every metric group, a bare VM in the encoding of a Hub before 0.19.0, macOS, Windows, a Podman host
// with btrfs and an iGPU, systems that are down, paused, pending, up without a minute record and on an old agent, and
// network monitors. The four oldest systems keep their Hub ids, so the upgrade suite is an update of the same Hub, not a
// different Hub taking over the names.
const FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "inventory", "hub.json"), "utf8"));
/** Fixed, because the connection test of fleet.json (`suites.connectionTest.message`) names the same address. */
const FIXTURE_PORT = 18091;
/** The collections a Hub before 0.19.0 (`zfs_pools`) and before 0.20.0 (the monitors) does not have. */
const OLDER_HUB_LACKS = ["zfs_pools", "network_monitors", "network_monitor_stats"];

/** The filters the adapter sends; anything else is a 400, so a new query cannot pass unseen. */
const FILTERS = { "type='1m'": item => item.type === "1m" };
/** PocketBase's own cap on `perPage` (tools/search/provider.go). */
const MAX_PER_PAGE = 1000;

/** Fleet suite D6 (`one device gone while the channel lives`), INVENTORY_DROP_DEVICE=1: the Hub lists it as `down`. */
const DROPPED_SYSTEM = "Gaming PC";
/** While this file exists, the Hub also lists a system named `info` with a container named `info` (feedReservedNames). */
const RESERVED_FLAG = path.join(RESOURCE_DIR, "reserved");
const RESERVED_SYSTEM = {
  ...FIXTURE.systems.find(system => system.name === DROPPED_SYSTEM),
  id: "reservedinfo001",
  name: "info",
  host: "info",
};
const RESERVED_CONTAINER = { ...FIXTURE.containers[0], id: "0123456789ab", name: "info", system: RESERVED_SYSTEM.id };

/**
 * The systems the Hub lists right now, under the switches of the fleet suites.
 *
 * @returns {{ id: string, name: string, status: string }[]} the records
 */
function systemsNow() {
  const systems = FIXTURE.systems.map((system, i) => {
    // fleet suite D22 (`a renamed device keeps its name`): INVENTORY_RENAME=1 — the first system renamed at the Hub
    if (i === 0 && process.env.INVENTORY_RENAME === "1") {
      return { ...system, name: `${system.name} renamed` };
    }
    if (system.name === DROPPED_SYSTEM && process.env.INVENTORY_DROP_DEVICE === "1") {
      return { ...system, status: "down" };
    }
    return system;
  });
  return fs.existsSync(RESERVED_FLAG) ? [...systems, RESERVED_SYSTEM] : systems;
}

/**
 * The records of a collection right now.
 *
 * @param {string} name the collection
 * @returns {object[] | undefined} its records, undefined for one the fixture does not have
 */
function collection(name) {
  if (name === "systems") {
    return systemsNow();
  }
  if (name === "containers" && fs.existsSync(RESERVED_FLAG)) {
    return [...FIXTURE.containers, RESERVED_CONTAINER];
  }
  return FIXTURE[name];
}

/**
 * PocketBase's ordering for a `sort` expression: comma-separated fields, `-` for descending.
 *
 * @param {object[]} items the records
 * @param {string} sort the expression
 * @returns {object[]} the records in that order
 */
function sortItems(items, sort) {
  const keys = sort
    .split(",")
    .filter(Boolean)
    .map(k => (k.startsWith("-") ? { field: k.slice(1), dir: -1 } : { field: k, dir: 1 }));
  return [...items].sort((a, b) => {
    for (const { field, dir } of keys) {
      if (a[field] !== b[field]) {
        return (a[field] < b[field] ? -1 : 1) * dir;
      }
    }
    return 0;
  });
}

/**
 * A PocketBase list answer: filter, sort and page the collection the way the Hub does.
 *
 * @param {object[]} all the records
 * @param {URLSearchParams} query the request's query
 * @returns {{ status: number, body: object }} the answer
 */
function list(all, query) {
  const filter = query.get("filter");
  if (filter !== null && !FILTERS[filter]) {
    return { status: 400, body: { status: 400, message: `stand-in Hub: unknown filter ${filter}` } };
  }
  const items = sortItems(filter === null ? all : all.filter(FILTERS[filter]), query.get("sort") || "");
  const perPage = Math.min(Number(query.get("perPage")) || 30, MAX_PER_PAGE);
  const page = Number(query.get("page")) || 1;
  return {
    status: 200,
    body: {
      items: items.slice((page - 1) * perPage, page * perPage),
      page,
      perPage,
      totalItems: items.length,
      totalPages: Math.ceil(items.length / perPage),
    },
  };
}

/**
 * What the Hub answers.
 *
 * @param {string | undefined} method the request's method
 * @param {URL} url the request's address
 * @param {string[]} missing the collections this Hub does not have
 * @returns {{ status: number, body: object }} the answer
 */
function answer(method, url, missing) {
  if (url.pathname === "/api/collections/users/auth-with-password" && method === "POST") {
    // fleet suite D11 (`a rejected login shows no connection`): INVENTORY_REJECT_LOGIN=1 — PocketBase's answer to a wrong
    // password
    return process.env.INVENTORY_REJECT_LOGIN === "1"
      ? { status: 400, body: { data: {}, message: "Failed to authenticate.", status: 400 } }
      : {
          status: 200,
          body: { token: "inventory-token", record: { id: "u0inventory0001", email: "inventory@localhost" } },
        };
  }
  const name = /^\/api\/collections\/([a-z_]+)\/records$/.exec(url.pathname)?.[1];
  const records = name && !missing.includes(name) ? collection(name) : undefined;
  return records
    ? list(records, url.searchParams)
    : { status: 404, body: { data: {}, message: "Missing collection context.", status: 404 } };
}

/**
 * A stand-in Beszel Hub (PocketBase REST) on localhost. It ends with the test process (`mocha --exit`).
 *
 * @param {number} port the port, 0 for any
 * @param {string[]} [missing] the collections this Hub does not have
 * @returns {Promise<string>} its address
 */
function startHub(port, missing = []) {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const { status, body } = answer(req.method, new URL(req.url || "/", "http://hub"), missing);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const bound = /** @type {import("node:net").AddressInfo} */ (server.address());
      resolve(`http://127.0.0.1:${bound.port}`);
    });
  });
}

/** The Hub every suite of the fixed part talks to, and the older one of the suite below. */
const FIXTURE_SERVERS = Promise.all([startHub(FIXTURE_PORT), startHub(0, OLDER_HUB_LACKS)]);

/**
 * The id the adapter gives a system of the fixture: none of their names collide.
 *
 * @param {string} name the system's name at the Hub
 * @returns {string} the id below the namespace
 */
const systemId = name => `systems.${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;

/**
 * Adapter-specific: make the adapter create every object it can create.
 * A catalog-driven adapter needs nothing here (its objects appear at start).
 * A device/API-driven adapter feeds fixtures for EVERY device type here — a fake
 * device/cloud endpoint on localhost, MQTT messages, or a message via sendTo —
 * never only the maintainer's own devices.
 * Objects of other adapters this one reads (an instance it lists, a foreign state it follows) are created here
 * too wherever a suite has not laid them before its start: the upgrade suite seeds the previous release's dump
 * alone (seedInstanceObjects is no part of it), so there the environment comes after the start, from here.
 * The suite of wrong answers plays this feed again alongside every restart (round 174), so a request the adapter
 * only makes because the feed asked it meets the wrong answer too — what the feed asks before its first wait is
 * asked while the wrong answers hold, and an error of the feed there is a line of the run, never a verdict.
 * beszel: everything comes from the Hub the settings name — there is nothing to feed, only the first poll to wait for.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedFixtures(harness) {
  await waitForAdapterWork(harness);
}

/**
 * Adapter-specific: every object id the fixtures produce (parcelapp derives them from its fixture packages).
 *
 * @returns {string[]} the ids
 */
function expectedObjectIds() {
  return [];
}

/**
 * Adapter-specific: wait until the adapter has really DONE its work, on a fresh tree and on a seeded one. The seed writes
 * every object and a value for every state (a number 0, a boolean false, a text ""), so neither an object nor a state
 * that exists says anything: the wait reads the values a poll writes every time and no seed has. The stop of the
 * instance takes back the connection, `online` and the sum (false, false, 0) and leaves `status` as it was, so after a
 * restart those three are the new ones the wait holds for.
 * `writeRollup` writes the sums after every system, so they are the last values of a poll.
 *
 * In the upgrade suite a member that left the Hub goes only when two polls in a row miss it: there the wait also holds
 * until no object of the previous release is left that this release no longer has. One that stays is the finding of the
 * suite's own test ("no leftovers"), not of this wait.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
const waitForAdapterWork = workWaitOf(async function (harness) {
  let missing = [];
  const written = async () => {
    const systems = systemsNow();
    /** @type {[string, unknown][]} */
    const wanted = [
      ["info.connection", true],
      ["info.systemsTotal", systems.length],
      ["info.systemsOnline", systems.filter(system => system.status === "up").length],
      // the id stays when a system is renamed: it comes from the name of the fixture
      ...systems.flatMap((system, i) => {
        const id = systemId(FIXTURE.systems[i]?.name ?? system.name);
        return /** @type {[string, unknown][]} */ ([
          [`${id}.info.online`, system.status === "up"],
          [`${id}.info.status`, system.status],
        ]);
      }),
    ];
    missing = [];
    for (const [id, val] of wanted) {
      const state = await harness.states.getState(`${NS}${id}`);
      if (state?.val !== val) {
        missing.push(`${id} = ${JSON.stringify(state?.val)}, want ${JSON.stringify(val)}`);
      }
    }
    return missing.length === 0;
  };
  if (!(await waitWindow("a completed poll", 90000, written, 250))) {
    throw new Error(`no completed poll — ${missing.length} value(s) missing, e.g. ${missing.slice(0, 5).join("; ")}`);
  }
  if (process.env.INVENTORY_PREVIOUS && (await harness.objects.getObject(`${ALIAS_ROOT}.stays`))) {
    const current = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
    const retired = Object.keys(JSON.parse(fs.readFileSync(process.env.INVENTORY_PREVIOUS, "utf8"))).filter(
      id => !(id in current),
    );
    const left = async () => {
      const live = await dumpObjects(harness);
      return retired.every(id => !(id in live));
    };
    await waitWindow("the members that left are gone", 60000, left, 250);
  }
});

/** Adapter-specific config the fixtures need (fake endpoint address, credentials, ...). */
const FIXTURE_NATIVE = {
  // every group of datapoints
  ...Object.fromEntries(
    Object.keys(require(path.join(ADAPTER_DIR, "io-package.json")).native)
      .filter(key => key.startsWith("metrics_"))
      .map(key => [key, true]),
  ),
  url: `http://127.0.0.1:${FIXTURE_PORT}`,
  // texts nothing else in a run carries: the suite "names no secret in a log line" looks for them in every line
  username: "fixture-login@hub.example",
  password: "fixture-password-7c1f",
  // the shortest interval: a member that is gone leaves after two polls (Design 16)
  pollInterval: 10,
  requestTimeout: 15,
  deleteRecordedStates: true,
  deleteRecordedHistory: false,
};

/**
 * Round 113 (krobi 2026-10-14 11:28, every copy improvised its own hook names before): adapter-specific — the `--require`
 * hooks that route the adapter to its fixtures inside its own process (a host, a device address or `fetch` sent to the
 * fixture; a DNS answer), each `path.join(__dirname, "<file>")`. adapterEnv puts them into EVERY start; no suite names
 * a hook of its own. Empty where the adapter reaches its fixtures through its settings alone.
 */
const FIXTURE_HOOKS = [];

/**
 * Round 123 (homeconnect 2026-10-15: the fetch hook widened the request budget in every start, so the limit suites judged
 * a limiter that was switched off): adapter-specific — the `--require` hooks that change only the adapter's own pace (a
 * budget widened so a thousand fixture calls take seconds, not twenty minutes), each `path.join(__dirname, "<file>")`.
 * adapterEnv drops them from the installations the limit tests judge (countThisInstallation); the limit tests then judge
 * only those. B02 (`audit_inventory_fixture_slots`) holds here every fixture hook that names `api-limits.json` or patches
 * module loading; since round 140 the adapter reads its pace from the declaration alone, never from an environment variable.
 */
const PACING_HOOKS = [];

/**
 * Round 113: adapter-specific — the instance's native for one start: FIXTURE_NATIVE, or what this run computes (fixture
 * servers on ports chosen now, a device table built from them), plus what a suite asks for in `extra` (the chosen
 * address, an adapter's own knob). Every suite sets its native through this, nothing else.
 *
 * @param {Record<string, unknown>} [extra] what this suite sets on top
 * @returns {Promise<Record<string, unknown>>} the native for resetInstanceNative
 */
async function fixtureNative(extra = {}) {
  await FIXTURE_SERVERS;
  return { ...FIXTURE_NATIVE, ...extra };
}

/**
 * Round 189 (R189-33): adapter-specific like fixtureNative — the native the PREVIOUS release stored for the fixture
 * setup, in the form that release wrote it (its keys and value types: a key this release renames under its old name,
 * a key this release adds left out), so the upgrade suite starts on the settings of an existing installation and this
 * release's settings move (`migrateNativeKeys`, master native-key-migration.ts) runs on them. resetInstanceNative nulls
 * every key it does not name. Where the release moves no setting it is the fixture native; where it moves one, B02
 * (`audit_inventory_plays_the_host`) refuses that default.
 * beszel: 0.19.0 has every setting of today but the two deletion options.
 *
 * @returns {Promise<Record<string, unknown>>} the native for the upgrade suite's resetInstanceNative
 */
async function previousNative() {
  const { deleteRecordedStates, deleteRecordedHistory, ...native } = await fixtureNative();
  void deleteRecordedStates;
  void deleteRecordedHistory;
  return native;
}

/**
 * Round 66 (reported by dl-manager): every datapoint of the previous release this release moves under a new id —
 * previous full id → current full id (adapter-specific like FIXTURE_NATIVE, may be computed). The recording is the
 * user's and goes on with the moved datapoint (krobi 2026-09-02); the upgrade suite checks that it arrived there.
 * Round 189 (R189-32): a move runs through the fleet master src/lib/datapoint-move.ts (`moveDatapoints`, and
 * `resumeMoves` in the start) — the upgrade suite checks the series under the old id and the value with its ack, ts, lc
 * and q.
 * beszel: 0.19.0 called the fleet summary "all up" — every other id is the one of today.
 */
const MOVES = { "beszel.0.info.systemsAllUp": "beszel.0.info.systemsAllOnline" };

/**
 * Round 87: adapter-specific like FIXTURE_NATIVE — the states that show an outage of EVERY counterpart, each with the
 * value it takes then (ids without the namespace, e.g. `{ "info.connection": false }` plus each device's reachability).
 * The return is shown once each has its value from before the cut again. Keep the fixture's cycles short through
 * FIXTURE_NATIVE: the outage holds for several of them. Round 96: these are the ONLY states whose value may change while
 * the counterpart is gone — every state that shows the outage belongs here (each device's reachability, a rollup such as
 * `devicesOnline`, a cloud flag); every other value stays as it was.
 * beszel: the connection, the sum, and each system that is up. `info.systemsAllOnline` is false all the time — the fixture
 * has systems that are down.
 */
/** @type {Record<string, unknown>} */
const OUTAGE_SHOWN = {
  "info.connection": false,
  "info.systemsOnline": 0,
  ...Object.fromEntries(
    FIXTURE.systems
      .filter(system => system.status === "up")
      .map(system => [`${systemId(system.name)}.info.online`, false]),
  ),
};

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — for an adapter with a diagnostics report, every value the fixtures
 * give that is the user's own and must never stand in a report in plain text: the names a user gives (DB-05, krobi
 * 2026-10-06 15:20: replace the input names a user sets, 17:21: the newer decision holds), account names, tokens and
 * serial numbers (DB-04, krobi 2026-09-22 19:42: the report keeps the privacy it promises). Each value stands in a fixture
 * file under test/ (B02 checks it), so the list cannot name something the run never sees.
 */
const REPORT_PERSONAL = [];

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — the writable states (ids below the namespace) that are the adapter's
 * own setting and never go to a counterpart, so `ack: true` right away is right for them. Every other writable state
 * stays unconfirmed while no counterpart answers (krobi 2026-10-07 15:54: never `ack: true` unless the device confirmed).
 * B02 checks each id is a writable state of the inventory.
 */
const LOCAL_STATES = [];

/**
 * Round 107 (krobi 2026-10-08 09:31, an exception to the fleet rule for one adapter: "in this particular case a small
 * exception"): adapter-specific like LOCAL_STATES — the writable states (ids below the namespace, `*` for one
 * segment) whose protocol has no answer from the device at all, so a command that went out without waiting for an answer
 * may be confirmed. Only what krobi granted: B02 checks every pattern against `commandConfirmation.sendOnly.states` in the
 * adapter's decision register (gate A14) and that it matches a writable state of the inventory; without that grant the
 * list stays empty.
 */
const SEND_CONFIRMED = [];

/**
 * Round 87 (krobi 2026-10-03 00:04: "KEIN adapter jemals darf info schreiben"): adapter-specific like feedFixtures —
 * make the adapter meet a device, account or entry whose name is `info`, and wherever the adapter builds an id from
 * something a device or service reports (a model, a type, a host), one that reports `info` there; the same way
 * feedFixtures feeds, and wait until the adapter has handled it. The suite "a name that is the adapter's own" then
 * checks that `info` and everything below it are still the adapter's own objects. Required wherever the manifest declares
 * an `info` object.
 * beszel: the Hub lists a system named `info` that runs a container named `info`, until both stand in the tree.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedReservedNames(harness) {
  fs.writeFileSync(RESERVED_FLAG, "");
  try {
    const id = `${NS}${systemId(RESERVED_SYSTEM.name)}.containers.${RESERVED_CONTAINER.name}`;
    const shown = async () => Boolean(await harness.objects.getObject(id));
    if (!(await waitWindow("a system named info", 60000, shown, 250))) {
      throw new Error("the adapter never showed the system named info with its container");
    }
  } finally {
    fs.rmSync(RESERVED_FLAG, { force: true });
  }
}

/**
 * Round 173: adapter-specific like FIXTURE_NATIVE — the native fields the adapter stores encrypted with its installation's
 * secret (encrypt(); a test writes that form with harness.encryptValue()). Their cipher differs from controller to controller; dumpObjects writes
 * ENCRYPTED_MARKER in their place (maskEncrypted). Empty where the adapter encrypts nothing. What goes into a file in
 * the instance data folder instead says CLAUDE_PATTERNS.md, section native „Wohin“.
 *
 * @type {string[]}
 */
const ENCRYPTED_NATIVE = [];

/**
 * Round 67 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries
 * ENCRYPTED_MARKER wherever the adapter stored a secret encrypted with its installation's secret — no other controller
 * can read that cipher. Put a working secret back into every such seeded object, the fixture's value in the form the
 * adapter stores it (encrypted like the adapter does, e.g. with harness.encryptValue()), so the upgrade starts on objects the
 * adapter can use. The same holds for whatever else the dump flattened in a seeded object (an id or a value it
 * replaced by a stable stand-in): put back the form the PREVIOUS release wrote — never the form this version migrates
 * to, that step is what the upgrade proves. Empty where the dump masks and flattens nothing.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function restoreMaskedSecrets(harness) {}

/**
 * Round 75 (reported by dl-manager): adapter-specific like feedFixtures. The previous release's dump carries objects
 * only; what that release kept in the instance data folder (utils.getAbsoluteInstanceDataDir — a store file, a cache,
 * a credential file) is not in it, and clearInstanceData has just emptied the folder. Write here what the previous
 * release left there for the fixture setup, in its format, into the instance data folder under the harness test
 * directory (the same folder clearInstanceData empties), so the upgrade starts where a real installation stands.
 * Empty only where the adapter declares no common.dataFolder (it writes nothing there); with the declaration B02
 * requires a body.
 * beszel: 0.19.0 declares no data folder and writes no file (`git show v0.19.0:io-package.json`), so an existing
 * installation has none — the upgrade has to start without it.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {object} previous the previous release's dump
 */
async function seedInstanceData(harness, previous) {
  void previous;
  const folder = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`);
  assert.ok(!fs.existsSync(folder), `${folder} exists — 0.19.0 left no data folder`);
}

/**
 * Round 171 (reported by yamaha): adapter-specific like feedFixtures. Since round 170 a configured installation holds
 * its devices as own objects, not in the instance native (CLAUDE_PATTERNS.md § native „Wohin“) — the fixture native
 * alone starts an adapter without devices, or on the migration path of an older release. Write here the objects the
 * fixture setup holds before its first start (the device objects in the form this release stores them, e.g. with
 * harness.objects.setObjectAsync), so every fresh suite starts where a configured installation stands. Called right
 * after resetInstanceNative before every fresh start — never in the upgrade suite (seedPrevious lays its state) and
 * never on a running installation. Empty where the adapter's configuration is its native.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function seedInstanceObjects(harness) {}

inventory({
  ENCRYPTED_NATIVE,
  FIXTURE_HOOKS,
  FIXTURE_NATIVE,
  LOCAL_STATES,
  MOVES,
  OUTAGE_SHOWN,
  PACING_HOOKS,
  REPORT_PERSONAL,
  SEND_CONFIRMED,
  expectedObjectIds,
  feedFixtures,
  feedReservedNames,
  fixtureNative,
  previousNative,
  restoreMaskedSecrets,
  seedInstanceData,
  seedInstanceObjects,
  waitForAdapterWork,
  suites(suite) {
    // A Hub before 0.19.0 has no zfs_pools, one before 0.20.0 no network monitors: it answers 404 for them.
    suite("an older Hub", getHarness => {
      let harness;
      let restarts;
      before(async function () {
        this.timeout(240000);
        harness = getHarness();
        clearInstanceData(harness);
        const [, url] = await FIXTURE_SERVERS;
        await resetInstanceNative(harness, await fixtureNative({ url }));
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, null);
        await harness.startAdapterAndWait(false, adapterEnv());
        await feedFixtures(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });

      it("keeps running and creates no object of a collection the Hub lacks", async function () {
        this.timeout(30000);
        const live = await dumpObjects(harness);
        const state = await harness.states.getStateAsync(`${NS}info.connection`);
        assert.strictEqual(state?.val, true, "the adapter lost the connection over a missing collection");
        const foreign = Object.keys(live).filter(id =>
          /\.monitors(\.|$)|\.zfs\.[^.]+\.(vdevs|datasets|scrub_)/.test(id),
        );
        assert.deepStrictEqual(foreign, [], `objects from collections the Hub lacks:\n${foreign.join("\n")}`);
        assert.ok(
          Object.keys(live).some(id => id.endsWith(".systems.homelab_server.cpu.usage")),
          "the rest of the tree is missing",
        );
      });
    });
  },
});
