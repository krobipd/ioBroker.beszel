import { tDesc, tName, tState, tText } from "./i18n";
import type { I18nKey } from "./i18n";
import type { AdapterConfig, BeszelSystem, SystemStats } from "./types";

/**
 * F2: the metric catalog + value-shaping layer, split out of StateManager so
 * the manager keeps only the ioBroker state I/O orchestration. Everything here
 * is pure (no adapter/log/DB) — the registry predicates take (system, stats)
 * as args and the factories/helpers close over nothing but each other.
 */

/**
 * Cast helper: ioBroker's `common.name` accepts string or translation object,
 * but the bundled `@types/iobroker` declarations vary by version, so we cast
 * once here and use `LocalizedName` everywhere.
 */
export type LocalizedName = ioBroker.StringOrTranslated;

/**
 * One toggled scalar metric. Shared by the create-path (`applyMetrics`) and
 * the cleanup-path (`cleanupMetrics`) so the toggle → state-id mapping has a
 * single source of truth (K1). `available` gates creation on data shape
 * (default: always); `extract` returns the value or null.
 */
export interface MetricDef {
  /** Config toggle that enables this metric. */
  toggle: keyof AdapterConfig;
  /** Channel segment the state lives under (e.g. "cpu"). */
  channel: ChannelKey;
  /** State id relative to the system (e.g. "cpu.usage"). */
  id: string;
  /** i18n key for the state's display name. */
  nameKey: I18nKey;
  /**
   * i18n key for the state's `common.desc` — one plain sentence explaining what the
   * value means. Every datapoint has one.
   */
  descKey: I18nKey;
  /** Which common shape to build. */
  kind: "percent" | "num" | "text" | "bool";
  /** Unit for numeric kinds. */
  unit?: string;
  /** common.role override (defaults per kind). */
  role?: string;
  /** `common.states` of a value that is one of a known set, resolved when the common is built. */
  states?: () => Record<string, string>;
  /** Gate state creation on data shape; default is always-available. */
  available?: (stats: SystemStats | undefined, system: BeszelSystem) => boolean;
  /**
   * The metric describes something the system may simply not have (sensors, a battery,
   * swap, a ZFS ARC — or a load average from an agent too old to report one). When
   * `available` says no, the datapoint is not "unknown" — it is meaningless for this
   * machine, so an existing state is REMOVED instead of being reset to null. Without the
   * flag, an existing state is reset to null (the H2b rule for fields that are only
   * transiently absent from a record).
   *
   * `"stats"`: the verdict needs a stats record — no record is "unknown" and the state
   * freezes with everything else; and it takes two consecutive polls, so a single odd
   * sample cannot churn the tree. `"system"`: the `systems` row itself carries the answer
   * (`info.*`), so a system that is down is judged too, and at once — that row is the
   * Hub's own bookkeeping, a field it lacks is not a dropped sample.
   */
  goneWhenAbsent?: "stats" | "system";
  /**
   * The value comes from the `systems` row's `info` (`"always"`), or from it when no stats
   * record is there (`"fallback"`). The Hub replaces `info` with an all-zero `Info{}` while
   * a system is `pending` and every time a `paused` one is updated (`system_manager.go`,
   * measured on a 0.20.0 Hub: `{"u":0,"v":"","la":[0,0,0],…}`) — so for those two states
   * such a def is frozen: its datapoint keeps the last value and is neither written nor
   * removed.
   */
  readsInfo?: "always" | "fallback";
  /** Pull the state value from a system and its stats. */
  extract: (system: BeszelSystem, stats: SystemStats | undefined) => ioBroker.StateValue;
}

/**
 * `common.states` of `info.status`: the Hub's four values.
 * One definition — the update path and the refresh at the start both write it, so the enum
 * can never drift between them.
 *
 * A FUNCTION, not a constant: the KEYS are the technical values written into the state,
 * the VALUES are labels the admin shows. Those follow the system language via
 * {@link tState} — and they must stay plain strings, because the admin renders a
 * `common.states` value directly as a React child (a translation object there takes the
 * whole GUI down with React error #31; `@iobroker/types` types the field accordingly).
 */
export function systemStatusStates(): Record<string, string> {
  return {
    up: tState("stateUp"),
    down: tState("stateDown"),
    paused: tState("statePaused"),
    pending: tState("statePending"),
  };
}

/**
 * `common.states` hint of `zfs.<pool>.health`: the health words Beszel forwards for a
 * storage pool — ZFS's own (on Linux from the kstat `state`, elsewhere from
 * `zpool list -H -o health`) and, since Beszel 0.20.0, btrfs's `ONLINE`/`DEGRADED`/`UNKNOWN`
 * (`agent/btrfs/btrfs_linux.go`). A hint for the UI, not a filter — a word from a newer
 * release still lands in the state unchanged. Keys stay the uppercase words, labels follow
 * the system language (see {@link systemStatusStates}).
 */
export function zfsHealthStates(): Record<string, string> {
  return {
    ONLINE: tState("zfsOnline"),
    DEGRADED: tState("zfsDegraded"),
    FAULTED: tState("zfsFaulted"),
    OFFLINE: tState("zfsOffline"),
    REMOVED: tState("zfsRemoved"),
    UNAVAIL: tState("zfsUnavailable"),
    SUSPENDED: tState("zfsSuspended"),
    UNKNOWN: tState("zfsUnknown"),
  };
}

/**
 * `common.states` hint of a pool member (`zfs.<pool>.vdevs.<vdev>.state`): the pool words
 * plus btrfs's `MISSING` for a device that dropped out (Beszel 0.20.0, `btrfs_linux.go`).
 */
export function vdevStates(): Record<string, string> {
  return { ...zfsHealthStates(), MISSING: tState("vdevMissing") };
}

/** `common.states` hint of a network monitor's protocol — the four probes Beszel 0.20.0 runs. */
export function monitorProtocolStates(): Record<string, string> {
  return { icmp: tState("protoIcmp"), tcp: tState("protoTcp"), http: tState("protoHttp"), dns: tState("protoDns") };
}

/** `common.states` hint of `zfs.<pool>.pool_type` — the storage stack behind the pool. */
export function poolTypeStates(): Record<string, string> {
  return { zfs: tState("poolZfs"), btrfs: tState("poolBtrfs") };
}

/**
 * `common.states` hint of `smart.<drive>.interface`: the smartctl device types of the three
 * protocols Beszel reads (`agent/smart_parse.go`) and the two it reads itself
 * (`agent/emmc_linux.go`, `agent/mdraid_linux.go`). A drive behind a USB bridge or a RAID
 * controller reports more types (`usbjmicron`, `megaraid,0`): they land unchanged.
 */
export function driveInterfaceStates(): Record<string, string> {
  return {
    sat: tState("driveSat"),
    ata: tState("driveSat"),
    scsi: tState("driveScsi"),
    nvme: tState("driveNvme"),
    emmc: tState("driveEmmc"),
    mdraid: tState("driveMdraid"),
  };
}

/**
 * `common.states` hint of `info.arch`: what the kernel calls the processors Beszel ships an
 * agent for (`.goreleaser.yml`), plus Go's own names — the agent falls back to those
 * (`agent/system.go`). Another word lands unchanged.
 */
export function archStates(): Record<string, string> {
  return {
    x86_64: tState("archX64"),
    amd64: tState("archX64"),
    i386: tState("archX86"),
    i686: tState("archX86"),
    aarch64: tState("archArm64"),
    arm64: tState("archArm64"),
    armv5tel: tState("archArm32"),
    armv6l: tState("archArm32"),
    armv7l: tState("archArm32"),
    armv8l: tState("archArm32"),
    arm: tState("archArm32"),
    riscv64: tState("archRiscv64"),
    ppc64le: tState("archPpc64"),
    mips: tState("archMips"),
    mips64: tState("archMips"),
    mipsle: tState("archMips"),
  };
}

/**
 * Container health as Beszel reports it: `health` is an INDEX into this list
 * (0=none, 1=starting, 2=healthy, 3=unhealthy). The adapter turns the index into the
 * word, so unlike the Hub's system status or zpool's health this value set is the
 * ADAPTER's own — which is why it also ships as a `common.states` hint.
 */
export const CONTAINER_HEALTH_LABELS = ["none", "starting", "healthy", "unhealthy"] as const;

/** Written when the Hub sends an index outside {@link CONTAINER_HEALTH_LABELS}. */
export const CONTAINER_HEALTH_UNKNOWN = "unknown";

/**
 * `common.states` of `containers.<name>.health` — the four Docker/Podman words plus
 * {@link CONTAINER_HEALTH_UNKNOWN}. Labels follow the system language.
 */
