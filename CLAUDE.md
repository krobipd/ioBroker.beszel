# CLAUDE.md — ioBroker.beszel

## Projekt

**ioBroker Beszel Monitor** — Verbindet sich mit Beszel Hub (PocketBase) für Server-Monitoring.

- **GitHub:** https://github.com/krobipd/ioBroker.beszel
- **npm:** https://www.npmjs.com/package/iobroker.beszel
- **Repository PR:** ioBroker/ioBroker.repositories#5787
- **Runtime-Deps:** aktuell nur `@iobroker/adapter-core`, HTTP über Node.js-Bordmittel (`node:http`/`node:https`).

## Architektur

```
src/main.ts                     → Adapter (Lifecycle, Polling, Message-Handler, system_details-Cache F2)
src/lib/beszel-client.ts        → HTTP Client (Auth, Systems, Stats, Containers, getSystemDetails)
src/lib/coerce.ts               → Boundary-Validator (NaN/Infinity/Typ-Drift) + validateHubUrl + coercePollInterval/coerceTimeoutMs (v0.5.0 S1)
src/lib/state-manager.ts        → ioBroker States erstellen/updaten/cleanup, createdIds-Cache
src/lib/metric-registry.ts      → Registry (Design 9/13/37/40/42): buildMetricDefs, LEAF_COMMONS + DYNAMIC_LEAF_PATTERNS + leafCommon, DYNAMIC_CHANNEL_TOGGLES/DYNAMIC_SUBCHANNEL_TOGGLES, METRIC_DEPENDENCIES, State-Common-Fabriken
src/lib/device-icons.ts         → OS → Piktogramm aus admin/icons/ als data:image/svg+xml;base64-URI (Design 47)
src/lib/i18n.ts                 → tName(key, ...args) + tDesc(key) über I18n.getTranslatedObject() (adapter-core I18n-Framework)
admin/i18n/<lang>.json          → Single-Source-of-Truth für UI- + State-Translations, Namen, Beschreibungen UND die Antworten des Verbindungstests (11 Sprachen)
src/lib/message-router.ts       → onMessage-Dispatcher (default-Branch-Contract, v0.4.5 testClient-Hooks)
src/lib/api-limits.json/.ts     → die Limits des Hubs, je mit Quelle
src/lib/call-budget.ts          → Budget der Anfragen je Hub-Adresse (Design 68)
src/lib/types.ts                → TypeScript Interfaces (API + Config)
src/lib/{err-text,data-file,object-removal,start-failure,known-objects,native-key-migration,adapter-fake}.ts → Flotten-Bausteine (Kopien des Masters, nie hier ändern)
```

## Design-Entscheidungen

