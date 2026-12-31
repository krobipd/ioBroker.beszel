import {
  coerceArray,
  coerceAuthResponse,
  coerceContainer,
  coerceFiniteNumber,
  coerceNumberArray,
  coerceNumberMap,
  coerceNumberTuple,
  coerceObject,
  coercePocketBaseList,
  coercePollInterval,
  coerceString,
  coerceSystem,
  coerceSystemDetailsRecord,
  coerceSystemStats,
  coerceSystemStatsRecord,
  coerceTimeoutMs,
  normalizeHubUrl,
  sanitizeForLog,
  sanitizeDisplayName,
  urlForLog,
  shouldFetchSystemDetails,
  validateHubUrl,
  coerceMonitorProbeStat,
  coerceNetworkMonitor,
  coerceSmartDevice,
  coerceSystemdService,
  coerceZfsPoolDetail,
} from "./coerce";

describe("coerce", () => {
  // -----------------------------------------------------------------------
  // coerceFiniteNumber
  // -----------------------------------------------------------------------

  describe("coerceFiniteNumber", () => {
    it("returns the number when finite", () => {
      expect(coerceFiniteNumber(42)).to.equal(42);
      expect(coerceFiniteNumber(-3.14)).to.equal(-3.14);
      expect(coerceFiniteNumber(0)).to.equal(0);
    });

    it("returns null for NaN", () => {
      expect(coerceFiniteNumber(NaN)).to.be.null;
    });

    it("returns null for Infinity and -Infinity", () => {
      expect(coerceFiniteNumber(Infinity)).to.be.null;
      expect(coerceFiniteNumber(-Infinity)).to.be.null;
    });

    it("parses numeric strings", () => {
      expect(coerceFiniteNumber("42")).to.equal(42);
      expect(coerceFiniteNumber("-3.14")).to.equal(-3.14);
    });

    it("returns null for non-numeric strings", () => {
      expect(coerceFiniteNumber("abc")).to.be.null;
      expect(coerceFiniteNumber("12abc")).to.be.null;
    });

    it("returns null for empty string", () => {
      expect(coerceFiniteNumber("")).to.be.null;
    });

    it("returns null for null and undefined", () => {
      expect(coerceFiniteNumber(null)).to.be.null;
      expect(coerceFiniteNumber(undefined)).to.be.null;
    });

    it("returns null for objects, arrays, booleans", () => {
      expect(coerceFiniteNumber({})).to.be.null;
      expect(coerceFiniteNumber([1])).to.be.null;
      expect(coerceFiniteNumber(true)).to.be.null;
    });

    // v0.7.2 — strict decimal regex (fleet hardening, hassemu E8 / homewizard D8)
    it("rejects HEX strings (Number() would parse them)", () => {
      expect(coerceFiniteNumber("0x1F")).to.be.null;
      expect(coerceFiniteNumber("0X10")).to.be.null;
    });

    it("rejects exponential notation strings", () => {
      expect(coerceFiniteNumber("1e3")).to.be.null;
      expect(coerceFiniteNumber("2.5E-3")).to.be.null;
    });

    it("rejects strings with whitespace, plus sign or bare dots", () => {
      expect(coerceFiniteNumber(" 42")).to.be.null;
      expect(coerceFiniteNumber("42 ")).to.be.null;
      expect(coerceFiniteNumber("+42")).to.be.null;
      expect(coerceFiniteNumber(".5")).to.be.null;
      expect(coerceFiniteNumber("5.")).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceString
  // -----------------------------------------------------------------------

  describe("coerceString", () => {
    it("returns the string when non-empty", () => {
      expect(coerceString("hello")).to.equal("hello");
    });

    it("returns null for empty string", () => {
      expect(coerceString("")).to.be.null;
    });

    it("returns null for numbers, booleans, objects", () => {
      expect(coerceString(42)).to.be.null;
      expect(coerceString(true)).to.be.null;
      expect(coerceString({})).to.be.null;
      expect(coerceString([])).to.be.null;
    });

    it("returns null for null and undefined", () => {
      expect(coerceString(null)).to.be.null;
      expect(coerceString(undefined)).to.be.null;
    });

    it("caps length to maxLength", () => {
      const long = "x".repeat(2000);
      const result = coerceString(long, 1024);
      expect(result).to.have.lengthOf(1024);
    });

    it("does not cap strings shorter than maxLength", () => {
      expect(coerceString("short", 1024)).to.equal("short");
    });
  });

  // -----------------------------------------------------------------------
  // coerceObject
  // -----------------------------------------------------------------------

  describe("coerceObject", () => {
    it("returns a plain object as-is", () => {
      const obj = { a: 1 };
      expect(coerceObject(obj)).to.equal(obj);
    });

    it("returns null for arrays", () => {
      expect(coerceObject([])).to.be.null;
      expect(coerceObject([1, 2])).to.be.null;
    });

    it("returns null for null", () => {
      expect(coerceObject(null)).to.be.null;
    });

    it("returns null for primitives", () => {
      expect(coerceObject("x")).to.be.null;
      expect(coerceObject(42)).to.be.null;
      expect(coerceObject(true)).to.be.null;
      expect(coerceObject(undefined)).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceArray
  // -----------------------------------------------------------------------

  describe("coerceArray", () => {
    it("returns an array as-is", () => {
      const arr = [1, 2, 3];
      expect(coerceArray(arr)).to.equal(arr);
    });

    it("returns null for objects", () => {
      expect(coerceArray({})).to.be.null;
      expect(coerceArray({ length: 3 })).to.be.null;
    });

    it("returns null for null, undefined, primitives", () => {
      expect(coerceArray(null)).to.be.null;
      expect(coerceArray(undefined)).to.be.null;
      expect(coerceArray("x")).to.be.null;
      expect(coerceArray(42)).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceNumberTuple
  // -----------------------------------------------------------------------

  describe("coerceNumberTuple", () => {
    it("returns a tuple of finite numbers", () => {
      expect(coerceNumberTuple([1, 2, 3], 3)).to.deep.equal([1, 2, 3]);
    });

    it("accepts longer arrays and truncates to length", () => {
      expect(coerceNumberTuple([1, 2, 3, 4], 2)).to.deep.equal([1, 2]);
    });

    it("returns null when too short", () => {
      expect(coerceNumberTuple([1, 2], 3)).to.be.null;
    });

    it("returns null when any element is not finite", () => {
      expect(coerceNumberTuple([1, NaN, 3], 3)).to.be.null;
      expect(coerceNumberTuple([1, Infinity, 3], 3)).to.be.null;
      expect(coerceNumberTuple([1, null, 3], 3)).to.be.null;
      expect(coerceNumberTuple([1, "bad", 3], 3)).to.be.null;
    });

    it("returns null for non-array input", () => {
      expect(coerceNumberTuple({}, 3)).to.be.null;
      expect(coerceNumberTuple(null, 3)).to.be.null;
      expect(coerceNumberTuple("1,2,3", 3)).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceNumberArray
  // -----------------------------------------------------------------------

  describe("coerceNumberArray", () => {
    it("returns the array of finite numbers", () => {
      expect(coerceNumberArray([1, 2, 3, 4, 5])).to.deep.equal([1, 2, 3, 4, 5]);
    });

    it("returns empty array for empty input", () => {
      expect(coerceNumberArray([])).to.deep.equal([]);
    });

    it("returns null when any element is not finite", () => {
      expect(coerceNumberArray([1, NaN])).to.be.null;
      expect(coerceNumberArray([1, "bad"])).to.be.null;
    });

    it("returns null for non-array input", () => {
      expect(coerceNumberArray({})).to.be.null;
      expect(coerceNumberArray(null)).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceNumberMap
  // -----------------------------------------------------------------------

  describe("coerceNumberMap", () => {
    it("returns a map of finite number values", () => {
      expect(coerceNumberMap({ a: 1, b: 2.5 })).to.deep.equal({
        a: 1,
        b: 2.5,
      });
    });

    it("silently drops non-finite and wrong-type values", () => {
      expect(coerceNumberMap({ a: 1, b: NaN, c: "bad", d: null, e: 5 })).to.deep.equal({ a: 1, e: 5 });
    });

    it("returns empty map when all values invalid", () => {
      expect(coerceNumberMap({ a: NaN, b: "bad", c: null })).to.deep.equal({});
    });

    it("returns null for non-object input", () => {
      expect(coerceNumberMap([])).to.be.null;
      expect(coerceNumberMap(null)).to.be.null;
      expect(coerceNumberMap(42)).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceSystem
  // -----------------------------------------------------------------------

  describe("coerceSystem", () => {
    it("returns a fully-coerced system record", () => {
      const sys = coerceSystem({
        id: "abc",
        name: "server",
        status: "up",
        host: "192.168.1.1",
        info: { u: 3600, v: "0.8.0", la: [1, 2, 3] },
      });
      expect(sys).to.not.be.null;
      expect(sys!.id).to.equal("abc");
      expect(sys!.name).to.equal("server");
      expect(sys!.status).to.equal("up");
      expect(sys!.host).to.equal("192.168.1.1");
      expect(sys!.info.u).to.equal(3600);
      expect(sys!.info.la).to.deep.equal([1, 2, 3]);
    });

    it("returns null when id is missing", () => {
      expect(coerceSystem({ name: "server", status: "up" })).to.be.null;
    });

    it("keeps the root disk's custom name from the system info (v0.19.0) and drops a non-string", () => {
      const sys = coerceSystem({ id: "abc", name: "server", status: "up", info: { u: 1, rdn: "nvme0n1" } });
      expect(sys?.info.rdn).to.equal("nvme0n1");
      const bad = coerceSystem({ id: "abc", name: "server", status: "up", info: { u: 1, rdn: 7 } });
      expect(bad?.info.rdn).to.be.undefined;
    });

    it("returns null when name is missing", () => {
      expect(coerceSystem({ id: "abc", status: "up" })).to.be.null;
    });

    it("returns null when id or name is not a string", () => {
      expect(coerceSystem({ id: 42, name: "s" })).to.be.null;
      expect(coerceSystem({ id: "a", name: null })).to.be.null;
    });

    it("falls back to 'pending' for invalid status", () => {
      const sys = coerceSystem({ id: "a", name: "n", status: "weird" });
      expect(sys!.status).to.equal("pending");
    });

    it("defaults host to empty string when missing", () => {
      const sys = coerceSystem({ id: "a", name: "n" });
      expect(sys!.host).to.equal("");
    });

    it("drops info fields with non-finite values", () => {
      const sys = coerceSystem({
        id: "a",
        name: "n",
        info: { u: NaN, v: 42, la: [1, "bad", 3] },
      });
      expect(sys!.info.u).to.be.undefined;
      expect(sys!.info.v).to.be.undefined;
      expect(sys!.info.la).to.be.undefined;
    });

    it("carries the systemd services tuple through (info.sv)", () => {
      // sv drives info.services_total / services_failed — dropping it here
      // would silently remove both states from every system.
      const sys = coerceSystem({ id: "a", name: "n", info: { sv: [12, 2] } });
      expect(sys!.info.sv).to.deep.equal([12, 2]);
    });

    it("carries the battery tuple through (info.bat) — the fallback when stats have none", () => {
      const sys = coerceSystem({ id: "a", name: "n", info: { bat: [55, 4] } });
      expect(sys!.info.bat).to.deep.equal([55, 4]);
    });

    it("drops sv / bat when the tuple is malformed", () => {
      const sys = coerceSystem({ id: "a", name: "n", info: { sv: [12], bat: [50, "bad"] } });
      expect(sys!.info.sv).to.be.undefined;
      expect(sys!.info.bat).to.be.undefined;
    });

    it("returns null for non-object input", () => {
      expect(coerceSystem(null)).to.be.null;
      expect(coerceSystem([])).to.be.null;
      expect(coerceSystem("x")).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceSystemStats
  // -----------------------------------------------------------------------

  describe("coerceSystemStats", () => {
    it("reads a btrfs pool's display name and raw flag in `z` (Beszel 0.20.0)", () => {
      const st = coerceSystemStats({ z: { "b:1c2d": { n: "data", d: 10, du: 5, h: "UNKNOWN", raw: true, hu: true } } });
      expect(st.z?.["b:1c2d"]).to.deep.equal({ n: "data", d: 10, du: 5, h: "UNKNOWN", raw: true });
    });

    it("returns fully-coerced stats", () => {
      const s = coerceSystemStats({
        cpu: 45.5,
        mu: 4,
        m: 16,
        mp: 25,
        la: [1, 2, 3],
        t: { cpu0: 50, gpu: 70 },
      });
      expect(s.cpu).to.equal(45.5);
      expect(s.mu).to.equal(4);
      expect(s.mp).to.equal(25);
      expect(s.la).to.deep.equal([1, 2, 3]);
      expect(s.t).to.deep.equal({ cpu0: 50, gpu: 70 });
    });

    it("drops individual NaN fields", () => {
      const s = coerceSystemStats({ cpu: NaN, mu: 4 });
      expect(s.cpu).to.be.undefined;
      expect(s.mu).to.equal(4);
    });

    it("drops individual Infinity fields", () => {
      const s = coerceSystemStats({ cpu: Infinity, mp: 50 });
      expect(s.cpu).to.be.undefined;
      expect(s.mp).to.equal(50);
    });

    it("drops la when any element is not finite", () => {
      const s = coerceSystemStats({ la: [1, NaN, 3] });
      expect(s.la).to.be.undefined;
    });

    it("filters temperature map but keeps valid entries", () => {
      const s = coerceSystemStats({
        t: { cpu: 50, gpu: NaN, fan: "hot" },
      });
      expect(s.t).to.deep.equal({ cpu: 50 });
    });

    it("coerces numeric strings in stats", () => {
      const s = coerceSystemStats({ cpu: "45.5" });
      expect(s.cpu).to.equal(45.5);
    });

    it("drops battery tuple when not 2 numbers", () => {
      const s = coerceSystemStats({ bat: [85] });
      expect(s.bat).to.be.undefined;
    });

    // --- v0.18.8 fields ---

    it("coerces the fan map and keeps a 0 rpm reading (stopped fan is data)", () => {
      const s = coerceSystemStats({ f: { "nct6798_CPU Fan": 1250, case_fan: 0 } });
      expect(s.f).to.deep.equal({ "nct6798_CPU Fan": 1250, case_fan: 0 });
    });

    it("filters bad fan readings but keeps the valid ones", () => {
      const s = coerceSystemStats({ f: { cpu_fan: 900, broken: NaN, text: "fast" } });
      expect(s.f).to.deep.equal({ cpu_fan: 900 });
    });

    it("coerces the per-battery map", () => {
      const s = coerceSystemStats({ bats: { BAT0: 85, BAT1: 42 } });
      expect(s.bats).to.deep.equal({ BAT0: 85, BAT1: 42 });
    });

    it("leaves both v0.18.8 maps undefined on an older Beszel that omits them", () => {
      const s = coerceSystemStats({ cpu: 10 });
      expect(s.f).to.be.undefined;
      expect(s.bats).to.be.undefined;
    });

    it("coerces the ZFS pool map (v0.19.0): numbers, health word, garbage pools become empty objects", () => {
      const s = coerceSystemStats({
        z: { tank: { d: 7452, du: 3100.25, rb: 5242880, wb: 1048576, h: "ONLINE" }, weird: { d: "big", h: 42 } },
      });
      expect(s.z?.tank).to.deep.equal({ d: 7452, du: 3100.25, rb: 5242880, wb: 1048576, h: "ONLINE" });
      expect(s.z?.weird).to.deep.equal({});
    });

    it("coerces the cumulative disk I/O tuple and leaves it undefined when absent or malformed", () => {
      expect(coerceSystemStats({ diot: [100, 200] }).diot).to.deep.equal([100, 200]);
      expect(coerceSystemStats({ diot: [100] }).diot).to.be.undefined;
      expect(coerceSystemStats({ cpu: 1 }).diot).to.be.undefined;
      expect(coerceSystemStats({ cpu: 1 }).z).to.be.undefined;
    });

    it("coerces per-filesystem cumulative counters (tr/tw) alongside the rates", () => {
      const s = coerceSystemStats({ efs: { data: { d: 10, du: 5, r: 1, w: 2, tr: 300, tw: 400 } } });
      expect(s.efs?.data).to.deep.equal({ d: 10, du: 5, r: 1, w: 2, tr: 300, tw: 400 });
    });

    it("coerces the byte rates of an extra filesystem (Beszel 0.21.1+)", () => {
      const s = coerceSystemStats({ efs: { data: { d: 10, rb: 1048576, wb: 0 }, bad: { rb: "x", wb: NaN } } });
      expect(s.efs?.data).to.deep.equal({ d: 10, rb: 1048576, wb: 0 });
      expect(s.efs?.bad).to.deep.equal({});
    });

    it("coerces memory and swap in bytes (Beszel 0.21.1+), whole tuples only", () => {
      const s = coerceSystemStats({ mem: [8, 4, 2, 1], swap: [16, 3] });
      expect(s.mem).to.deep.equal([8, 4, 2, 1]);
      expect(s.swap).to.deep.equal([16, 3]);
      const bad = coerceSystemStats({ mem: [8, 4, NaN, 1], swap: [16] });
      expect(bad.mem).to.be.undefined;
      expect(bad.swap).to.be.undefined;
    });

    it("coerces cpub breakdown array", () => {
      const s = coerceSystemStats({ cpub: [10, 5, 2, 1, 82] });
      expect(s.cpub).to.deep.equal([10, 5, 2, 1, 82]);
    });

    it("drops cpub when any element is not finite", () => {
      const s = coerceSystemStats({ cpub: [10, 5, NaN, 1, 82] });
      expect(s.cpub).to.be.undefined;
    });

    it("handles GPU map with partial data", () => {
      const s = coerceSystemStats({
        g: {
          gpu0: { n: "NVIDIA", u: 45, mu: 2.5, mt: 8, p: 350 },
          gpu1: { u: NaN },
          gpu2: "not an object",
        },
      });
      expect(s.g!.gpu0.n).to.equal("NVIDIA");
      expect(s.g!.gpu0.u).to.equal(45);
      expect(s.g!.gpu0.p).to.equal(350);
      expect(s.g!.gpu1.u).to.be.undefined;
      // A non-object GPU entry stays a member (so its channel survives) but
      // carries no values — never a crash, never NaN.
      expect(s.g!.gpu2).to.deep.equal({});
    });

    it("coerces the battery tuple in stats", () => {
      const s = coerceSystemStats({ bat: [88, 4] });
      expect(s.bat).to.deep.equal([88, 4]);
    });

    it("returns empty stats for non-object input", () => {
      expect(coerceSystemStats(null)).to.deep.equal({});
      expect(coerceSystemStats([])).to.deep.equal({});
      expect(coerceSystemStats("x")).to.deep.equal({});
    });

    // --- v0.18.7 fields (absent on older Beszel → skipped, never crash) ---

    it("coerces the canonical byte/s rate tuples b and dio", () => {
      const s = coerceSystemStats({ b: [1258291, 5033165], dio: [13107200, 34708275] });
      expect(s.b).to.deep.equal([1258291, 5033165]);
      expect(s.dio).to.deep.equal([13107200, 34708275]);
    });

    it("leaves b and dio absent when the Hub omits them (idle link / idle disk / older Hub)", () => {
      // Present/absent is the signal the registry falls back on — a filled [0, 0] would
      // hide an older Hub's `ns`/`nr` behind an always-truthy tuple.
      const s = coerceSystemStats({ cpu: 5, ns: 1.5 });
      expect(s.b).to.be.undefined;
      expect(s.dio).to.be.undefined;
      expect(s.ns).to.equal(1.5);
    });

    it("drops a malformed b / dio tuple instead of crashing", () => {
      const s = coerceSystemStats({ b: [1, "x"], dio: [NaN, 2] });
      expect(s.b).to.be.undefined;
      expect(s.dio).to.be.undefined;
    });

    it("ignores the peak fields — the Hub never puts them into a 1m record", () => {
      const s = coerceSystemStats({ cpum: 92.3, mm: 15.2, drm: 120, dwm: 80, nsm: 5.5, nrm: 6.6, bm: [1, 2] });
      expect(s).to.deep.equal({});
    });

    it("coerces variable-length arrays cpus / dios", () => {
      const s = coerceSystemStats({
        cpus: [10, 20, 30, 40],
        dios: [1, 2, 3, 4, 5, 6],
      });
      expect(s.cpus).to.deep.equal([10, 20, 30, 40]);
      expect(s.dios).to.deep.equal([1, 2, 3, 4, 5, 6]);
    });

    it("drops cpus when any element is not finite", () => {
      expect(coerceSystemStats({ cpus: [10, NaN, 30] }).cpus).to.be.undefined;
    });

    it("keeps the canonical b/dio tuples and ignores their aggregate-only peaks bm/diom", () => {
      const s = coerceSystemStats({ b: [1, 2], bm: [3, 4], dio: [5, 6], diom: [7, 8] }) as Record<string, unknown>;
      expect(s.b).to.deep.equal([1, 2]);
      expect(s.dio).to.deep.equal([5, 6]);
      expect(s.bm).to.be.undefined;
      expect(s.diom).to.be.undefined;
    });

    it("coerces the per-interface map (ni) keeping only 4-number tuples", () => {
      const s = coerceSystemStats({
        ni: {
          eth0: [10, 20, 1000, 2000],
          bad: [1, 2, 3],
        },
      });
      expect(s.ni).to.deep.equal({ eth0: [10, 20, 1000, 2000] });
    });

    it("omits ni entirely when no interface yields a valid tuple", () => {
      const s = coerceSystemStats({ ni: { eth0: [1, 2] } });
      expect(s.ni).to.be.undefined;
    });

    it("coerces the extra-filesystem map (efs) including read/write speeds", () => {
      // FsStats carries four fields — total, used, read MB/s, write MB/s. All
      // four reach a state, so all four must survive coercion.
      const s = coerceSystemStats({
        efs: {
          "/data": { d: 1000, du: 400, r: 100.5, w: 50.25 },
          "/broken": { d: "bad", du: NaN, r: Infinity, w: null },
        },
      });
      expect(s.efs!["/data"]).to.deep.equal({ d: 1000, du: 400, r: 100.5, w: 50.25 });
      // A filesystem whose every field is unusable coerces to an empty entry
      // (kept as a member so the channel still exists), never to NaN values.
      expect(s.efs!["/broken"]).to.deep.equal({});
    });

    it("returns an empty FsStats entry for a non-object filesystem value", () => {
      const s = coerceSystemStats({ efs: { "/weird": "not an object" } });
      expect(s.efs!["/weird"]).to.deep.equal({});
    });

    it("coerces the v0.18.7 GPU fields pp (package power) and e (engines)", () => {
      const s = coerceSystemStats({
        g: { gpu0: { n: "Intel", u: 30, pp: 18.5, e: { render: 40, video: 5, bad: NaN } } },
      });
      expect(s.g!.gpu0.pp).to.equal(18.5);
      expect(s.g!.gpu0.e).to.deep.equal({ render: 40, video: 5 });
    });
  });

  // -----------------------------------------------------------------------
  // coerceSystemStatsRecord
  // -----------------------------------------------------------------------

  describe("ZFS pool entries that are not objects", () => {
    it("keeps the pool with empty metrics instead of dropping it", () => {
      // Total coercion, like the filesystem map: the pool exists on the Hub either way,
      // so a garbage entry yields "nothing readable", never a vanished channel.
      const s = coerceSystemStats({ z: { tank: "not an object", pool2: null, pool3: 42 } });
      expect(Object.keys(s.z ?? {})).to.deep.equal(["tank", "pool2", "pool3"]);
      expect(s.z!.tank).to.deep.equal({});
      expect(s.z!.pool2).to.deep.equal({});
      expect(s.z!.pool3).to.deep.equal({});
    });

    it("drops only the unreadable fields of an otherwise good pool", () => {
      const s = coerceSystemStats({ z: { tank: { d: 100, du: "nope", rb: NaN, h: 7 } } });
      expect(s.z!.tank).to.deep.equal({ d: 100 });
    });
  });

  describe("coerceSystemStatsRecord", () => {
    it("returns the record with coerced stats", () => {
      const rec = coerceSystemStatsRecord({
        id: "s1",
        system: "sys001",
        type: "1m",
        stats: { cpu: 45 },
        updated: "2026-01-01T12:00:00Z",
      });
      expect(rec).to.not.be.null;
      expect(rec!.system).to.equal("sys001");
      expect(rec!.stats.cpu).to.equal(45);
    });

    it("returns null when id is missing", () => {
      expect(coerceSystemStatsRecord({ system: "sys001", stats: {} })).to.be.null;
    });

    it("returns null when system reference is missing", () => {
      expect(coerceSystemStatsRecord({ id: "s1", stats: {} })).to.be.null;
    });

    it("defaults to empty stats for non-object stats field", () => {
      const rec = coerceSystemStatsRecord({
        id: "s1",
        system: "sys001",
        stats: "not an object",
      });
      expect(rec!.stats).to.deep.equal({});
    });

    it("returns null for non-object input", () => {
      expect(coerceSystemStatsRecord(null)).to.be.null;
      expect(coerceSystemStatsRecord("x")).to.be.null;
      expect(coerceSystemStatsRecord([])).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceSystemDetailsRecord (F2)
  // -----------------------------------------------------------------------

  describe("coerceSystemDetailsRecord", () => {
    it("coerces a full system_details record", () => {
      const rec = coerceSystemDetailsRecord({
        id: "d1",
        system: "sys001",
        hostname: "server1",
        os: 0,
        os_name: "Ubuntu 22.04",
        kernel: "6.5.0-1",
        cpu: "Intel i7-9700",
        arch: "x86_64",
        cores: 8,
        threads: 16,
        podman: true,
      });
      expect(rec).to.not.be.null;
      expect(rec!.system).to.equal("sys001");
      expect(rec!.details).to.deep.equal({
        hostname: "server1",
        os: 0,
        os_name: "Ubuntu 22.04",
        kernel: "6.5.0-1",
        cpu: "Intel i7-9700",
        arch: "x86_64",
        cores: 8,
        threads: 16,
        podman: true,
      });
    });

    it("returns null when the system reference is missing", () => {
      expect(coerceSystemDetailsRecord({ id: "d1", hostname: "x" })).to.be.null;
    });

    it("returns null for non-object input", () => {
      expect(coerceSystemDetailsRecord(null)).to.be.null;
      expect(coerceSystemDetailsRecord("x")).to.be.null;
      expect(coerceSystemDetailsRecord([])).to.be.null;
    });

    it("drops absent / wrong-typed fields rather than crashing", () => {
      const rec = coerceSystemDetailsRecord({
        system: "sys001",
        hostname: "",
        os: "not a number",
        cores: 4,
        podman: "yes",
      });
      expect(rec!.details).to.deep.equal({ cores: 4 });
    });

    it("keeps os=0 (Linux) rather than dropping a falsy enum value", () => {
      const rec = coerceSystemDetailsRecord({ system: "sys001", os: 0 });
      expect(rec!.details.os).to.equal(0);
    });
  });

  // -----------------------------------------------------------------------
  // shouldFetchSystemDetails (F2 cadence)
  // -----------------------------------------------------------------------

  describe("shouldFetchSystemDetails", () => {
    it("fetches on the first poll (nothing attempted yet)", () => {
      expect(shouldFetchSystemDetails(["a", "b"], new Set())).to.be.true;
    });

    it("does NOT refetch in steady state (all ids already attempted)", () => {
      expect(shouldFetchSystemDetails(["a", "b"], new Set(["a", "b"]))).to.be.false;
    });

    it("refetches once when a genuinely new system id appears", () => {
      expect(shouldFetchSystemDetails(["a", "b", "c"], new Set(["a", "b"]))).to.be.true;
    });

    it("does NOT refetch a details-less / 404 system that was already attempted", () => {
      // 'a' was attempted but never yielded a details row (empty result / older
      // Hub 404). It is in `attempted`, so it must not retrigger every poll.
      expect(shouldFetchSystemDetails(["a"], new Set(["a"]))).to.be.false;
    });

    it("returns false for an empty system list", () => {
      expect(shouldFetchSystemDetails([], new Set())).to.be.false;
    });
  });

  // -----------------------------------------------------------------------
  // coerceContainer
  // -----------------------------------------------------------------------

  describe("coerceContainer", () => {
    it("returns a fully-coerced container record", () => {
      const c = coerceContainer({
        id: "c1",
        system: "sys001",
        name: "nginx",
        status: "running",
        health: 2,
        cpu: 5,
        memory: 128,
        image: "nginx:latest",
      });
      expect(c).to.not.be.null;
      expect(c!.name).to.equal("nginx");
      expect(c!.cpu).to.equal(5);
      expect(c!.health).to.equal(2);
    });

    it("returns null when required fields are missing", () => {
      expect(coerceContainer({ system: "s", name: "n" })).to.be.null;
      expect(coerceContainer({ id: "c", name: "n" })).to.be.null;
      expect(coerceContainer({ id: "c", system: "s" })).to.be.null;
    });

    it("defaults numeric fields to 0 when missing or not finite", () => {
      const c = coerceContainer({
        id: "c1",
        system: "sys001",
        name: "nginx",
        health: NaN,
        cpu: "not a number",
      });
      expect(c!.health).to.equal(0);
      expect(c!.cpu).to.equal(0);
      expect(c!.memory).to.equal(0);
    });

    it("defaults status and image to fallback strings", () => {
      const c = coerceContainer({
        id: "c1",
        system: "sys001",
        name: "nginx",
      });
      expect(c!.status).to.equal("unknown");
      expect(c!.image).to.equal("");
    });

    it("carries the combined network throughput through (net, bytes/s)", () => {
      // v0.6.0: `net` feeds containers.<name>.network. Dropping it here would
      // silently remove that state on every Hub that provides the column.
      const c = coerceContainer({ id: "c1", system: "s", name: "nginx", net: 123456 });
      expect(c!.net).to.equal(123456);
    });

    it("carries the 0.20.0 update flag only when the Hub sends a boolean", () => {
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx", updatable: true })!.updatable).to.equal(true);
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx", updatable: false })!.updatable).to.equal(false);
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx" })!.updatable, "older Hub").to.be.undefined;
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx", updatable: 1 })!.updatable).to.be.undefined;
    });

    it("omits net entirely on an older Hub (absent or unusable)", () => {
      // Absent → no state at all, rather than a permanently-zero one.
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx" })!.net).to.be.undefined;
      expect(coerceContainer({ id: "c1", system: "s", name: "nginx", net: "bad" })!.net).to.be.undefined;
    });

    it("returns null for non-object input", () => {
      expect(coerceContainer(null)).to.be.null;
      expect(coerceContainer("x")).to.be.null;
      expect(coerceContainer([])).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coerceAuthResponse
  // -----------------------------------------------------------------------

  describe("coerceAuthResponse", () => {
    it("returns parsed auth response", () => {
      const auth = coerceAuthResponse({
        token: "abc123",
        record: { id: "u1", email: "a@b.com" },
      });
      expect(auth).to.not.be.null;
      expect(auth!.token).to.equal("abc123");
    });

    it("returns null when token is missing", () => {
      expect(coerceAuthResponse({ record: {} })).to.be.null;
    });

    it("returns null when token is empty string", () => {
      expect(coerceAuthResponse({ token: "", record: {} })).to.be.null;
    });

    it("returns null when token is not a string", () => {
      expect(coerceAuthResponse({ token: 42, record: {} })).to.be.null;
      expect(coerceAuthResponse({ token: null, record: {} })).to.be.null;
    });

    it("returns null for non-object input", () => {
      expect(coerceAuthResponse(null)).to.be.null;
      expect(coerceAuthResponse("string")).to.be.null;
      expect(coerceAuthResponse([])).to.be.null;
    });
  });

  // -----------------------------------------------------------------------
  // coercePocketBaseList
  // -----------------------------------------------------------------------

  describe("coercePocketBaseList", () => {
    it("coerces a valid list and filters null items", () => {
      const result = coercePocketBaseList(
        {
          page: 1,
          perPage: 50,
          totalItems: 3,
          totalPages: 1,
          items: [{ id: "a", name: "first" }, { id: "b", name: "second" }, { name: "missing-id" }],
        },
        coerceSystem,
      );
      expect(result.items).to.have.lengthOf(2);
      expect(result.items[0].id).to.equal("a");
      expect(result.items[1].id).to.equal("b");
    });

    it("returns empty list when items is not an array", () => {
      const result = coercePocketBaseList({ items: "not an array" }, coerceSystem);
      expect(result.items).to.deep.equal([]);
    });

    it("returns empty list for non-object input", () => {
      const result = coercePocketBaseList(null, coerceSystem);
      expect(result.items).to.deep.equal([]);
      expect(result.totalPages).to.equal(0);
    });

    it("returns empty list when items key is missing", () => {
      const result = coercePocketBaseList({ page: 1 }, coerceSystem);
      expect(result.items).to.deep.equal([]);
    });
  });

  // -----------------------------------------------------------------------
  // v0.19.0 — the URL the client uses, and the URL a log line may show
  // -----------------------------------------------------------------------

  describe("normalizeHubUrl / urlForLog / the stricter validateHubUrl", () => {
    it("trims and strips trailing slashes — the form validator and client share", () => {
      expect(normalizeHubUrl(" http://hub:8090/ ")).to.equal("http://hub:8090");
      expect(normalizeHubUrl("http://hub:8090//")).to.equal("http://hub:8090");
      expect(normalizeHubUrl(42)).to.equal("");
    });

    it("accepts a pasted trailing space (it is trimmed for the client too)", () => {
      expect(validateHubUrl("http://hub:8090 ")).to.equal(null);
    });

    it("refuses a query, a fragment and credentials in the URL, naming the reason", () => {
      expect(validateHubUrl("http://hub:8090/?x=1")).to.include("query");
      expect(validateHubUrl("http://hub:8090/?")).to.include("query");
      expect(validateHubUrl("http://hub:8090/#frag")).to.include("fragment");
      expect(validateHubUrl("http://user:pw@hub:8090")).to.include("user name or password");
    });

    it("keeps a path prefix behind a reverse proxy", () => {
      expect(validateHubUrl("https://proxy.lan/beszel/")).to.equal(null);
    });

    it("blanks credentials for the log and keeps everything else", () => {
      expect(urlForLog("http://user:secret@hub:8090/x")).to.equal("http://hub:8090/x");
      expect(urlForLog("http://hub:8090")).to.equal("http://hub:8090/");
      expect(urlForLog("not a url\nwith a break")).to.equal("not a url with a break");
      expect(urlForLog(undefined)).to.equal("undefined");
    });
  });

  describe("coercePocketBaseList — valid + totalItems (v0.19.0)", () => {
    it("marks a body without an items array as not a list", () => {
      expect(coercePocketBaseList({ page: 1 }, coerceSystem).valid).to.equal(false);
      expect(coercePocketBaseList({ items: "x" }, coerceSystem).valid).to.equal(false);
      expect(coercePocketBaseList([1, 2], coerceSystem).valid).to.equal(false);
      expect(coercePocketBaseList(null, coerceSystem).valid).to.equal(false);
    });

    it("reports the Hub's totalItems for a real list", () => {
      const l = coercePocketBaseList({ items: [], totalItems: 7, totalPages: 1 }, coerceSystem);
      expect(l.valid).to.equal(true);
      expect(l.totalItems).to.equal(7);
    });
  });

  // -----------------------------------------------------------------------
  // validateHubUrl (v0.5.0 S1)
  // -----------------------------------------------------------------------

  describe("validateHubUrl", () => {
    it("accepts http and https URLs", () => {
      expect(validateHubUrl("http://localhost:8090")).to.be.null;
      expect(validateHubUrl("https://beszel.example.com")).to.be.null;
      expect(validateHubUrl("https://192.168.1.100:8090/")).to.be.null;
      // An IPv6 literal is a valid Hub address too (the client strips the brackets).
      expect(validateHubUrl("http://[fd00::1]:8090")).to.be.null;
    });

    it("rejects empty / non-string", () => {
      expect(validateHubUrl("")).to.equal("URL is empty");
      expect(validateHubUrl("   ")).to.equal("URL is empty");
      expect(validateHubUrl(null)).to.equal("URL is empty");
      expect(validateHubUrl(undefined)).to.equal("URL is empty");
      expect(validateHubUrl(42)).to.equal("URL is empty");
    });

    it("rejects non-http(s) protocols", () => {
      expect(validateHubUrl("ftp://server")).to.match(/protocol 'ftp:'/);
      expect(validateHubUrl("ws://server")).to.match(/protocol 'ws:'/);
      expect(validateHubUrl("file:///etc/passwd")).to.match(/protocol 'file:'/);
    });

    it("rejects malformed URLs", () => {
      expect(validateHubUrl("not a url")).to.equal("URL is malformed");
      expect(validateHubUrl("://nohost")).to.equal("URL is malformed");
    });
  });

  // -----------------------------------------------------------------------
  // coercePollInterval (v0.5.0 S1 + K15)
  // -----------------------------------------------------------------------

  describe("coercePollInterval", () => {
    it("returns the value when in range", () => {
      expect(coercePollInterval(60)).to.equal(60);
      expect(coercePollInterval(10)).to.equal(10);
      expect(coercePollInterval(300)).to.equal(300);
    });

    it("parses numeric strings", () => {
      expect(coercePollInterval("90")).to.equal(90);
      expect(coercePollInterval("60.7")).to.equal(60);
    });

    it("clamps below 10 to 10", () => {
      expect(coercePollInterval(5)).to.equal(10);
      expect(coercePollInterval(0)).to.equal(10);
      expect(coercePollInterval(-100)).to.equal(10);
    });

    it("clamps above 300 to 300 (K15)", () => {
      expect(coercePollInterval(500)).to.equal(300);
      expect(coercePollInterval(99999)).to.equal(300);
      expect(coercePollInterval("9999")).to.equal(300);
    });

    it("returns default 60 for non-finite / unparseable", () => {
      expect(coercePollInterval(NaN)).to.equal(60);
      expect(coercePollInterval(Infinity)).to.equal(60);
      expect(coercePollInterval(null)).to.equal(60);
      expect(coercePollInterval(undefined)).to.equal(60);
      expect(coercePollInterval("not a number")).to.equal(60);
      expect(coercePollInterval({})).to.equal(60);
    });
  });

  // -----------------------------------------------------------------------
  // coerceTimeoutMs (v0.5.0 S1)
  // -----------------------------------------------------------------------

  describe("coerceTimeoutMs", () => {
    it("converts seconds to ms", () => {
      expect(coerceTimeoutMs(15)).to.equal(15_000);
      expect(coerceTimeoutMs(5)).to.equal(5_000);
      expect(coerceTimeoutMs(120)).to.equal(120_000);
    });

    it("parses numeric strings", () => {
      expect(coerceTimeoutMs("30")).to.equal(30_000);
    });

    it("clamps below 5 to 5s", () => {
      expect(coerceTimeoutMs(1)).to.equal(5_000);
      expect(coerceTimeoutMs(-5)).to.equal(5_000);
    });

    it("clamps above 120 to 120s", () => {
      expect(coerceTimeoutMs(600)).to.equal(120_000);
      expect(coerceTimeoutMs(99999)).to.equal(120_000);
    });

    it("returns default 15s for non-finite / unparseable", () => {
      expect(coerceTimeoutMs(NaN)).to.equal(15_000);
      expect(coerceTimeoutMs(undefined)).to.equal(15_000);
      expect(coerceTimeoutMs("not a number")).to.equal(15_000);
    });
  });

  // -----------------------------------------------------------------------
  // sanitizeForLog (SEC-8)
  // -----------------------------------------------------------------------

  describe("sanitizeForLog (SEC-8)", () => {
    it("collapses CR/LF/Tab into a single space (no log forging)", () => {
      expect(sanitizeForLog("a\nb\r\nc\td")).to.equal("a b c d");
    });

    it("leaves normal names unchanged", () => {
      expect(sanitizeForLog("Core 0")).to.equal("Core 0");
      expect(sanitizeForLog("coretemp_package0")).to.equal("coretemp_package0");
    });

    it("caps an oversized name and marks the truncation", () => {
      const out = sanitizeForLog("x".repeat(5000));
      expect(out).to.have.lengthOf(201); // 200 chars + ellipsis
      expect(out.endsWith("…")).to.equal(true);
    });

    it("stringifies non-string input", () => {
      expect(sanitizeForLog(42)).to.equal("42");
      expect(sanitizeForLog(null)).to.equal("null");
    });
  });

  describe("sanitizeDisplayName (F4)", () => {
    it("collapses control chars and caps length like the log sanitizer (shared impl)", () => {
      expect(sanitizeDisplayName("wlan0\r\nfoo")).to.equal("wlan0 foo");
      const capped = sanitizeDisplayName("x".repeat(5000));
      expect(capped).to.have.lengthOf(201); // 200 chars + ellipsis
      expect(capped.endsWith("…")).to.equal(true);
    });

    it("leaves a normal display name unchanged", () => {
      expect(sanitizeDisplayName("NVIDIA RTX 4090")).to.equal("NVIDIA RTX 4090");
    });
  });
});

describe("detail collections (v0.17.0)", () => {
  describe("coerceZfsPoolDetail", () => {
    it("reads the raw flag (Beszel 0.20.0)", () => {
      const d = coerceZfsPoolDetail({
        id: "z",
        system: "s",
        name: "b:1c2d",
        raw: true,
        vdevs: [],
        datasets: [],
      });
      expect(d?.raw).to.equal(true);
    });

    it("a finished or canceled scrub without an error count had 0 errors; a running one is still unknown", () => {
      const at = (state: string): number | undefined =>
        coerceZfsPoolDetail({ id: "z", system: "s", name: "tank", scrub: { state } })?.scrubErrors;
      expect(at("FINISHED")).to.equal(0);
      expect(at("CANCELED")).to.equal(0);
      expect(at("SCANNING")).to.equal(undefined);
    });

    it("reads scrub, vdevs and datasets", () => {
      const d = coerceZfsPoolDetail({
        id: "z1",
        system: "s1",
        name: "tank",
        scrub: { state: "SCANNING", progress: "12.3% done", errors: 2 },
        vdevs: [{ name: "mirror-0", state: "DEGRADED", readErrs: 1, writeErrs: 2, checksumErrs: 3 }],
        datasets: [{ name: "tank/media", used: 10, avail: 20, mount: "/tank/media" }],
      });
      expect(d?.scrubState).to.equal("SCANNING");
      expect(d?.scrubProgress).to.equal("12.3% done");
      expect(d?.scrubErrors).to.equal(2);
      expect(d?.vdevs).to.deep.equal([
        { name: "mirror-0", state: "DEGRADED", readErrors: 1, writeErrors: 2, checksumErrors: 3 },
      ]);
      expect(d?.datasets).to.deep.equal([{ name: "tank/media", used: 10, avail: 20, mountpoint: "/tank/media" }]);
    });

    it("a pool without scrub, vdevs or datasets yields empty lists, not zeros", () => {
      // Every one of the three columns is `omitempty` in the Go struct — a pool that
      // never ran a scrub must not report "0 errors" as if it had.
      const d = coerceZfsPoolDetail({ id: "z1", system: "s1", name: "tank" });
      expect(d?.scrubState, "no invented scrub state").to.equal(undefined);
      expect(d?.scrubErrors, "no invented error count").to.equal(undefined);
      expect(d?.vdevs).to.deep.equal([]);
      expect(d?.datasets).to.deep.equal([]);
    });

    it("a scrub that reports no error count says nothing, not zero", () => {
      // `errors` is `omitempty` in the Go struct: a running scrub that has not counted
      // yet must not read as "0 errors found" — that is a result, and there is none.
      const d = coerceZfsPoolDetail({
        id: "z",
        system: "s",
        name: "t",
        scrub: { state: "SCANNING", progress: "1% done" },
      });
      expect(d?.scrubState).to.equal("SCANNING");
      expect(d?.scrubErrors, "no invented error count").to.equal(undefined);
    });

    it("a vdev without counters counts as zero — the columns are omitempty, not absent", () => {
      const d = coerceZfsPoolDetail({ id: "z", system: "s", name: "t", vdevs: [{ name: "sda" }] });
      expect(d?.vdevs[0]).to.deep.equal({ name: "sda", readErrors: 0, writeErrors: 0, checksumErrors: 0 });
    });

    it("drops nameless entries instead of creating a datapoint called undefined", () => {
      const d = coerceZfsPoolDetail({
        id: "z",
        system: "s",
        name: "t",
        vdevs: [{ state: "ONLINE" }, { name: "ok" }],
        datasets: ["nonsense", { name: "keep" }],
      });
      expect(d?.vdevs.map(v => v.name)).to.deep.equal(["ok"]);
      expect(d?.datasets.map(x => x.name)).to.deep.equal(["keep"]);
    });

    it("rejects a row without identity", () => {
      expect(coerceZfsPoolDetail({ system: "s", name: "t" })).to.equal(null);
      expect(coerceZfsPoolDetail("nonsense")).to.equal(null);
    });
  });

  describe("coerceSmartDevice", () => {
    it("reads every column smartctl filled in", () => {
      const d = coerceSmartDevice({
        id: "d1",
        system: "s1",
        name: "/dev/sda",
        state: "PASSED",
        model: "Samsung SSD 870",
        serial: "S1",
        firmware: "F1",
        type: "sat",
        temp: 34,
        capacity: 1000,
        hours: 5,
        cycles: 7,
      });
      expect(d).to.deep.equal({
        id: "d1",
        system: "s1",
        name: "/dev/sda",
        state: "PASSED",
        model: "Samsung SSD 870",
        serial: "S1",
        firmware: "F1",
        type: "sat",
        temperature: 34,
        capacity: 1000,
        hours: 5,
        cycles: 7,
      });
    });

    it("an EMPTY column is no column — a USB bridge without a serial gets no datapoint", () => {
      const d = coerceSmartDevice({ id: "d", system: "s", name: "x", serial: "", model: "M" });
      expect(d?.serial, "empty string must not become a datapoint").to.equal(undefined);
      expect(d?.model).to.equal("M");
    });

    it("the real row: every column present, 0 for what smartctl did not report", () => {
      // The Hub writes every column (system_smart.go) — this is the wire shape.
      const d = coerceSmartDevice({
        id: "d",
        system: "s",
        name: "/dev/sdc",
        state: "UNKNOWN",
        model: "",
        serial: "",
        firmware: "",
        type: "",
        temp: 0,
        capacity: 0,
        hours: 0,
        cycles: 0,
      });
      expect(d?.temperature, "0 °C is 'not reported'").to.equal(undefined);
      expect(d?.capacity, "0 bytes is 'not reported'").to.equal(undefined);
      expect(d?.hours, "0 hours is 'not reported' (eMMC, software RAID)").to.equal(undefined);
      expect(d?.cycles).to.equal(undefined);
      expect(d?.model).to.equal(undefined);
    });
  });

  describe("coerceNetworkMonitor / coerceMonitorProbeStat (Beszel 0.20.0)", () => {
    it("reads a measured row and turns the date column into epoch ms", () => {
      const m = coerceNetworkMonitor({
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
      });
      expect(m?.updated).to.equal(Date.parse("2026-09-25T06:33:36.012Z"));
      expect(m?.res).to.equal(360);
      expect(m?.enabled).to.equal(true);
    });

    it("reads the DNS server and the IP version, and neither when the Hub has none", () => {
      const row = { id: "x", system: "s", target: "h", protocol: "dns" };
      const m = coerceNetworkMonitor({ ...row, server: "8.8.8.8", ipVersion: 6 });
      expect(m?.server).to.equal("8.8.8.8");
      expect(m?.ipVersion).to.equal(6);
      const plain = coerceNetworkMonitor({ ...row, server: "", ipVersion: 0 });
      expect(plain).to.not.have.any.keys("server", "ipVersion");
    });

    it("reads the name given on the Hub, and none when it is empty", () => {
      const row = { id: "x", system: "s", target: "h", protocol: "icmp" };
      expect(coerceNetworkMonitor({ ...row, name: " Router " })?.name).to.equal("Router");
      expect(coerceNetworkMonitor({ ...row, name: "" })).to.not.have.any.keys("name");
      expect(coerceNetworkMonitor({ ...row, name: "  " })).to.not.have.any.keys("name");
    });

    it("a never-measured row has no updated, and a row without target or protocol is dropped", () => {
      const m = coerceNetworkMonitor({
        id: "x",
        system: "s",
        target: "h",
        protocol: "dns",
        updated: "",
        enabled: false,
      });
      expect(m?.updated).to.equal(undefined);
      expect(m?.loss1h).to.equal(0);
      expect(coerceNetworkMonitor({ id: "x", system: "s", target: "", protocol: "icmp" })).to.equal(null);
      expect(coerceNetworkMonitor({ id: "x", system: "s", target: "h" })).to.equal(null);
    });

    it("reads a probe minute — `created` is a number there", () => {
      expect(
        coerceMonitorProbeStat({ monitor: "m", total_count: 6, success_count: 5, created: 1790318016012 }),
      ).to.deep.equal({ monitor: "m", total: 6, success: 5, created: 1790318016012 });
      expect(coerceMonitorProbeStat({ monitor: "m", created: "2026-09-25" })).to.equal(null);
    });
  });

  describe("coerceSystemdService", () => {
    it("reads the whole row", () => {
      const u = coerceSystemdService({
        id: "u1",
        system: "s1",
        name: "ssh.service",
        state: 0,
        sub: 1,
        cpu: 0.5,
        cpuPeak: 2,
        memory: 100,
        memPeak: 200,
      });
      expect(u).to.deep.equal({
        id: "u1",
        system: "s1",
        name: "ssh.service",
        state: 0,
        sub: 1,
        cpu: 0.5,
        cpuPeak: 2,
        memory: 100,
        memPeak: 200,
      });
    });

    it("falls back to zero — the Hub writes every column of a batch in one insert", () => {
      const u = coerceSystemdService({ id: "u", system: "s", name: "x" });
      expect(u).to.deep.equal({
        id: "u",
        system: "s",
        name: "x",
        state: 0,
        sub: 0,
        cpu: 0,
        cpuPeak: 0,
        memory: 0,
        memPeak: 0,
      });
    });

    it("rejects a row without identity", () => {
      expect(coerceSystemdService({ system: "s" })).to.equal(null);
    });
  });
});

describe("record coercers refuse anything that is not an object", () => {
  it("returns null for null, a string, a number and an array", () => {
    for (const bad of [null, undefined, "x", 1, [1]]) {
      expect(coerceSmartDevice(bad), `smart ${String(bad)}`).to.be.null;
      expect(coerceSystemdService(bad), `unit ${String(bad)}`).to.be.null;
      expect(coerceNetworkMonitor(bad), `monitor ${String(bad)}`).to.be.null;
      expect(coerceMonitorProbeStat(bad), `probe ${String(bad)}`).to.be.null;
    }
  });

  it("a SMART row without id, system or name is dropped", () => {
    expect(coerceSmartDevice({ system: "s", name: "/dev/sda" })).to.be.null;
    expect(coerceSmartDevice({ id: "d", name: "/dev/sda" })).to.be.null;
    expect(coerceSmartDevice({ id: "d", system: "s" })).to.be.null;
  });
});