export function containerHealthStates(): Record<string, string> {
  return {
    none: tState("healthNone"),
    starting: tState("healthStarting"),
    healthy: tState("healthHealthy"),
    unhealthy: tState("healthUnhealthy"),
    [CONTAINER_HEALTH_UNKNOWN]: tState("healthUnknown"),
  };
}

/**
 * Map a Hub health INDEX to its word. Floors the index first — API drift could send a
 * float (e.g. 2.5), which a bare lookup resolves to `undefined`.
 *
 * @param index Raw `health` column of the container record.
 */
export function containerHealthLabel(index: number): string {
  return CONTAINER_HEALTH_LABELS[Math.floor(index)] ?? CONTAINER_HEALTH_UNKNOWN;
}

/**
 * Scrub words the agent reads out of `zpool status` (`internal/entities/zfs`). `NONE` never
 * reaches the Hub — the agent drops a scrub record in that state (`agent/storage_pool.go`),
 * and the adapter then creates no scrub datapoints at all. The KEYS are the words — that is
 * what lands in the state; only the labels follow the system language.
 */
export function scrubStates(): Record<string, string> {
  return {
    SCANNING: tState("scrubScanning"),
    FINISHED: tState("scrubFinished"),
    CANCELED: tState("scrubCanceled"),
  };
}

/**
 * `common.states` of a SMART device's overall verdict: smartctl's PASSED / FAILED, UNKNOWN
 * when there is no verdict (`agent/smart.go`), and WARNING from the eMMC wear and mdraid
 * readings (`agent/emmc_common.go`, `agent/mdraid_linux.go`).
 */
export function smartStates(): Record<string, string> {
  return {
    PASSED: tState("smartPassed"),
    WARNING: tState("smartWarning"),
    FAILED: tState("smartFailed"),
    UNKNOWN: tState("smartUnknown"),
  };
}

/**
 * systemd unit states in the hub's order (`internal/entities/systemd`: 0 active,
 * 1 inactive, 2 failed, 3 activating, 4 deactivating, 5 reloading).
 */
export const SERVICE_STATE_LABELS = [
  "active",
  "inactive",
  "failed",
  "activating",
  "deactivating",
  "reloading",
] as const;

/** systemd sub-states in the hub's order (0 dead, 1 running, 2 exited, 3 failed, 4 unknown). */
export const SERVICE_SUB_LABELS = ["dead", "running", "exited", "failed", "unknown"] as const;

/** Written when the Hub sends an index outside the two label lists. */
export const SERVICE_UNKNOWN = "unknown";

/** `common.states` of `services.<unit>.state`. */
export function serviceStates(): Record<string, string> {
  return {
    active: tState("svcActive"),
    inactive: tState("svcInactive"),
    failed: tState("svcFailed"),
    activating: tState("svcActivating"),
    deactivating: tState("svcDeactivating"),
    reloading: tState("svcReloading"),
    [SERVICE_UNKNOWN]: tState("subUnknown"),
  };
}

/** `common.states` of `services.<unit>.sub_state`. */
export function serviceSubStates(): Record<string, string> {
  return {
    dead: tState("subDead"),
    running: tState("subRunning"),
    exited: tState("subExited"),
    failed: tState("subFailed"),
    unknown: tState("subUnknown"),
  };
}

/**
 * Index → systemd state word. Floors like {@link containerHealthLabel}: the column is a
 * number in the schema and nothing forbids a fractional value reaching it.
 *
 * @param index State index as the Hub stores it
 */
export function serviceStateLabel(index: number): string {
  return SERVICE_STATE_LABELS[Math.floor(index)] ?? SERVICE_UNKNOWN;
}

/**
 * Index → systemd sub-state word.
 *
 * @param index Sub-state index as the Hub stores it
 */
export function serviceSubLabel(index: number): string {
  return SERVICE_SUB_LABELS[Math.floor(index)] ?? SERVICE_UNKNOWN;
}

/**
 * StateCommon of a container's health word (string, role `info.status`, states hint).
 *
 * @param member What the name carries: the container, or the pool.
 */
export function containerHealthCommon(member = ""): ioBroker.StateCommon {
  return {
    ...textCommon(tName("containerHealth", member), "info.status", tDesc("descContainerHealth")),
    states: containerHealthStates(),
  };
}

/**
 * StateCommon of a ZFS pool's health word (string, role `info.status`, states hint).
 *
 * @param member What the name carries: the container, or the pool.
 */
export function zfsHealthCommon(member = ""): ioBroker.StateCommon {
  return {
    ...textCommon(tName("zfsHealth", member), "info.status", tDesc("descZfsHealth")),
    states: zfsHealthStates(),
  };
}

/**
 * Beszel battery charge-state value that means "actively charging"
 * (agent/battery/battery.go enum: 0=unknown 1=empty 2=full 3=charging
 * 4=discharging 5=idle). Used to map `bat[1]` to the `charging` boolean.
 */
export const BATTERY_STATE_CHARGING = 3;

/**
 * N7: i18n key for every channel — the scalar metric channels (driven by
 * `metricDefs().channel` in applyMetrics) and the dynamic-group parents /
 * sub-channels ensured in updateDynamicStats. Single source so a channel's
 * display name is never spelled inline in two places.
 */
export const CHANNEL_NAME_KEY = {
  info: "channelInfo",
  cpu: "channelCpu",
  memory: "channelMemory",
  disk: "channelDisk",
  network: "channelNetwork",
  temperature: "channelTemperature",
  battery: "channelBattery",
  fans: "channelFans",
  zfs: "channelZfs",
  // dynamic-group parents + sub-channels
  cores: "channelCores",
  sensors: "channelSensors",
  batteries: "channelBatteries",
  interfaces: "channelInterfaces",
  gpu: "channelGpu",
  engines: "channelEngines",
  filesystems: "channelFilesystems",
  containers: "channelContainers",
  // v0.17.0: the three detail collections (zfs_pools / smart_devices / systemd_services)
  vdevs: "zfsVdevs",
  datasets: "zfsDatasets",
  smart: "smart",
  services: "services",
  // v0.19.0: network monitors (Beszel 0.20.0)
  monitors: "channelMonitors",
} as const satisfies Record<string, I18nKey>;

/** Last path segment of a channel the ADAPTER names (i.e. a key of {@link CHANNEL_NAME_KEY}). */
export type ChannelKey = keyof typeof CHANNEL_NAME_KEY;

/**
 * v0.7.2: dynamic-group toggles that write into a scalar channel without
 * appearing in `metricDefs` (their states fan out per item in
 * `updateDynamicStats`). Merged into the derived per-channel toggle sets
 * when `cleanupMetrics` decides whether a channel is completely empty.
 * Exported for unit-tests via the class (invariant lock against jsonConfig).
 */
export const DYNAMIC_CHANNEL_TOGGLES: Record<string, (keyof AdapterConfig)[]> = {
  cpu: ["metrics_cpuCores"],
  network: ["metrics_networkInterfaces"],
  temperature: ["metrics_temperatureDetails"],
  // v0.11.0: the fans channel holds ONLY the dynamic per-fan states — this
  // entry is what makes cleanupMetrics delete the channel when the toggle is off.
  fans: ["metrics_fans"],
  // v0.15.0: same shape for the ZFS pools channel (only dynamic per-pool channels).
  zfs: ["metrics_zfs"],
  // v0.16.0: gpu / filesystems / containers are the same shape again — top-level
  // channels holding nothing but their dynamic children. They used to be three
  // hand-written `if` branches in cleanupMetrics next to this table, i.e. two
  // mechanisms for one job; a seventh dynamic channel would have needed a fourth.
  gpu: ["metrics_gpu"],
  filesystems: ["metrics_extraFs"],
  containers: ["metrics_containers"],
  // v0.17.0: two more channels that hold nothing but their dynamic children.
  smart: ["metrics_smart"],
  services: ["metrics_servicesDetails"],
  // v0.19.0: network monitors — a channel of nothing but its dynamic children again.
  monitors: ["metrics_networkMonitors"],
};

/**
 * v0.16.0: dynamic SUB-channels (`<channel>.<sub>` below a system) and the single toggle
 * each one depends on. Same job as {@link DYNAMIC_CHANNEL_TOGGLES} one level down, and the
 * replacement for the hand-written branches that used to delete them. `battery.batteries`
 * is deliberately absent: it has no toggle of its own and disappears with the recursive
 * delete of `battery`.
 */
export const DYNAMIC_SUBCHANNEL_TOGGLES: Record<string, keyof AdapterConfig> = {
  "cpu.cores": "metrics_cpuCores",
  "network.interfaces": "metrics_networkInterfaces",
  "temperature.sensors": "metrics_temperatureDetails",
};