1. **HTTP über Node.js-Bordmittel** — (`node:http`/`node:https`) — der REST-Client braucht keinen externen HTTP-Client.
2. **Token in Memory** — nie in ioBroker States gespeichert; Erneuerung bei `min(exp − 5 min, Anmeldung + 23 h)` (JWT-Claim `exp`, ohne lesbares `exp` 23 h).
3. **Error-Dedup** — `classifyError` + `lastErrorCode`, wiederkehrende Fehler nur debug
4. **Auth-Backoff** — ab dem dritten Anmeldefehler Versuche im Abstand von 1, 2, 4 … Poll-Intervallen, gedeckelt bei 15 min; Reset bei Erfolg oder Neustart.
5. **Empty-Systems-Guard** — leere API-Antwort löscht NICHT alle Geräte (Baum + Zusammenfassung unangetastet, v0.13.0 krobi); davor greift Design 51.
6. **Metric-Cleanup** — deaktivierte Metriken werden beim Start gelöscht
7. **Channel-basierter State-Tree** — States in Channels organisiert (info, cpu, memory, disk, network, temperature, battery)
8. **Retired-State-Sweep (bis 0.17.1 Legacy-Migration)** — `removeRetiredStates()` löscht aus dem Start-Schnappschuss die Datenpunkte, die ein Release zurückgezogen hat (`RETIRED_STATE_IDS`; 0.18.0: die sechs Peaks — siehe Design 44 — und `info.uptime_text`, eine zweite Darstellung von `info.uptime`, krobi 2026-09-15 „sinnlos"), plus den alten `info.legacyMigrated`-Marker.
9. **State-Common Factories** — `percentCommon`, `numCommon`, `textCommon`, `boolCommon` eliminieren Boilerplate
10. **Load-Avg Fallback** — `stats.la` bevorzugt, Fallback auf `system.info.la`
11. **Temperatur** — Durchschnitt der 3 heißesten Sensoren + heißester Einzelsensor (`temperature.max`, F7)
12. **Name-Sanitization** — lowercase, non-alphanumeric → `_`, max 50 chars; bleibt nichts übrig, wird die Id `sys_<shortHash(hubId)>` (eine WARN je Hub-Id).
13. **Metrik-Registry (K1)** — eine deklarative `metricDefs()`-Tabelle treibt sowohl `applyMetrics` (anlegen+setzen) als auch `cleanupMetrics` (löschen); `available(stats, system)` gated die Erstellung auf Daten-Präsenz (z.B. `dios`, `system.details`, Sensoren/Batterie/Swap/ARC — Design 45), damit weder ältere Beszel-Versionen noch Rechner ohne die Hardware leere States bekommen und Anlegen und Aufräumen nicht auseinanderlaufen; die dynamischen Gruppen bleiben in `updateDynamicStats`/`updateContainers`.
14. **Version-Robustheit (v0.20.0-verifiziert)** — alle Felder durch Coercer (absent → null/skip), neue Felder `available`-gated.
15. **system_details (F2)** — Hardware/OS-Info aus eigener Collection (`getSystemDetails()`), Zugriff `systemScopedReadRule` wie system_stats.
16. **Dynamic-Group-Pruning (v0.7.2, entprellt 0.19.0)** — `pruneDynamicChildren(base, activeIds, childType)` löscht verschwundene Mitglieder jeder dynamischen Gruppe (Sensoren, Lüfter, Akkus, Cores, Interfaces, GPUs, Engines, Filesystems, Container, Pools, Units, Monitore) — ein Mitglied erst, wenn es in zwei aufeinanderfolgenden Polls fehlt.
17. **Poll-Write-Sparsamkeit (v0.7.2)** — `getLatestStats` bricht die Pagination ab, sobald eine Seite keinen neuen System-Key liefert (1m-Retention = **1 h ≙ 60 Records/System** — 0.19.0 `records_deletion.go`; der neueste je System liegt bei `sort=-updated` auf den ersten Seiten); Device-Objekt-`extendObject` nur bei geänderter Signatur `id/host/name/icon`, aus dem Start-Schnappschuss geprimt (Design 47).
18. **Lüfter + Multi-Akku (v0.11.0, Beszel 0.18.8)** — beides sind normale dynamische Gruppen über `syncDynamicGroup` (Prune + H2-Entprellung inklusive): **Lüfter** = eigener Kanal `<sys>.fans` je System (NICHT unter `temperature`: eigene Agent-Quelle `agent/fans.go`), ein State je Lüfter mit Einheit `rpm` und Rolle `value`, 0 rpm ist ein Messwert, eigener Schalter `metrics_fans`; **Multi-Akku** = `<sys>.battery.batteries.<name>` (Prozent, `value.battery`) am Schalter `metrics_battery`, ohne „nur ab 2 Akkus“-Schwelle.
19. **Datenpunkt-Zähler (v0.11.0)** — eine Info-Zeile pro Poll: „Object tree updated: created N datapoint(s), removed M datapoint(s)", still wenn sich nichts geändert hat.

## Metric-Toggles

Konfigurierbare Metriken (global für alle Systeme), gruppiert in Kategorien (System/CPU/Speicher/Disk/Netzwerk/Temperatur/**Lüfter**/Speicherpools/SMART/GPU/Container/Akku/Netzwerk-Monitore). Standard-on: uptime, cpu, loadAvg, memory, disk, diskSpeed, network, temperature. Alle anderen default off. Jeder Schalter hat einen `help`-Text (was er anlegt). Alle Nicht-Basis-Schalter einer Kategorie hängen am Basis-/Usage-Häkchen (cpu/memory/disk/network/temperature/gpu): in der Admin via jsonConfig-`disabled` ausgegraut UND in der Datenlogik via `StateManager.METRIC_DEPENDENCIES`/`effectiveConfig` erzwungen — Kategorie aus → alle Unter-States werden nicht angelegt und bestehende beim Start geprunt (krobi 2026-06-02). Das schließt die default-on Co-Metriken `loadAvg` (→cpu) und `diskSpeed` (→disk) ein (Kategorie schaltet komplett ab, kein „logischer Ausreißer"). Die System-Kategorie hat keinen Basis-Wert: uptime/agentVersion/services sind unabhängig, nur servicesDetails hängt an services (ebenso zfsDetails an zfs); Lüfter, Akku, Container, SMART und Netzwerk-Monitore sind Einzelschalter. Bestehende Schalter behalten internen Namen + Default → keine Migration. `metrics_agentVersion` ist jetzt „System-Infos" (Hardware/OS aus der `system_details`-Collection + Agent-Version).

## Design-Entscheidungen (Fortsetzung)

20. **Kein System steht auf grün, wenn niemand liest (v0.12.x)** — `<sys>.info.online` trägt via `statusStates.onlineId` das Symbol am Geräteobjekt, und ioBroker hält den letzten Wert ewig.
21. **Beenden ist kein Fehler (v0.13.0)** — `onUnload` setzt als Erstes `unloaded = true`, bevor `cancelAll()` die laufenden Anfragen abbricht; bei gesetztem Flag endet `handlePollError` mit debug und `fetchContainersSafe` ohne Logzeile, und ein Poll, dessen Antworten erst nach dem Beenden eintreffen, verwirft sein Ergebnis (`if (this.unloaded) return` direkt nach `fetchCore`).
22. **Offline-Markierung VOR den Konfig-Prüfungen (v0.13.0)** — `makeStateManager` + `snapshotExistingStates` + `markAllOffline` laufen in `onReady` direkt nach `info.connection=false`, also BEVOR fehlende Zugangsdaten (der Upgrade-Fall „einmal neu eingeben") oder eine ungültige URL den Start abbrechen.
23. **IPv6-Adresse als Hub-URL (v0.13.0)** — `URL.hostname` liefert für `http://[fd00::1]:8090` den Wert `[fd00::1]` MIT Klammern; Nodes http-Client reicht ihn so an die Namensauflösung weiter → `getaddrinfo ENOTFOUND [fd00::1]` (gemessen an Node 22).
24. **Flotten-Zusammenfassung als statische `instanceObjects` (v0.13.0, krobi: „bau das um")** — `info.systemsTotal`/`systemsOnline`/`systemsAllUp` stehen im Manifest (Namen aus `admin/i18n` über `sync-iopackage-from-i18n.py`; die Zuordnung der drei Schlüssel steht in `fleet.json` → `manifestI18n`) wie nut2s `info.upsTotal`-Trio.

25. **Namen und Beschreibungen erreichen BESTEHENDE Anlagen (v0.14.0)** — js-controller legt die `instanceObjects` des Manifests nur an, wo sie FEHLEN; `ensureChannel` benutzte `setObjectNotExists`, und `createAndSetState` schonte per `preserve` den alten `common.name`.
26. **Jeder Datenpunkt trägt eine Erklärung (`common.desc`)** — i18n-Schlüssel `desc…` in elf Sprachen, über `tDesc()` und das Pflichtfeld `descKey` der `MetricDef`, die `LEAF_COMMONS`-Tabelle und für vom Hub benannte Blätter `HUB_NAMED_LEAVES` verdrahtet.
27. **Einfrieren vs. Zurücksetzen vs. Entfernen, restart-fest (v0.14.0, erweitert 0.18.0)** — `applyMetrics` unterscheidet die Gründe, aus denen eine Metrik „nicht verfügbar" ist: **kein Stats-Datensatz** (System down/paused) ⇒ nichts anfassen, die letzten Werte bleiben stehen; Datensatz da, aber ein nur vorübergehend fehlendes Feld (`dios`/`cpub`) ⇒ `null`, über `knownStateIds` statt nur `createdIds`; Hardware, die der Rechner nicht hat (`goneWhenAbsent: "stats"`) ⇒ nach zwei Polls in Folge löschen samt leerem Elternkanal; ein fehlendes Feld der `systems`-Zeile (`goneWhenAbsent: "system"`) ⇒ sofort löschen, auch ohne Stats; die `info.*`-Details frieren, solange `system_details` in diesem Prozess nie gelesen wurde (`detailsAvailable`).
28. **`info.legacyMigrated` ist ersatzlos entfallen (v0.14.0)** — der Marker sparte nur den Legacy-Scan (34 Einzelabfragen je System).

29. **Objekt-Auffrischung ≠ Wert-Schreiben (v0.14.1, LIVE-Fund)** — `applyMetrics` beantwortet zwei getrennte Fragen: gehört das OBJEKT in den Baum, und gibt es JETZT einen WERT.

30. **Hub-benannte Objekte tragen `native.nameSource: "api"` (v0.14.2)** — Sensoren, Lüfter, Akkus, GPU-Engines und die Kanäle von Interfaces, GPUs, Dateisystemen und Containern heißen, wie Hub, Agent oder Betriebssystem sie nennen: einsprachig, oft gleich ihrer Kennung (`acpitz`, `eth0`).
31. **Objekt-Inventar aus Fixtures (v0.14.2, Drahtform 0.20.0 seit 0.19.0)** — `npm run test:inventory` startet den Adapter im Wegwerf-Controller gegen einen Fake-Hub (`test/fixtures/inventory/hub.json` in der Drahtform eines Beszel-0.20.0-Hubs — json/v2-Nullen, `Info{}` bei pending/paused — mit elf Systemen über alle Geräteklassen; die vier ältesten behalten ihre Hub-Ids für die Aufstiegs-Suite); der Fake-Hub wertet `filter`/`sort`/`page`/`perPage` aus und antwortet auf einen unbekannten Filter mit 400; Poll-Intervall 10 s; das Warten endet an den Werten, die jeder Poll zuletzt schreibt, nach einem Aufstieg erst, wenn alles Zurückgezogene weg ist.
32. **Beszel 0.19.0 (v0.15.0) + `upstream.json`** — Struct-Diff 0.18.8→0.19.0: vier REST-sichtbare Neuerungen, alle `available`-gated (älterer Hub erzeugt nichts).

33. **Der Start-Schnappschuss ist der EINZIGE Objekt-Lesevorgang (v0.16.0)** — `knownStateIds`, `knownChannelIds` und `knownDeviceIds` kommen aus dem einen `getObjectListAsync` in `snapshotExistingStates()` und werden ab da mitgeführt: `ensureChannel` und `updateSystem` tragen ein, `dropCacheUnder` trägt aus, und jede spätere Frage „gibt es dieses Objekt“ wird daraus beantwortet (`cleanupMetrics`, `deleteChannelIfExists`, `noteStatesRemovedUnder`, `pruneDynamicChildren`, `getExistingSystemNames`).
34. **Eine gelöschte Gruppe bleibt gelöscht (v0.16.0, FEHLER)** — `dropCacheUnder` trägt jede gelöschte Kennung auch aus `knownChannelIds` und `knownDeviceIds` aus, damit `refreshDynamicObjects` einen gerade gelöschten Gruppenkanal (Schalter aus oder Gruppe im Betrieb auf null gefallen) nicht leer wieder anlegt.
35. **Ein gescheiterter Aufbauschritt kostet nicht den Poll-Timer (v0.16.0, FEHLER)** — jeder Aufbauschritt zwischen `I18n.init` und dem ersten Poll läuft über `setupStep()` (fängt, loggt, macht weiter), und die Systemschleife der Aufräumung hat Einzelschutz wie die des Polls; `I18n.init` und der Objekt-Schnappschuss bleiben hart: ihr Fehler beendet den Start über `failStart` (js-controller startet neu), fehlende Zugangsdaten und eine ungültige URL als `SettingsError` (Meldung, Instanz wartet auf den Nutzer).
36. **Eine Tabelle für die dynamischen Blätter, aus der BEIDE Wege lesen (v0.16.0)** — `LEAF_COMMONS` + `DYNAMIC_LEAF_PATTERNS` + `leafCommon()` in der Registry sind die eine Quelle, aus der Erzeugung und Auffrischung (`refreshDynamicObjects`) den `common` eines dynamischen Blatts bauen, und ein Test ersetzt einen Tabelleneintrag durch einen Sentinel und verlangt, dass beide Wege ihn ausliefern.
37. **`common.states` folgen der Systemsprache (v0.16.0)** — der Flottenstandard hat zwei Hälften: plain-string (sonst React #31) UND auf die Systemsprache aufgelöst. beszel hielt nur die erste.
38. **Container-Zustand ist ein Statusdatenpunkt (v0.16.0)** — `containers.<name>.health` trug Rolle `text` und keine Werteliste, während `info.status` und `zfs.<pool>.health` beides haben — ausgerechnet der Datenpunkt, dessen Werteliste der ADAPTER selbst erzeugt.
39. **Kanal-Aufräumung komplett tabellengetrieben (v0.16.0)** — `gpu`, `filesystems` und `containers` sind in `DYNAMIC_CHANNEL_TOGGLES` gewandert, die drei Unterkanäle in das neue `DYNAMIC_SUBCHANNEL_TOGGLES`; die sechs handgeschriebenen `if`-Zweige in `cleanupMetrics` sind weg.
40. **Typen statt Casts an der i18n-Grenze (v0.16.0)** — `i18n.ts` exportiert `I18nKey`; `MetricDef.nameKey`/`descKey` und `CHANNEL_NAME_KEY` tragen ihn, `channelName()` nimmt `ChannelKey` statt `string`.
41. **Die Test-Vorrichtungen leiten die Schalterliste ab (v0.16.0)** — `ALL_TOGGLES` kommt aus der Registry plus den beiden Toggle-Tabellen, nicht mehr aus einer Handliste.

42. **Die drei Detail-Collections (v0.17.0)** — `zfs_pools`, `smart_devices` und `systemd_services` waren die letzten Sammlungen des Hubs, die der Adapter nicht las.

43. **`b`/`dio` sind die Draht-Wahrheit, die Peaks liest der Adapter nicht (v0.18.0, korrigiert 0.19.0)** — der Agent setzt `ns/nr` auf Systemebene nicht mehr (`agent/network.go`); der Hub-Migrator `migrateDeprecatedFields` rechnet alte Werte nach `b`/`dio` um, nullt `ns/nr` und `dr/dw` (Letzteres seit 0.19.0 nur bei `dio == 0`); die Peak-Felder (`cpum`, `mm`, `drm`, `dwm`, `nsm`, `nrm`) stehen ab Hub 0.19.0 als 0 im REST-JSON des 1m-Datensatzes — der Adapter liest sie nicht. Seit Hub 0.21.1 gilt dasselbe für `efs.*.rb/wb` (der Hub nullt `r`/`w`, `fsRate`) und für Speicher und Swap in Bytes (`mem`, `swap`, `memoryGib`); die alten Felder sind nur der Rückfall für ältere Hubs.
44. **Hardware, die der Rechner nicht hat, bekommt keinen Datenpunkt (v0.18.0)** — `t` (Sensoren) ist eine omitempty-Map, `bat`, `s`/`su` und `mz` sind omitzero/omitempty: eine VM ohne Sensoren trug zwei dauerhafte Temperatur-Nulls (default-on), dazu Batterie-, Swap- und ARC-Nulls je Schalter. Seit Hub 0.19.0 (go1.27.1, `encoding/json/v2`) stehen `omitempty`-Zahlen und -Bools als 0/`false` auf dem Draht, nur `omitzero`-Felder fehlen — deshalb Wert-Gates statt Präsenz-Gates (`s > 0`, `mz > 0`, `mb > 0`, `u > 0`, GPU-Speicher `mt > 0`, GPU-Paketleistung `pp > 0`), die für Hubs vor 0.19.0 (Feld fehlt) genauso greifen.
45. **Lebende Sammlungen werden nur bei `up` abgeglichen; jedes gepollte System bekommt seine Liste (v0.18.0)** — der Hub sweept `containers` 10 min und `systemd_services` 20 min nach dem letzten Sample, deshalb werden beide Gruppen nur für `status === "up"` abgeglichen (ZFS-Pools/SMART statusunabhängig); `seed` gibt nach erfolgreichem Lesen einer Sammlung jedem gepollten System seine (ggf. leere) Liste, Details werden bei jedem Übergang `→ up` neu gelesen (`lastStatus`), und eine Sammlung, die der Hub mit 404/403 ablehnt, wird bis zum Neustart nicht wieder angefragt (`extrasUnsupported`, eine INFO-Zeile).
46. **Geräte-Objekt: OS-Piktogramm, geprimte Signatur, kein `preserve` (v0.18.0)** — `common.icon` am Gerät `systems.<name>` nach dem Flotten-Rezept (`../CLAUDE_PATTERNS.md` § Geräte-Piktogramme): Inline `data:image/svg+xml;base64`-URI, `currentColor`/`none`, nur `path`/`circle`, 64er viewBox, das OS allein aus `system_details.os`; das Icon ist Eingang der Signatur (`deviceSignature(hubId, host, name, icon)`), solange die Details in diesem Prozess nie gelesen wurden, gilt der gespeicherte Wert, die Signatur wird beim Start aus den gespeicherten Geräteobjekten geprimt, und der Name wird ohne `preserve` geschrieben (der Hub ist die Benennungsstelle).
47. **Zwei Lebenszyklus-Löcher und der Rest des Audits (v0.18.0)** — `onReady` bricht nach dem ersten Poll ab, wenn der Stop währenddessen kam (js-controller verweigert `setInterval` mit WARN, „started" wäre gelogen); `poll()` prüft `unloaded` auch nach den Detail-Fetches und vor dem Cleanup, `markAllOffline` schreibt `info.status` als vollständiges Objekt EINMAL je Start, die Antworten des Verbindungstests kommen aus `admin/i18n` in der Systemsprache (`tText`), der Test läuft mit dem konfigurierten `requestTimeout`, die Extra-Fetcher rufen `ensureToken()`, und `dropCacheUnder` ist eine Schleife über alle Caches.
48. **`info`-Datenpunkte eines nie/alt verbundenen Systems: sofort weg (v0.18.0, CI-Fund)** — Datenpunkte aus der `systems`-Zeile (`goneWhenAbsent: "system"`, z.B. `info.uptime`, `info.agent_version`, `cpu.load_*`) werden ohne Entprellung gelöscht, sobald die Zeile das Feld nicht trägt, auch ohne Stats, weil die Zeile immer da und die Buchhaltung des Hubs ist, kein Sample.
49. **Ein Platzhalter im gespeicherten Objekt braucht EINE Vollschreibung (v0.18.0, CI-Fund)** — die fünf ZFS-/SMART-Zähler trugen bis 0.17.1 `unit: ""`; 0.18.0 lässt das Feld weg (Q5).
50. **Eine leere Liste bei bekannten Systemen ist zuerst ein Token-Verdacht (0.19.0)** — PocketBase beantwortet ein totes Token (Passwortwechsel, gelöschter Benutzer, Secret-Reset, DB-Restore) mit 200/leer; der Adapter meldet sich einmal je Leer-Serie neu an und fragt erneut, bleibt die Liste leer, folgt EINE info-Zeile und Design 5.
51. **Anmeldefehler werden nach Klasse benannt (0.19.0)** — 400 ⇒ `AUTH_FAILED`, 401 mit `mfaId` ⇒ `MFA_REQUIRED`, 403 „not configured to allow password authentication“ ⇒ `PASSWORD_AUTH_DISABLED`, sonst 403 ⇒ `AUTH_FORBIDDEN`; alle vier laufen durch Design 4, der 401-Wiederholversuch holt immer erst ein Token.
52. **Die Hub-URL wird einmal normalisiert und überall gleich geprüft (0.19.0)** — trim + Schrägstriche ab, abgelehnt werden Query, Fragment und Zugangsdaten in der URL (ein Pfad bleibt: Reverse-Proxy); Instanz und Verbindungstest nutzen dieselbe Prüfung, Logs zeigen die URL ohne userinfo.
53. **Eine gekürzte Liste ist ein Fehler, kein vollständiger Lesevorgang (0.19.0)** — erreicht das Blättern `MAX_PAGES` (50) mit weiteren Datensätzen, wirft der Client `TRUNCATED`, die Aufrufer frieren ein statt zu prunen; Listen lesen 1000 je Seite (PocketBase-Maximum), die Stats-Wanderungen 200.
54. **Jede Anfrage hat eine Gesamtfrist (0.19.0)** — `timeoutMs` gilt für die ganze Anfrage, nicht nur als Inaktivitätsgrenze; geprüft im `data`-Handler, kein eigener Timer; nach `cancelAll` lehnt der Client jede neue Anfrage sofort ab.
55. **`paused`/`pending` frieren die `info`-Werte ein (0.19.0)** — der Hub schickt für beide `info = Info{}` (lauter Nullen); Definitionen mit `readsInfo` werden bei diesen Status weder geschrieben noch entfernt.
56. **Gruppen-Ids gehören dem ersten Besitzer, Container-Suffixe hängen am Namen (0.19.0)** — `resolveGroupIds` vergibt eine Kollisions-Id zuerst an den bisherigen Besitzer, dann nach kleinstem Schlüssel; Container-Kollisionen werden über den Namen aufgelöst, weil die Container-Id bei jedem Re-Create wechselt.
57. **Die einmal vergebene Kennung bleibt an der Hub-Id des Systems** — ein neuer Name am Hub ändert nur `common.name` (eine info-Zeile); ein anderes System mit dem alten Namen bekommt eine eigene Kennung, nie den Baum des ersten; `cleanupSystems` läuft VOR dem Schreiben der Systeme und nennt jedes entfernte auf info.
58. **btrfs läuft als Speicherpool in der ZFS-Gruppe (0.19.0, Beszel 0.20.0)** — Kanal-Id aus dem stabilen Schlüssel (`b:<UUID>`), Name aus `n`/`display_name`, Blätter `pool_type` und `raw`; bei `raw` gibt es kein `disk_percent`; interne Namen `zfs.*`/`metrics_zfs` bleiben.
59. **Pool-Details nur für aktive Pools, Scrub nur mit Scrub-Datensatz (0.19.0)** — die 15-min-Details schreiben nur Pools, die die Summary im selben Poll führt; ohne `scrub` im Datensatz (btrfs, nie gescrubbt) gibt es keine Scrub-Blätter; `NONE` ist kein Scrub-Zustand.
60. **SMART: Temperatur und Kapazität 0 heißen unbekannt (0.19.0)** — wie in der Beszel-UI; `power_on_hours`/`power_cycles` 0 bleiben Werte; Wertelisten mit `WARNING`/`UNKNOWN` (eMMC/md-RAID).
61. **Netzwerk-Monitore (0.19.0, Beszel 0.20.0)** — eigener Schalter, Standard aus; `network_monitors` jeder Poll plus der jüngste 1m-Datensatz je Monitor aus `network_monitor_stats`; Kanal-Id aus Protokoll + Ziel (+ Port bei tcp), Antwortzeiten µs → ms, 0 ⇒ leer, leeres `updated` ⇒ nie gemessen.
62. **`containers.updatable` wird `update_available` (0.19.0, Beszel 0.20.0)** — nur angelegt, wenn der Hub die Spalte liefert; `false` heißt „kein Update bekannt“.
63. **Kurze Ausfälle sind ein Zustand, keine Warnung (0.19.0, Flottenregel 2026-09-22)** — `NETWORK`/`TIMEOUT` loggen auf debug unter einem gemeinsamen Dedup-Schlüssel, „Connection restored“ danach ebenfalls; warn bleibt für Anmelde-, HTTP-, TLS-, Antwort- und Kürzungsfehler.
64. **Eine 404 der Hub-URL heißt „falsche Adresse“ (0.19.0, Sonde am echten Hub)** — antwortet die Adresse ohne Beszel-API (Reverse-Proxy-Pfad vergessen, anderer Dienst am Port), nennt das Log den URL-Hinweis auf warn und der Verbindungstest `msgHubNotFound` statt des rohen 404-JSON.
65. **`NATIVE_KEY_MIGRATIONS` droppt die vier Peak-Schalter von 0.17.x** (0.19.0) — über den Flotten-Helfer; ein Schreibvorgang beendet den Start (die Instanz startet neu).
66. **Eine 429 gilt für den ganzen Hub und in voller Länge** — die Frist aus `Retry-After` (Sekunden oder Datum) steht je `host:port` für alle Clients des Prozesses; bis 30 s wartet die Anfrage selbst, länger endet sie als `RATE_LIMITED`, ohne den Hub zu fragen.
67. **Jedes Löschen läuft über `StateManager.remove()`** — der Flotten-Baustein `object-removal` fragt die zwei Löschoptionen des Nutzers (`deleteRecordedStates`, `deleteRecordedHistory`); die Buchhaltung folgt dem, was wirklich weg ist, ein behaltenes Objekt (`keptIds`) wird erst nach Rückkehr oder Neustart wieder gefragt, und ein behaltener Systembaum steht auf offline und wird nie an ein anderes System vergeben.
68. **Jede Anfrage hält einen Platz im Budget der Instanz** — die Fenster stehen allein in `src/lib/api-limits.json` (Anmeldung 10/60 s seit Hub 0.22.0, `/api/` 300/10 s), `call-budget.ts` lässt eine Anfrage warten, bis Platz ist; Poll und Verbindungstest teilen es, und über einen Neustart trägt es `call-budget.json` im Datenordner.

## Tests

Keine Test-Zahlen hier — `npx vitest run` ist die Wahrheit. Mutationstabelle: `mutations_beszel_2026-09-25.py`
(W32 begründet äquivalent). Von der Deckung offen bleiben nur die
Bootstrap-/Test-Nähte in `main.ts` (Client-/Manager-Fabriken, `require.main`, `setStateSafe`-Catch)
und der dokumentiert unerreichbare Hostname-Wächter in `validateHubUrl`. Der https-Transport ist
über ein eingebettetes, selbst signiertes Testzertifikat (gültig bis 2126) geprüft. Das Inventar
(`test/inventory.js`) trägt nur, was der Adapter weiß: den nachgebauten Hub (fester Port 18091, wie im Verbindungstest
von `fleet.json`), dessen Schalter für die Flotten-Suiten, das Warten auf einen fertigen Poll und die eigene Suite
„an older Hub“ (404 auf `zfs_pools` und die Monitor-Sammlungen); alles andere ist der Flotten-Master `test/inventory-core.js`.