/**
 * v0.6.0: each detail toggle depends on its category's base toggle — when
 * the category is off, the detail is off too. This mirrors the admin grey-out
 * (`disabled` in jsonConfig) in the DATA logic, so a sub-metric never creates
 * states while its category is disabled (krobi: a category that is off takes its
 * sub-categories with it). Must stay in sync with the `disabled` conditions in
 * admin/jsonConfig.json. Every non-base metric in a category gates on the
 * category's base/usage metric — including the default-on co-metrics `loadAvg`
 * (→ CPU) and `diskSpeed` (→ Disk): krobi wants a category to switch off
 * completely, with no odd one out. The System category has no single base: uptime,
 * system info and services stand alone, only the systemd unit details hang on the
 * services metric. Groups without a detail level (fans, battery, containers, SMART,
 * network monitors) are single switches.
 */
export const METRIC_DEPENDENCIES = {
  metrics_loadAvg: "metrics_cpu",
  metrics_cpuBreakdown: "metrics_cpu",
  metrics_cpuCores: "metrics_cpu",
  metrics_memoryDetails: "metrics_memory",
  metrics_swap: "metrics_memory",
  metrics_diskSpeed: "metrics_disk",
  metrics_extraFs: "metrics_disk",
  metrics_diskIo: "metrics_disk",
  metrics_networkInterfaces: "metrics_network",
  metrics_temperatureDetails: "metrics_temperature",
  metrics_gpuDetails: "metrics_gpu",
  // v0.17.0: the ZFS detail collection extends the ZFS group, the systemd unit
  // detail extends the services metric. `metrics_smart` has no base — SMART is its
  // own agent source, like fans and the ZFS group itself.
  metrics_zfsDetails: "metrics_zfs",
  metrics_servicesDetails: "metrics_services",
} satisfies Partial<Record<keyof AdapterConfig, keyof AdapterConfig>>;

/**
 * Build a percentage StateCommon (0–100, unit %, read-only).
 *
 * @param name Localized state name.
 * @param role common.role (default "value"; e.g. "value.battery").
 * @param desc Localized one-sentence explanation, omitted when there is nothing to explain.
 */
export function percentCommon(name: LocalizedName, role = "value", desc?: LocalizedName): ioBroker.StateCommon {
  return {
    name,
    ...(desc ? { desc } : {}),
    type: "number",
    role,
    unit: "%",
    min: 0,
    max: 100,
    read: true,
    write: false,
  };
}

/**
 * Build a numeric StateCommon (read-only).
 *
 * @param name Localized state name.
 * @param unit Optional unit label (e.g. "MB/s").
 * @param role common.role (default "value").
 * @param desc Localized one-sentence explanation, omitted when there is nothing to explain.
 */
export function numCommon(
  name: LocalizedName,
  unit?: string,
  role = "value",
  desc?: LocalizedName,
): ioBroker.StateCommon {
  return {
    name,
    ...(desc ? { desc } : {}),
    type: "number",
    role,
    // A count has no unit — the field is left out rather than set to "".
    ...(unit ? { unit } : {}),
    read: true,
    write: false,
  };
}

/**
 * Build a string StateCommon (read-only).
 *
 * @param name Localized state name.
 * @param role common.role (default "text").
 * @param desc Localized one-sentence explanation, omitted when there is nothing to explain.
 */
export function textCommon(name: LocalizedName, role = "text", desc?: LocalizedName): ioBroker.StateCommon {
  return {
    name,
    ...(desc ? { desc } : {}),
    type: "string",
    role,
    read: true,
    write: false,
  };
}

/**
 * Build a boolean StateCommon (read-only).
 *
 * @param name Localized state name.
 * @param role common.role (default "indicator").
 * @param desc Localized one-sentence explanation, omitted when there is nothing to explain.
 */
export function boolCommon(name: LocalizedName, role = "indicator", desc?: LocalizedName): ioBroker.StateCommon {
  return {
    name,
    ...(desc ? { desc } : {}),
    type: "boolean",
    role,
    read: true,
    write: false,
  };
}

// -------------------------------------------------------------------------
// Computation helpers
// -------------------------------------------------------------------------

/**
 * F7: average of the three hottest sensor readings, or null when none.
 *
 * @param temps Sensor → °C map, or undefined.
 */
export function computeTopAvgTemp(temps: Record<string, number> | undefined): number | null {
  const values = finiteTempValues(temps);
  if (!values) {
    return null;
  }
  values.sort((a, b) => b - a);
  const top3 = values.slice(0, 3);
  return round1(top3.reduce((sum, v) => sum + v, 0) / top3.length);
}

/**
 * F7: hottest single sensor — the actionable "is anything overheating" value
 * (vs. the top-3 average). Returns null when there are no finite readings.
 *
 * @param temps Sensor → °C map, or undefined.
 */
export function computeMaxTemp(temps: Record<string, number> | undefined): number | null {
  const values = finiteTempValues(temps);
  if (!values) {
    return null;
  }
  // INFO: reduce, not Math.max(...values) — a hostile Hub could send a huge
  // sensor map and blow V8's argument-count limit (RangeError). computeTopAvgTemp
  // already avoided the spread.
  return round1(values.reduce((max, v) => (v > max ? v : max), -Infinity));
}

/**
 * D1: finite sensor readings shared by the temperature computations, or null when none.
 *
 * @param temps Sensor → °C map, or undefined.
 */
export function finiteTempValues(temps: Record<string, number> | undefined): number[] | null {
  if (!temps) {
    return null;
  }
  const values = Object.values(temps).filter(v => typeof v === "number" && isFinite(v));
  return values.length > 0 ? values : null;
}

/**
 * D1: round to one decimal place.
 *
 * @param x Value to round.
 */
export function round1(x: number): number {
  return Math.round(x * 10) / 10;
}

/**
 * SM8: used/total as a whole percent clamped to [0, 100] — transient `used > total`
 * (data drift between separate polls) must not push more than 100 % into a state.
 * null when either side is missing or the total is 0. Shared by the filesystem and
 * ZFS pool groups.
 *
 * @param total Capacity (GB), or null.
 * @param used Allocated (GB), or null.
 */
export function usedPercent(total: number | null, used: number | null): number | null {
  return total !== null && used !== null && total > 0
    ? Math.min(100, Math.max(0, Math.round((used / total) * 100)))
    : null;
}

/**
 * INFO: clamp a percentage to [0, 100], defense-in-depth against a Hub that
 * reports a transiently out-of-range value (mirrors the computed FS percent,
 * SM8). Null passes through so absent data stays null.
 *
 * @param v Percentage value, or null.
 */
export function clampPercent(v: number | null): number | null {
  return v === null ? null : Math.min(100, Math.max(0, v));
}

/**
 * N7: resolve a channel's translated display name from CHANNEL_NAME_KEY.
 *
 * The parameter is the CHANNEL KEY TYPE, not a bare string: an unmapped segment used to
 * hand `undefined` to adapter-core, which answers `{ en: undefined }` without a word in
 * the log — and the fleet's i18n gate cannot see it because the key is computed, not
 * literal. Now that is a compile error. The refresh walk, which starts from runtime ids,
 * resolves them through {@link DYNAMIC_CHANNEL_PATTERNS} instead.
 *
 * @param ch Channel key (e.g. "cpu", "cores", "containers").
 */
export function channelName(ch: ChannelKey): ReturnType<typeof tName> {
  return tName(CHANNEL_NAME_KEY[ch]);
}

/**
 * US7: bytes → MiB, 3-decimal, null-safe. Per-interface network speeds arrive
 * as raw bytes (`ni` = [4]uint64) while the aggregate network.sent/recv is
 * MiB-based MB/s (the Hub does `NetworkSent * 1024 * 1024`, v0.18.7
 * system.go). Normalizing here keeps a dashboard's per-interface and
 * aggregate rows on the same scale.
 *
 * @param v Raw byte value, or undefined.
 */
export function bytesToMib(v: number | undefined): number | null {
  return typeof v === "number" ? Math.round((v / (1024 * 1024)) * 1000) / 1000 : null;
}

/**
 * US7: bytes → GiB, 3-decimal, null-safe. For the per-interface cumulative
 * transfer totals, matching the MiB convention above.
 *
 * @param v Raw byte value, or undefined.
 */
export function bytesToGib(v: number | undefined): number | null {
  return typeof v === "number" ? Math.round((v / (1024 * 1024 * 1024)) * 1000) / 1000 : null;
}

/**
 * Read or write rate of an extra filesystem in MiB/s. The byte rate is the canonical field: a
 * Hub >= 0.21.1 zeroes the old MB/s one. Only when the byte rate says nothing (absent or 0) does
 * the old field count — an agent older than the byte rates behind an older Hub fills just that.
 *
 * @param bytes Byte rate (`rb`/`wb`).
 * @param mb Deprecated MB/s rate (`r`/`w`).
 */
export function fsRate(bytes: number | undefined, mb: number | undefined): number | null {
  return bytes ? bytesToMib(bytes) : (mb ?? bytesToMib(bytes));
}

/** Memory and swap of one record in GiB, whichever generation of fields the Hub sent. */
export interface MemoryGib {
  /** RAM total */
  total: number | null;
  /** RAM used */
  used: number | null;
  /** Buffers + cache */
  cache: number | null;
  /** ZFS ARC */
  arc: number | null;
  /** Swap total */
  swapTotal: number | null;
  /** Swap used */
  swapUsed: number | null;
}

/**
 * Memory and swap in GiB: the byte fields of Beszel >= 0.21.1 where the Hub sent them, else the
 * deprecated GB fields. RAM and swap are judged apart — `swap` is absent on a host without swap.
 *
 * @param st Stats of the record, if any.
 */
export function memoryGib(st: SystemStats | undefined): MemoryGib {
  const mem = st?.mem && st.mem[0] > 0 ? st.mem : undefined;
  const swap = st?.swap && st.swap[0] > 0 ? st.swap : undefined;
  return {
    total: mem ? bytesToGib(mem[0]) : (st?.m ?? null),
    used: mem ? bytesToGib(mem[1]) : (st?.mu ?? null),
    cache: mem ? bytesToGib(mem[2]) : (st?.mb ?? null),
    arc: mem ? bytesToGib(mem[3]) : (st?.mz ?? null),
    swapTotal: swap ? bytesToGib(swap[0]) : (st?.s ?? null),
    swapUsed: swap ? bytesToGib(swap[1]) : (st?.su ?? null),
  };
}

/** The platforms Beszel knows, by the number it sends (`internal/entities/system/system.go`, 0.22.0). */
const OS_NAMES = ["Linux", "macOS", "Windows", "FreeBSD", "OpenBSD"] as const;

/**
 * F2: the platform of a system by its name.
 *
 * @param os Platform number from system_details.
 */
export function osLabel(os: number | undefined): string | null {
  return os == null ? null : (OS_NAMES[os] ?? `Unknown (${os})`);
}

/** `common.states` hint of `info.os`. */
export function osStates(): Record<string, string> {
  return Object.fromEntries(OS_NAMES.map(name => [name, tText("osSystem", name)]));
}

/**
 * Build the StateCommon for a metric definition via the existing factories.
 *
 * @param def Metric definition (kind/unit/role/nameKey) to build the common from.
 */
export function commonFor(def: MetricDef): ioBroker.StateCommon {
  const name = tName(def.nameKey);
  const desc = tDesc(def.descKey);
  switch (def.kind) {
    case "percent":
      return percentCommon(name, def.role, desc);
    case "text":
      return { ...textCommon(name, def.role ?? "text", desc), ...(def.states ? { states: def.states() } : {}) };
    case "bool":
      return boolCommon(name, def.role ?? "indicator", desc);
    default:
      return numCommon(name, def.unit, def.role ?? "value", desc);
  }
}

// -------------------------------------------------------------------------
// Dynamic-group leaves (v0.16.0)
//
// The counterpart of the scalar registry (K1) for the datapoints inside the
// dynamic groups whose name and description the ADAPTER owns. Both paths read
// THIS table: `updateDynamicStats` when it creates a leaf with a value, and
// `refreshDynamicObjects` when it brings a system without a reading up to date.
//
// Before v0.16.0 the refresh path carried its own copy of all 29 `common`
// expressions, kept in step with the creation code by nothing but an invariant
// test that checked COVERAGE (does every leaf have an entry) and not EQUALITY
// (does the entry build the same common). A changed unit or role on one side
// alone would have passed every gate, and the effect — a wrong common on
// exactly the systems that are offline right now — is visible only on the live
// tree. Hub-named leaves (sensor / fan / battery / GPU-engine) are deliberately
// absent: their name is the device's own and cannot be rebuilt without data.
// -------------------------------------------------------------------------

/**
 * The `common` of every adapter-named leaf inside a dynamic group, by id. Each name carries
 * the member it belongs to ("Container nginx: CPU Usage"): no two datapoints of one system
 * share a name.
 *
 * Exported so a test can replace one entry and prove that BOTH paths go through
 * {@link leafCommon} — the fleet lesson being that a table can be complete while a
 * caller quietly stopped reading it, with gate, linter and type check all green.
 */
export const LEAF_COMMONS = {
  /** @param arg Core index, from the id (`core7`) or the creation loop. */
  cpuCore: (arg?: string) => percentCommon(tName("cpuCore", Number(arg ?? 0)), "value", tDesc("descCpuCore")),
  ifaceUp: (member = "") => numCommon(tName("ifaceUp", member), "MB/s", "value", tDesc("descIfaceSpeed")),
  ifaceDown: (member = "") => numCommon(tName("ifaceDown", member), "MB/s", "value", tDesc("descIfaceSpeed")),
  ifaceTotalUp: (member = "") => numCommon(tName("ifaceTotalUp", member), "GB", "value", tDesc("descIfaceTotal")),
  ifaceTotalDown: (member = "") => numCommon(tName("ifaceTotalDown", member), "GB", "value", tDesc("descIfaceTotal")),
  gpuUsage: (member = "") => percentCommon(tName("gpuUsage", member), "value", tDesc("descGpuUsage")),
  gpuMemoryUsed: (member = "") => numCommon(tName("gpuMemoryUsed", member), "MB", "value", tDesc("descGpuMemoryUsed")),
  gpuMemoryTotal: (member = "") =>
    numCommon(tName("gpuMemoryTotal", member), "MB", "value", tDesc("descGpuMemoryTotal")),
  gpuPower: (member = "") => numCommon(tName("gpuPower", member), "W", "value.power", tDesc("descGpuPower")),
  gpuPowerPackage: (member = "") =>
    numCommon(tName("gpuPowerPackage", member), "W", "value.power", tDesc("descGpuPowerPackage")),
  fsDiskPercent: (member = "") => percentCommon(tName("fsDiskPercent", member), "value", tDesc("descExtraFs")),
  fsDiskUsed: (member = "") => numCommon(tName("fsDiskUsed", member), "GB", "value", tDesc("descExtraFs")),
  fsDiskTotal: (member = "") => numCommon(tName("fsDiskTotal", member), "GB", "value", tDesc("descExtraFs")),
  fsReadSpeed: (member = "") => numCommon(tName("fsReadSpeed", member), "MB/s", "value", tDesc("descExtraFs")),
  fsWriteSpeed: (member = "") => numCommon(tName("fsWriteSpeed", member), "MB/s", "value", tDesc("descExtraFs")),
  fsTotalRead: (member = "") => numCommon(tName("fsTotalRead", member), "GB", "value", tDesc("descDiskTotalIo")),
  fsTotalWrite: (member = "") => numCommon(tName("fsTotalWrite", member), "GB", "value", tDesc("descDiskTotalIo")),
  zfsDiskPercent: (member = "") => percentCommon(tName("zfsDiskPercent", member), "value", tDesc("descPool")),
  zfsDiskUsed: (member = "") => numCommon(tName("zfsDiskUsed", member), "GB", "value", tDesc("descPool")),
  zfsDiskTotal: (member = "") => numCommon(tName("zfsDiskTotal", member), "GB", "value", tDesc("descPool")),
  zfsReadSpeed: (member = "") => numCommon(tName("zfsReadSpeed", member), "MB/s", "value", tDesc("descPool")),
  zfsWriteSpeed: (member = "") => numCommon(tName("zfsWriteSpeed", member), "MB/s", "value", tDesc("descPool")),
  zfsHealth: (member = "") => zfsHealthCommon(member),
  // Beszel 0.20.0 — btrfs pools run through the same `z` map
  zfsPoolType: (member = "") => ({
    ...textCommon(tName("zfsPoolType", member), "text", tDesc("descPoolType")),
    states: poolTypeStates(),
  }),
  zfsRaw: (member = "") => boolCommon(tName("zfsRaw", member), "indicator", tDesc("descZfsRaw")),
  containerStatus: (member = "") => textCommon(tName("containerStatus", member), "text", tDesc("descContainerStatus")),
  containerHealth: (member = "") => containerHealthCommon(member),
  containerCpu: (member = "") => percentCommon(tName("containerCpu", member), "value", tDesc("descCpuShareOfHost")),
  containerMemory: (member = "") =>
    numCommon(tName("containerMemory", member), "MB", "value", tDesc("descContainerMemory")),
  containerImage: (member = "") => textCommon(tName("containerImage", member), "text", tDesc("descContainerImage")),
  containerNetwork: (member = "") =>
    numCommon(tName("containerNetwork", member), "B/s", "value", tDesc("descContainerNetwork")),
  containerUpdate: (member = "") =>
    boolCommon(tName("containerUpdate", member), "indicator", tDesc("descContainerUpdate")),
  // v0.17.0 — ZFS pool details (`zfs_pools`)
  scrubState: (member = "") => ({
    ...textCommon(tName("scrubState", member), "info.status", tDesc("descScrubState")),
    states: scrubStates(),
  }),
  scrubProgress: (member = "") => textCommon(tName("scrubProgress", member), "text", tDesc("descScrubProgress")),
  scrubErrors: (member = "") => numCommon(tName("scrubErrors", member), undefined, "value", tDesc("descScrubErrors")),
  vdevState: (member = "") => ({
    ...textCommon(tName("vdevState", member), "info.status", tDesc("descVdevState")),
    states: vdevStates(),
  }),
  vdevRead: (member = "") => numCommon(tName("vdevRead", member), undefined, "value", tDesc("descVdevErrors")),
  vdevWrite: (member = "") => numCommon(tName("vdevWrite", member), undefined, "value", tDesc("descVdevErrors")),
  vdevChecksum: (member = "") => numCommon(tName("vdevChecksum", member), undefined, "value", tDesc("descVdevErrors")),
  datasetUsed: (member = "") => numCommon(tName("datasetUsed", member), "GB", "value", tDesc("descDatasetUsed")),
  datasetAvail: (member = "") => numCommon(tName("datasetAvail", member), "GB", "value", tDesc("descDatasetAvail")),
  datasetMount: (member = "") => textCommon(tName("datasetMount", member), "text", tDesc("descDatasetMount")),
  // v0.17.0 — SMART devices (`smart_devices`)
  smartState: (member = "") => ({
    ...textCommon(tName("smartState", member), "info.status", tDesc("descSmartState")),
    states: smartStates(),
  }),
  smartModel: (member = "") => textCommon(tName("smartModel", member), "info.model", tDesc("descSmartModel")),
  smartSerial: (member = "") => textCommon(tName("smartSerial", member), "info.serial", tDesc("descSmartSerial")),
  smartFirmware: (member = "") =>
    textCommon(tName("smartFirmware", member), "info.firmware", tDesc("descSmartFirmware")),
  smartType: (member = "") => ({
    ...textCommon(tName("smartType", member), "text", tDesc("descSmartType")),
    states: driveInterfaceStates(),
  }),
  smartTemp: (member = "") => numCommon(tName("smartTemp", member), "°C", "value.temperature", tDesc("descSmartTemp")),
  smartCapacity: (member = "") => numCommon(tName("smartCapacity", member), "GB", "value", tDesc("descSmartCapacity")),
  smartHours: (member = "") => numCommon(tName("smartHours", member), "h", "time.span", tDesc("descSmartHours")),
  smartCycles: (member = "") => numCommon(tName("smartCycles", member), undefined, "value", tDesc("descSmartCycles")),
  // v0.17.0 — systemd units (`systemd_services`)
  serviceState: (member = "") => ({
    ...textCommon(tName("serviceState", member), "info.status", tDesc("descServiceState")),
    states: serviceStates(),
  }),
  serviceSub: (member = "") => ({
    ...textCommon(tName("serviceSub", member), "info.status", tDesc("descServiceSub")),
    states: serviceSubStates(),
  }),
  serviceCpu: (member = "") => percentCommon(tName("serviceCpu", member), "value", tDesc("descServiceCpu")),
  serviceCpuPeak: (member = "") => percentCommon(tName("serviceCpuPeak", member), "value", tDesc("descServicePeak")),
  serviceMem: (member = "") => numCommon(tName("serviceMem", member), "MB", "value", tDesc("descServiceMemory")),
  serviceMemPeak: (member = "") => numCommon(tName("serviceMemPeak", member), "MB", "value", tDesc("descServicePeak")),
  // v0.19.0 — network monitors (`network_monitors`, Beszel 0.20.0)
  monitorProtocol: (member = "") => ({
    ...textCommon(tName("monitorProtocol", member), "text", tDesc("descMonitorProtocol")),
    states: monitorProtocolStates(),
  }),
  monitorTarget: (member = "") => textCommon(tName("monitorTarget", member), "text", tDesc("descMonitorTarget")),
  monitorPort: (member = "") =>
    numCommon(tName("monitorPort", member), undefined, "info.port", tDesc("descMonitorPort")),
  monitorInterval: (member = "") =>
    numCommon(tName("monitorInterval", member), "s", "value.interval", tDesc("descMonitorInterval")),
  monitorEnabled: (member = "") =>
    boolCommon(tName("monitorEnabled", member), "indicator", tDesc("descMonitorEnabled")),
  monitorResponse: (member = "") =>
    numCommon(tName("monitorResponse", member), "ms", "time.span", tDesc("descMonitorResponse")),
  monitorResponseAvg: (member = "") =>
    numCommon(tName("monitorResponseAvg", member), "ms", "time.span", tDesc("descMonitorResponseHour")),
  monitorResponseMin: (member = "") =>
    numCommon(tName("monitorResponseMin", member), "ms", "time.span", tDesc("descMonitorResponseHour")),
  monitorResponseMax: (member = "") =>
    numCommon(tName("monitorResponseMax", member), "ms", "time.span", tDesc("descMonitorResponseHour")),
  monitorLoss: (member = "") => percentCommon(tName("monitorLoss", member), "value", tDesc("descMonitorLoss")),
  monitorLastProbeLoss: (member = "") =>
    percentCommon(tName("monitorLastProbeLoss", member), "value", tDesc("descMonitorLastProbeLoss")),
  monitorLastProbe: (member = "") =>
    numCommon(tName("monitorLastProbe", member), undefined, "date", tDesc("descMonitorLastProbe")),
  monitorLastUpdate: (member = "") =>
    numCommon(tName("monitorLastUpdate", member), undefined, "date", tDesc("descMonitorLastUpdate")),
} satisfies Record<string, (arg?: string) => ioBroker.StateCommon>;

/**
 * The explanation of every datapoint the Hub names (sensor, fan, battery, GPU engine), by its
 * place below the system. The name needs a reading, the explanation does not: a system
 * without one still gets it from the refresh walk.
 */
export const HUB_NAMED_LEAVES = {
  sensor: { match: /^temperature\.sensors\.[^.]+$/, desc: () => tDesc("descSensor") },
  fan: { match: /^fans\.[^.]+$/, desc: () => tDesc("descFan") },
  battery: { match: /^battery\.batteries\.[^.]+$/, desc: () => tDesc("descBatteryOne") },
  engine: { match: /^gpu\.[^.]+\.engines\.[^.]+$/, desc: () => tDesc("descGpuEngine") },
} satisfies Record<string, { match: RegExp; desc: () => LocalizedName }>;

/** Id of a leaf in {@link LEAF_COMMONS} — a typo is a compile error at both call sites. */
export type DynamicLeafId = keyof typeof LEAF_COMMONS;

/**
 * The group channels the ADAPTER names (translated) below a system, as patterns on the
 * id relative to the system. Only the refresh walk needs this direction: it starts from
 * the object tree of a system without a reading and has to tell an adapter-named group
 * (`containers`, `zfs.<pool>.datasets`) from a Hub-named member whose name merely equals
 * a catalog key (a container called `gpu`, a dataset called `containers`, a systemd unit
 * called `network`) — the latter keeps the name the Hub gave it.
 */
export const DYNAMIC_CHANNEL_PATTERNS: { key: ChannelKey; match: RegExp }[] = [
  { key: "cores", match: /^cpu\.cores$/ },
  { key: "sensors", match: /^temperature\.sensors$/ },
  { key: "batteries", match: /^battery\.batteries$/ },
  { key: "fans", match: /^fans$/ },
  { key: "interfaces", match: /^network\.interfaces$/ },
  { key: "gpu", match: /^gpu$/ },
  { key: "engines", match: /^gpu\.[^.]+\.engines$/ },
  { key: "filesystems", match: /^filesystems$/ },
  { key: "zfs", match: /^zfs$/ },
  { key: "vdevs", match: /^zfs\.[^.]+\.vdevs$/ },
  { key: "datasets", match: /^zfs\.[^.]+\.datasets$/ },
  { key: "containers", match: /^containers$/ },
  { key: "smart", match: /^smart$/ },
  { key: "services", match: /^services$/ },
  { key: "monitors", match: /^monitors$/ },
];

/**
 * Which id a state id below the system belongs to. Only the refresh walk needs this
 * direction: it starts from the object tree and has to find the leaf's definition.
 * The single capture group (per-core index) is passed on to {@link leafCommon}.
 */
export const DYNAMIC_LEAF_PATTERNS: { id: DynamicLeafId; match: RegExp }[] = [
  { id: "cpuCore", match: /^cpu\.cores\.core(\d+)$/ },
  { id: "ifaceUp", match: /^network\.interfaces\.[^.]+\.up$/ },
  { id: "ifaceDown", match: /^network\.interfaces\.[^.]+\.down$/ },
  { id: "ifaceTotalUp", match: /^network\.interfaces\.[^.]+\.total_up$/ },
  { id: "ifaceTotalDown", match: /^network\.interfaces\.[^.]+\.total_down$/ },
  { id: "gpuUsage", match: /^gpu\.[^.]+\.usage$/ },
  { id: "gpuMemoryUsed", match: /^gpu\.[^.]+\.memory_used$/ },
  { id: "gpuMemoryTotal", match: /^gpu\.[^.]+\.memory_total$/ },
  { id: "gpuPower", match: /^gpu\.[^.]+\.power$/ },
  { id: "gpuPowerPackage", match: /^gpu\.[^.]+\.power_package$/ },
  { id: "fsDiskPercent", match: /^filesystems\.[^.]+\.disk_percent$/ },
  { id: "fsDiskUsed", match: /^filesystems\.[^.]+\.disk_used$/ },
  { id: "fsDiskTotal", match: /^filesystems\.[^.]+\.disk_total$/ },
  { id: "fsReadSpeed", match: /^filesystems\.[^.]+\.read_speed$/ },
  { id: "fsWriteSpeed", match: /^filesystems\.[^.]+\.write_speed$/ },
  { id: "fsTotalRead", match: /^filesystems\.[^.]+\.total_read$/ },
  { id: "fsTotalWrite", match: /^filesystems\.[^.]+\.total_write$/ },
  { id: "zfsDiskPercent", match: /^zfs\.[^.]+\.disk_percent$/ },
  { id: "zfsDiskUsed", match: /^zfs\.[^.]+\.disk_used$/ },
  { id: "zfsDiskTotal", match: /^zfs\.[^.]+\.disk_total$/ },
  { id: "zfsReadSpeed", match: /^zfs\.[^.]+\.read_speed$/ },
  { id: "zfsWriteSpeed", match: /^zfs\.[^.]+\.write_speed$/ },
  { id: "zfsHealth", match: /^zfs\.[^.]+\.health$/ },
  { id: "zfsPoolType", match: /^zfs\.[^.]+\.pool_type$/ },
  { id: "zfsRaw", match: /^zfs\.[^.]+\.raw$/ },
  { id: "containerStatus", match: /^containers\.[^.]+\.status$/ },
  { id: "containerHealth", match: /^containers\.[^.]+\.health$/ },
  { id: "containerCpu", match: /^containers\.[^.]+\.cpu$/ },
  { id: "containerMemory", match: /^containers\.[^.]+\.memory$/ },
  { id: "containerImage", match: /^containers\.[^.]+\.image$/ },
  { id: "containerNetwork", match: /^containers\.[^.]+\.network$/ },
  { id: "containerUpdate", match: /^containers\.[^.]+\.update_available$/ },
  // v0.17.0 — details of the three extra collections
  { id: "scrubState", match: /^zfs\.[^.]+\.scrub_state$/ },
  { id: "scrubProgress", match: /^zfs\.[^.]+\.scrub_progress$/ },
  { id: "scrubErrors", match: /^zfs\.[^.]+\.scrub_errors$/ },
  { id: "vdevState", match: /^zfs\.[^.]+\.vdevs\.[^.]+\.state$/ },
  { id: "vdevRead", match: /^zfs\.[^.]+\.vdevs\.[^.]+\.read_errors$/ },
  { id: "vdevWrite", match: /^zfs\.[^.]+\.vdevs\.[^.]+\.write_errors$/ },
  { id: "vdevChecksum", match: /^zfs\.[^.]+\.vdevs\.[^.]+\.checksum_errors$/ },
  { id: "datasetUsed", match: /^zfs\.[^.]+\.datasets\.[^.]+\.used$/ },
  { id: "datasetAvail", match: /^zfs\.[^.]+\.datasets\.[^.]+\.avail$/ },
  { id: "datasetMount", match: /^zfs\.[^.]+\.datasets\.[^.]+\.mountpoint$/ },
  { id: "smartState", match: /^smart\.[^.]+\.state$/ },
  { id: "smartModel", match: /^smart\.[^.]+\.model$/ },
  { id: "smartSerial", match: /^smart\.[^.]+\.serial$/ },
  { id: "smartFirmware", match: /^smart\.[^.]+\.firmware$/ },
  { id: "smartType", match: /^smart\.[^.]+\.interface$/ },
  { id: "smartTemp", match: /^smart\.[^.]+\.temperature$/ },
  { id: "smartCapacity", match: /^smart\.[^.]+\.capacity$/ },
  { id: "smartHours", match: /^smart\.[^.]+\.power_on_hours$/ },
  { id: "smartCycles", match: /^smart\.[^.]+\.power_cycles$/ },
  { id: "serviceState", match: /^services\.[^.]+\.state$/ },
  { id: "serviceSub", match: /^services\.[^.]+\.sub_state$/ },
  { id: "serviceCpu", match: /^services\.[^.]+\.cpu$/ },
  { id: "serviceCpuPeak", match: /^services\.[^.]+\.cpu_peak$/ },
  { id: "serviceMem", match: /^services\.[^.]+\.memory$/ },
  { id: "serviceMemPeak", match: /^services\.[^.]+\.memory_peak$/ },
  { id: "monitorProtocol", match: /^monitors\.[^.]+\.protocol$/ },
  { id: "monitorTarget", match: /^monitors\.[^.]+\.target$/ },
  { id: "monitorPort", match: /^monitors\.[^.]+\.port$/ },
  { id: "monitorInterval", match: /^monitors\.[^.]+\.interval$/ },
  { id: "monitorEnabled", match: /^monitors\.[^.]+\.enabled$/ },
  { id: "monitorResponse", match: /^monitors\.[^.]+\.response$/ },
  { id: "monitorResponseAvg", match: /^monitors\.[^.]+\.response_avg_1h$/ },
  { id: "monitorResponseMin", match: /^monitors\.[^.]+\.response_min_1h$/ },
  { id: "monitorResponseMax", match: /^monitors\.[^.]+\.response_max_1h$/ },
  { id: "monitorLoss", match: /^monitors\.[^.]+\.loss_1h$/ },
  { id: "monitorLastProbeLoss", match: /^monitors\.[^.]+\.last_probe_loss$/ },
  { id: "monitorLastProbe", match: /^monitors\.[^.]+\.last_probe$/ },
  { id: "monitorLastUpdate", match: /^monitors\.[^.]+\.last_update$/ },
];

/**
 * The one place either path resolves a dynamic leaf's `common`.
 *
 * @param id Leaf id.
 * @param arg What the name carries: the member's name, or the index of a CPU core.
 */
export function leafCommon(id: DynamicLeafId, arg?: string): ioBroker.StateCommon {
  return LEAF_COMMONS[id](arg);
}

/**
 * K1: build the scalar-metric registry — one table drives both the create-path
 * (applyMetrics) and the cleanup-path (cleanupMetrics). Stateless: predicates
 * take (system, stats) as args, so StateManager memoizes the result.
 */
export function buildMetricDefs(): MetricDef[] {
  const hasStats = (s: SystemStats | undefined): boolean => !!s;
  const la = (system: BeszelSystem, stats: SystemStats | undefined): [number, number, number] | undefined =>
    stats?.la ?? system.info.la;
  // N4: the per-core (cpub) and disk-I/O (dios) availability guards were copied
  // verbatim across their metric defs — hoist to one predicate each.
  const hasCpub = (s: SystemStats | undefined): boolean => !!s?.cpub && s.cpub.length >= 5;
  const hasDio = (s: SystemStats | undefined, n: number): boolean => !!s?.dios && s.dios.length >= n;
  // Hardware the machine may not have — these gate the datapoint's existence (see
  // goneWhenAbsent). Since Hub 0.19.0 (built with Go's encoding/json v2) an `omitempty`
  // NUMBER is sent as 0 instead of being left out — only empty maps/arrays/strings and
  // `omitzero` fields are still absent (measured on 0.19.0 and 0.20.0 Hubs). So a map or an
  // `omitzero` tuple may be judged by presence, a plain number only by its value.
  const hasSensors = (s: SystemStats | undefined): boolean => !!s?.t && Object.keys(s.t).length > 0;
  const hasBattery = (s: SystemStats | undefined, system: BeszelSystem): boolean => (s?.bat ?? system.info.bat) != null;
  const hasSwap = (s: SystemStats | undefined): boolean => (memoryGib(s).swapTotal ?? 0) > 0;
  // The `systems` record keeps `info` from the last contact, so these exist for a system
  // that is down. A `pending` or `paused` system carries the Hub's all-zero `Info{}`
  // instead — those defs are `readsInfo` and frozen then (applyMetrics), so an uptime of 0
  // or an empty agent version never reaches the tree. A row an older version created for
  // a system that never reports the field goes (`goneWhenAbsent: "system"`), the same way
  // a load average an old agent never reported does.
  const hasUptime = (_st: SystemStats | undefined, s: BeszelSystem): boolean => (s.info.u ?? 0) > 0;
  const hasLoad = (st: SystemStats | undefined, s: BeszelSystem): boolean => la(s, st) !== undefined;
  return [
    // info (no stats required)
    {
      toggle: "metrics_uptime",
      channel: "info",
      id: "info.uptime",
      nameKey: "uptime",
      descKey: "descUptime",
      kind: "num",
      unit: "s",
      role: "time.span",
      available: hasUptime,
      goneWhenAbsent: "system",
      readsInfo: "always",
      extract: s => s.info.u ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.agent_version",
      nameKey: "agentVersion",
      descKey: "descAgentVersion",
      kind: "text",
      available: (_st, s) => s.info.v != null,
      goneWhenAbsent: "system",
      readsInfo: "always",
      extract: s => s.info.v ?? null,
    },
    // F2: static hardware/OS info from the system_details collection (attached
    // to system.details by the poll loop). Each field gated on its own presence
    // so a partially-populated agent yields no empty states; all share the
    // "System info" toggle (metrics_agentVersion) and the existing info channel.
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.hostname",
      nameKey: "hostname",
      descKey: "descHostname",
      kind: "text",
      role: "info.name",
      available: (_st, s) => s.details?.hostname != null,
      extract: s => s.details?.hostname ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.os",
      nameKey: "os",
      descKey: "descOs",
      kind: "text",
      states: osStates,
      available: (_st, s) => s.details?.os != null,
      extract: s => osLabel(s.details?.os),
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.os_name",
      nameKey: "osName",
      descKey: "descOsName",
      kind: "text",
      available: (_st, s) => s.details?.os_name != null,
      extract: s => s.details?.os_name ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.kernel",
      nameKey: "kernel",
      descKey: "descKernel",
      kind: "text",
      available: (_st, s) => s.details?.kernel != null,
      extract: s => s.details?.kernel ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.cpu_model",
      nameKey: "cpuModel",
      descKey: "descCpuModel",
      kind: "text",
      available: (_st, s) => s.details?.cpu != null,
      extract: s => s.details?.cpu ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.arch",
      nameKey: "arch",
      descKey: "descArch",
      kind: "text",
      states: archStates,
      available: (_st, s) => s.details?.arch != null,
      extract: s => s.details?.arch ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.cores",
      nameKey: "cores",
      descKey: "descCores",
      kind: "num",
      available: (_st, s) => s.details?.cores != null,
      extract: s => s.details?.cores ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.threads",
      nameKey: "threads",
      descKey: "descThreads",
      kind: "num",
      available: (_st, s) => s.details?.threads != null,
      extract: s => s.details?.threads ?? null,
    },
    {
      toggle: "metrics_agentVersion",
      channel: "info",
      id: "info.podman",
      nameKey: "podman",
      descKey: "descPodman",
      kind: "bool",
      available: (_st, s) => s.details?.podman != null,
      extract: s => s.details?.podman ?? null,
    },
    {
      toggle: "metrics_services",
      channel: "info",
      id: "info.services_total",
      nameKey: "servicesTotal",
      descKey: "descServicesTotal",
      kind: "num",
      // `sv` is an omitempty slice: an empty one is still left out, so a host without
      // systemd sends none — and a datapoint an older version created goes.
      available: (_st, s) => s.info.sv != null,
      goneWhenAbsent: "system",
      readsInfo: "always",
      extract: s => s.info.sv?.[0] ?? null,
    },
    {
      toggle: "metrics_services",
      channel: "info",
      id: "info.services_failed",
      nameKey: "servicesFailed",
      descKey: "descServicesFailed",
      kind: "num",
      available: (_st, s) => s.info.sv != null,
      goneWhenAbsent: "system",
      readsInfo: "always",
      extract: s => s.info.sv?.[1] ?? null,
    },
    // load average — stats.la with the info.la fallback, so a system that is down keeps it
    {
      toggle: "metrics_loadAvg",
      channel: "cpu",
      id: "cpu.load_1m",
      nameKey: "load1m",
      descKey: "descLoadAvg",
      kind: "num",
      available: hasLoad,
      goneWhenAbsent: "system",
      readsInfo: "fallback",
      extract: (s, st) => la(s, st)?.[0] ?? null,
    },
    {
      toggle: "metrics_loadAvg",
      channel: "cpu",
      id: "cpu.load_5m",
      nameKey: "load5m",
      descKey: "descLoadAvg",
      kind: "num",
      available: hasLoad,
      goneWhenAbsent: "system",
      readsInfo: "fallback",
      extract: (s, st) => la(s, st)?.[1] ?? null,
    },
    {
      toggle: "metrics_loadAvg",
      channel: "cpu",
      id: "cpu.load_15m",
      nameKey: "load15m",
      descKey: "descLoadAvg",
      kind: "num",
      available: hasLoad,
      goneWhenAbsent: "system",
      readsInfo: "fallback",
      extract: (s, st) => la(s, st)?.[2] ?? null,
    },
    // stats-gated scalar metrics
    {
      toggle: "metrics_cpu",
      channel: "cpu",
      id: "cpu.usage",
      nameKey: "cpuUsage",
      descKey: "descCpuUsage",
      kind: "percent",
      available: hasStats,
      extract: (_s, st) => st?.cpu ?? null,
    },
    {
      toggle: "metrics_cpuBreakdown",
      channel: "cpu",
      id: "cpu.user",
      nameKey: "cpuUser",
      descKey: "descCpuUser",
      kind: "percent",
      available: hasCpub,
      extract: (_s, st) => st?.cpub?.[0] ?? null,
    },
    {
      toggle: "metrics_cpuBreakdown",
      channel: "cpu",
      id: "cpu.system",
      nameKey: "cpuSystem",
      descKey: "descCpuSystem",
      kind: "percent",
      available: hasCpub,
      extract: (_s, st) => st?.cpub?.[1] ?? null,
    },
    {
      toggle: "metrics_cpuBreakdown",
      channel: "cpu",
      id: "cpu.iowait",
      nameKey: "cpuIowait",
      descKey: "descCpuIowait",
      kind: "percent",
      available: hasCpub,
      extract: (_s, st) => st?.cpub?.[2] ?? null,
    },
    {
      toggle: "metrics_cpuBreakdown",
      channel: "cpu",
      id: "cpu.steal",
      nameKey: "cpuSteal",
      descKey: "descCpuSteal",
      kind: "percent",
      available: hasCpub,
      extract: (_s, st) => st?.cpub?.[3] ?? null,
    },
    {
      toggle: "metrics_cpuBreakdown",
      channel: "cpu",
      id: "cpu.idle",
      nameKey: "cpuIdle",
      descKey: "descCpuIdle",
      kind: "percent",
      available: hasCpub,
      extract: (_s, st) => st?.cpub?.[4] ?? null,
    },
    {
      toggle: "metrics_memory",
      channel: "memory",
      id: "memory.percent",
      nameKey: "memoryPercent",
      descKey: "descMemoryUsed",
      kind: "percent",
      available: hasStats,
      extract: (_s, st) => st?.mp ?? null,
    },
    {
      toggle: "metrics_memory",
      channel: "memory",
      id: "memory.used",
      nameKey: "memoryUsed",
      descKey: "descMemoryUsed",
      kind: "num",
      unit: "GB",
      available: hasStats,
      extract: (_s, st) => memoryGib(st).used,
    },
    {
      toggle: "metrics_memory",
      channel: "memory",
      id: "memory.total",
      nameKey: "memoryTotal",
      descKey: "descMemoryTotal",
      kind: "num",
      unit: "GB",
      available: hasStats,
      extract: (_s, st) => memoryGib(st).total,
    },
    {
      toggle: "metrics_memoryDetails",
      channel: "memory",
      id: "memory.buffers",
      nameKey: "memoryBuffers",
      descKey: "descMemoryBuffers",
      kind: "num",
      unit: "GB",
      // `mb` has no omit tag and the agent fills it on every OS (`agent/system.go`) — a host
      // whose OS reports no buffers/cache sends 0, which is "none", not a reading.
      available: st => (memoryGib(st).cache ?? 0) > 0,
      goneWhenAbsent: "stats",
      extract: (_s, st) => memoryGib(st).cache,
    },
    {
      toggle: "metrics_memoryDetails",
      channel: "memory",
      id: "memory.zfs_arc",
      nameKey: "memoryZfsArc",
      descKey: "descMemoryZfsArc",
      kind: "num",
      unit: "GB",
      // `mz` is `omitempty`, which a Hub >= 0.19.0 sends as 0: a machine without ZFS has no
      // ARC → no datapoint.
      available: st => (memoryGib(st).arc ?? 0) > 0,
      goneWhenAbsent: "stats",
      extract: (_s, st) => memoryGib(st).arc,
    },
    {
      toggle: "metrics_swap",
      channel: "memory",
      id: "memory.swap_used",
      nameKey: "swapUsed",
      descKey: "descSwapUsed",
      kind: "num",
      unit: "GB",
      // `s`/`su` are `omitempty`: absent on a Hub < 0.19.0, 0 on a newer one — either way no
      // swap configured → no datapoint (like sensors and battery). Swap configured but
      // unused → `s` > 0, `su` absent or 0 → 0, the true reading.
      available: hasSwap,
      goneWhenAbsent: "stats",
      extract: (_s, st) => memoryGib(st).swapUsed ?? 0,
    },
    {
      toggle: "metrics_swap",
      channel: "memory",
      id: "memory.swap_total",
      nameKey: "swapTotal",
      descKey: "descSwapTotal",
      kind: "num",
      unit: "GB",
      available: hasSwap,
      goneWhenAbsent: "stats",
      extract: (_s, st) => memoryGib(st).swapTotal,
    },
    {
      toggle: "metrics_disk",
      channel: "disk",
      id: "disk.percent",
      nameKey: "diskPercent",
      descKey: "descRootDisk",
      kind: "percent",
      available: hasStats,
      extract: (_s, st) => st?.dp ?? null,
    },
    {
      toggle: "metrics_disk",
      channel: "disk",
      id: "disk.used",
      nameKey: "diskUsed",
      descKey: "descRootDisk",
      kind: "num",
      unit: "GB",
      available: hasStats,
      extract: (_s, st) => st?.du ?? null,
    },
    {
      toggle: "metrics_disk",
      channel: "disk",
      id: "disk.total",
      nameKey: "diskTotal",
      descKey: "descRootDisk",
      kind: "num",
      unit: "GB",
      available: hasStats,
      extract: (_s, st) => st?.d ?? null,
    },
    {
      toggle: "metrics_diskSpeed",
      channel: "disk",
      id: "disk.read",
      nameKey: "diskRead",
      descKey: "descRootDisk",
      kind: "num",
      unit: "MB/s",
      available: hasStats,
      // `dio` [read, write] bytes/s is canonical since Beszel 0.18.3; `dr` is the
      // deprecated MB/s scalar an older Hub still stores. Both are omitzero, so an
      // idle disk sends neither — and idle is 0, not unknown.
      extract: (_s, st) => (st?.dio ? bytesToMib(st.dio[0]) : (st?.dr ?? 0)),
    },
    {
      toggle: "metrics_diskSpeed",
      channel: "disk",
      id: "disk.write",
      nameKey: "diskWrite",
      descKey: "descRootDisk",
      kind: "num",
      unit: "MB/s",
      available: hasStats,
      extract: (_s, st) => (st?.dio ? bytesToMib(st.dio[1]) : (st?.dw ?? 0)),
    },
    // Beszel 0.19.0: cumulative device read/write counters (bytes since boot) — a volume,
    // not a rate; shown in GB like the per-interface totals. Rides on the I/O toggle.
    // `omitzero` on the wire, so an older Hub creates nothing.
    {
      toggle: "metrics_diskIo",
      channel: "disk",
      id: "disk.total_read",
      nameKey: "diskTotalRead",
      descKey: "descDiskTotalIo",
      kind: "num",
      unit: "GB",
      available: st => !!st?.diot,
      extract: (_s, st) => bytesToGib(st?.diot?.[0]),
    },
    {
      toggle: "metrics_diskIo",
      channel: "disk",
      id: "disk.total_write",
      nameKey: "diskTotalWrite",
      descKey: "descDiskTotalIo",
      kind: "num",
      unit: "GB",
      available: st => !!st?.diot,
      extract: (_s, st) => bytesToGib(st?.diot?.[1]),
    },
    // Beszel 0.19.0: the root disk's custom name (`FILESYSTEM=device__name` on the agent).
    // Lives in the systems record (`info.rdn`), so it needs no stats; created only when set.
    {
      toggle: "metrics_disk",
      channel: "disk",
      id: "disk.name",
      nameKey: "rootDiskName",
      descKey: "descRootDiskName",
      kind: "text",
      available: (_st, sys) => sys.info.rdn != null,
      goneWhenAbsent: "system",
      readsInfo: "always",
      extract: s => s.info.rdn ?? null,
    },
    {
      toggle: "metrics_network",
      channel: "network",
      id: "network.sent",
      nameKey: "networkSent",
      descKey: "descNetworkSum",
      kind: "num",
      unit: "MB/s",
      available: hasStats,
      // `b` [sent, recv] bytes/s is canonical since Beszel 0.18.3 and the ONLY field a
      // Hub >= 0.19.0 delivers (its migration zeroes `ns`/`nr`); the scalar stays as the
      // fallback for an older Hub. Both omitzero: an idle link sends neither → 0.
      extract: (_s, st) => (st?.b ? bytesToMib(st.b[0]) : (st?.ns ?? 0)),
    },
    {
      toggle: "metrics_network",
      channel: "network",
      id: "network.recv",
      nameKey: "networkReceived",
      descKey: "descNetworkSum",
      kind: "num",
      unit: "MB/s",
      available: hasStats,
      extract: (_s, st) => (st?.b ? bytesToMib(st.b[1]) : (st?.nr ?? 0)),
    },
    {
      toggle: "metrics_temperature",
      channel: "temperature",
      id: "temperature.average",
      nameKey: "temperatureAvg",
      descKey: "descTemperatureAvg",
      kind: "num",
      unit: "°C",
      role: "value.temperature",
      // `t` is an omitempty map: a machine without sensors (VM, container host, most
      // Windows boxes) never sends it → no datapoint instead of a permanent null.
      available: hasSensors,
      goneWhenAbsent: "stats",
      extract: (_s, st) => computeTopAvgTemp(st?.t),
    },
    {
      toggle: "metrics_temperature",
      channel: "temperature",
      id: "temperature.max",
      nameKey: "temperatureMax",
      descKey: "descTemperatureMax",
      kind: "num",
      unit: "°C",
      role: "value.temperature",
      available: hasSensors,
      goneWhenAbsent: "stats",
      extract: (_s, st) => computeMaxTemp(st?.t),
    },
    {
      toggle: "metrics_battery",
      channel: "battery",
      id: "battery.percent",
      nameKey: "batteryPercent",
      descKey: "descBatteryPercent",
      kind: "percent",
      role: "value.battery",
      // `bat` is an omitzero tuple: no battery → absent → no datapoint. Deliberate edge:
      // a fully drained battery in charge state 0 serialises as [0, 0], which the wire
      // cannot tell from "no battery" — it vanishes until a non-zero reading arrives.
      available: hasBattery,
      goneWhenAbsent: "stats",
      extract: (s, st) => (st?.bat ?? s.info.bat)?.[0] ?? null,
    },
    {
      toggle: "metrics_battery",
      channel: "battery",
      id: "battery.charging",
      nameKey: "batteryCharging",
      descKey: "descBatteryCharging",
      kind: "bool",
      available: hasBattery,
      goneWhenAbsent: "stats",
      extract: (s, st) => {
        const b = st?.bat ?? s.info.bat;
        if (!b) {
          return null;
        }
        // bat[1] is a charge-STATE enum, not a boolean — verified against
        // agent/battery/battery.go: 0=unknown, 1=empty, 2=full, 3=charging,
        // 4=discharging, 5=idle. Only state 3 means actively charging; the
        // old `> 0` wrongly reported charging while discharging/full/idle.
        return b[1] === BATTERY_STATE_CHARGING;
      },
    },
    // --- v0.6.0 details (available-gated on the field being present, so an older
    // Beszel that doesn't send it gets no empty state) ---
    {
      toggle: "metrics_diskIo",
      channel: "disk",
      id: "disk.io_util",
      nameKey: "diskIoUtil",
      descKey: "descDiskIoUtil",
      kind: "percent",
      available: st => hasDio(st, 3),
      extract: (_s, st) => st?.dios?.[2] ?? null,
    },
    {
      toggle: "metrics_diskIo",
      channel: "disk",
      id: "disk.io_await_read",
      nameKey: "diskIoAwaitRead",
      descKey: "descDiskIoAwaitRead",
      kind: "num",
      unit: "ms",
      role: "time.span",
      available: st => hasDio(st, 5),
      extract: (_s, st) => st?.dios?.[3] ?? null,
    },
    {
      toggle: "metrics_diskIo",
      channel: "disk",
      id: "disk.io_await_write",
      nameKey: "diskIoAwaitWrite",
      descKey: "descDiskIoAwaitWrite",
      kind: "num",
      unit: "ms",
      role: "time.span",
      available: st => hasDio(st, 5),
      extract: (_s, st) => st?.dios?.[4] ?? null,
    },
  ];
}
