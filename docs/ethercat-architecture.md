# EtherCAT Architecture — OpenPLC Editor

Complete architectural reference of the EtherCAT functionality, from device creation to runtime JSON generation.

---

## 1. Overview

The EtherCAT system spans both Electron processes:

```
Main Process (Node.js)                    Renderer Process (React)
├── ESI Service (parse, store, query)     ├── Zustand Store (project state)
├── IPC Handlers (scan, status, ESI)      ├── EtherCAT Editor (bus-level UI)
├── Compiler Module (JSON generation)     ├── Device Editor (per-slave UI)
└── Runtime HTTP Client (scan/status)     └── Utilities (matching, config gen)
```

**Key data flow:**
```
ESI XML upload → Parse (main) → Repository (disk)
                                      ↓
Network scan → Match against repo → Add to project → Configure → Generate JSON → Runtime
```

---

## 2. Type System

### Core Types (`src/middleware/shared/ports/esi-types.ts`)

| Type | Purpose |
|------|---------|
| `ESIDevice` | Full parsed ESI device (PDOs, SyncManagers, CoE, FMMUs) |
| `ESIDeviceSummary` | Lightweight summary for repository listing (channel counts, I/O bytes) |
| `ESIChannel` | UI-friendly flattened PDO entry (name, direction, bitLen, offset) |
| `ConfiguredEtherCATDevice` | A device added to the project (config, mappings, persisted PDOs) |
| `EtherCATSlaveConfig` | Per-slave settings (addressing, timeouts, watchdog, DC) |
| `PersistedChannelInfo` / `PersistedPdo` | Runtime-serializable channel/PDO metadata |
| `SDOConfigurationEntry` | CoE SDO startup parameter |
| `ESIRepositoryItemLight` | Repository entry with vendor info and device summaries |
| `ESIDeviceRef` | Pointer to a device in the repository (`repositoryItemId` + `deviceIndex`) |
| `ScannedDeviceMatch` | A scanned device paired with its ESI matches (exact/partial/none) |

### Discovery Types (`src/middleware/shared/ports/ethercat-types.ts`)

| Type | Purpose |
|------|---------|
| `EtherCATDevice` | Network-discovered device (position, vendor_id, product_code, state) |
| `EtherCATScanResponse` | Scan result (status, devices[], scan_time_ms) |
| `NetworkInterface` | Adapter for scanning (name, description) |
| `EtherCATRuntimeStatusResponse` | Runtime state machine (masters/slaves with states, WKC) |

### Project Persistence (`src/backend/shared/types/PLC/open-plc.ts`)

```typescript
PLCRemoteDevice {
  name: string
  protocol: 'modbus-tcp' | 'ethernet-ip' | 'ethercat' | 'profinet'
  ethercatConfig?: EthercatConfig
}

EthercatConfig {
  masterConfig?: EtherCATMasterConfig  // networkInterface, cycleTimeUs, watchdogTimeoutCycles, taskPriority
  devices: ConfiguredEtherCATDevice[]
}
```

Stored in `project.json` under `data.remoteDevices[]`.

---

## 3. ESI Repository System

### Storage Layout

```
<project>/devices/esi/
├── repository.json          # v2 index with device summaries
├── <uuid-1>.xml             # Individual ESI XML files
├── <uuid-2>.xml
└── ...
```

### ESI Service (`src/backend/editor/ethercat/esi-service.ts`)

Runs in the **main process**. Key methods:

| Method | Purpose |
|--------|---------|
| `parseAndSaveFile(projectPath, filename, content)` | Parse XML, save with UUID, append to v2 index |
| `loadRepositoryLight(projectPath)` | Fast load from v2 index (pre-computed summaries) |
| `loadDeviceFull(projectPath, itemId, deviceIndex)` | On-demand full parse of a specific device |
| `deleteRepositoryItemV2(projectPath, itemId)` | Remove XML + update index |
| `clearRepository(projectPath)` | Delete all ESI files and index |
| `migrateRepositoryToV2(projectPath)` | Convert v1 (metadata-only) → v2 (with summaries) |

### ESI Parser (`src/backend/shared/ethercat/esi-parser-main.ts`)

Two parsing modes:

1. **Light** — `parseESILight(xmlString, filename?)` → `ESIDeviceSummary[]`
   - Counts PDO entries without building full structures
   - Returns: `inputChannelCount`, `outputChannelCount`, `totalInputBytes`, `totalOutputBytes`
   - Used for repository listing

2. **Full** — `parseESIDeviceFull(xmlString, deviceIndex)` → `ESIDevice`
   - On-demand when configuring a specific device
   - Returns complete: FMMUs, SyncManagers, RxPDOs, TxPDOs, CoE Objects

Parser details:
- Uses `fast-xml-parser`
- Handles localized text (prefers English LcId 1033)
- Normalizes hex formats (`#x`, `0x`)
- CoE Dictionary: DataTypes + Objects with PDO mapping metadata

### IPC Bridge for ESI

```
Renderer                          Main
window.bridge.esiParseAndSaveFile() → handleESIParseAndSaveFile()
window.bridge.esiLoadRepositoryLight() → handleESILoadRepositoryLight()
window.bridge.esiLoadDeviceFull() → handleESILoadDeviceFull()
window.bridge.esiDeleteXmlFile() → handleESIDeleteXmlFile()
window.bridge.esiClearRepository() → handleESIClearRepository()
window.bridge.esiMigrateRepository() → handleESIMigrateRepository()
```

Defined in `src/main/modules/ipc/main.ts` (handlers) and `src/main/modules/ipc/renderer.ts` (invocations).

### References to ESI files

A configured device names its ESI file by repository id (`esiDeviceRef.repositoryItemId`), and so does each of its
modules (`esiModuleRef.repositoryItemId`). A file imported again gets a new id. The logic is in
`src/middleware/shared/utils/ethercat/esi-file-refs.ts`:

- **Relink.** `relinkEsiRefs(device, repository)` points a reference whose file is not in the repository at the file
  that describes the same hardware: same vendor, product code and revision for a device, same ident for a module. A
  reference whose file is present is never changed. `relinkProjectEsiRefs` (`src/frontend/services/esi-relink.ts`)
  applies it to every bus, marks what changed unsaved and shows one notice; it changes nothing while editing is
  locked. `useEsiRefRelink` (`src/frontend/hooks/use-esi-ref-relink.ts`) runs it when a bus or device editor mounts
  and on every `EsiPort.onRepositoryChanged`: a file added or removed, the repository cleared, the project changed.
- **Missing file.** `loadConfiguredDeviceEsi` reports `missingEsiFileMessage` (vendor, product code, revision, and
  where to import the file) when a device's file is not in the repository.
- **Removal.** The Repository tab asks for confirmation before it removes a file that `esiFileUsers` finds in use,
  listing the devices and modules.
- **Save As.** `ProjectPort.copyEsiRepository` (desktop only: the web keeps the repository per account) copies the
  folder to the new location with `copyEsiRepository` (`src/backend/shared/ethercat/esi-file-store.ts`): the `.xml`
  files first, then the index as it is, so the ids are kept.

---

## 4. Remote Device (Bus) Creation

### Store Action (`src/frontend/store/slices/project/slice.ts`)

`createRemoteDevice(device: PLCRemoteDevice)`:
1. Validates the name is not already used by another remote device
2. Pushes to `project.data.remoteDevices[]`

No IEC task is created: the EtherCAT bus is driven by a dedicated thread inside the
runtime plugin. Bus timing lives entirely in `masterConfig` (`cycleTimeUs`, `taskPriority`).

Related actions:
- `deleteRemoteDevice(name)` — removes the device
- `updateRemoteDeviceName(oldName, newName)` — renames the device
- `updateEthercatConfig(deviceName, ethercatConfig)` — replaces the device's EtherCAT config

---

## 5. Device Scanning (Online)

### IPC Handlers (`src/main/modules/ipc/main.ts`)

| Handler | Runtime Endpoint | Purpose |
|---------|-----------------|---------|
| `handleEtherCATGetStatus` | `GET /api/discovery/ethercat/status` | Service availability |
| `handleEtherCATGetInterfaces` | `POST /api/plugin-command` | List network adapters |
| `handleEtherCATScan` | `POST /api/plugin-command` | Discover devices on interface |
| `handleEtherCATTest` | `POST /api/discovery/ethercat/test` | Test connection |
| `handleEtherCATValidate` | `POST /api/discovery/ethercat/validate` | Validate configuration |
| `handleEtherCATGetRuntimeStatus` | `POST /api/plugin-command` (`status`) | Master/slave state machine |

Scan request payload:
```json
{
  "plugin": "ethercat",
  "command": "scan",
  "params": { "interface": "eth0", "timeout_ms": 5000 }
}
```

Scan response:
```typescript
{
  status: 'success' | 'error',
  devices: EtherCATDevice[],  // { position, name, vendor_id, product_code, revision, state, input_bytes, output_bytes }
  message: string,
  scan_time_ms: number,
}
```

Status reply: one entry per master with its `state` (EtherDOG's name, for example `OPERATIONAL`), its `metrics` and
its `slaves` (`position`, `name`, `state`, `al_status_code`, `error_count`). The runtime's
`/api/discovery/ethercat/runtime-status` route, which the web reads, carries the master state as `plugin_state` too;
`normalizeEthercatStatus` (`src/frontend/utils/ethercat-status.ts`) reads either. Runtime Status shows the master
state in EtherCAT Bus Statistics and one row per reported slave in EtherCAT Slaves
(`src/frontend/components/_molecules/ethercat-stats/`).

### Renderer IPC (`src/main/modules/ipc/renderer.ts`)

```typescript
window.bridge.etherCATGetStatus(ipAddress, jwtToken)
window.bridge.etherCATGetInterfaces(ipAddress, jwtToken)
window.bridge.etherCATScan(ipAddress, jwtToken, { interface, timeout_ms })
```

---

## 6. Device Matching

**File:** `src/backend/shared/ethercat/device-matcher.ts`

`matchDevicesToRepository(scannedDevices, repository)` → `ScannedDeviceMatch[]`

Match quality levels:
| Quality | Criteria |
|---------|----------|
| **exact** | Vendor ID + Product Code + Revision all match |
| **partial** | Vendor ID + Product Code match (revision differs) |
| **none** | No match found |

Output per scanned device:
```typescript
{
  device: EtherCATDevice,           // from scan
  matches: DeviceMatch[],           // sorted by quality (best first)
}
```

Helper: `countMatchedDevices(matches)` → `{ total, exact, partial, none }`

---

## 7. Adding a Device to the Project

Two paths:

### A. From Scan (online)

1. User selects matched devices in the scan table
2. `handleAddSelectedFromScan()` in `EtherCATEditor`:
   - Loads full ESI data via `esiLoadDeviceFull()`
   - Enriches with `enrichDeviceData()`
   - Creates `ConfiguredEtherCATDevice` with `addedFrom: 'scan'`
   - Calls `syncDevicesToStore()`

### B. From Repository (offline)

1. User clicks `+` button → `DeviceBrowserModal` opens
2. Selects a device from the ESI repository
3. `handleAddDeviceFromBrowser()` in `EtherCATEditor`:
   - Loads full ESI data via `esiLoadDeviceFull()`
   - Enriches with `enrichDeviceData()`
   - Creates `ConfiguredEtherCATDevice` with `addedFrom: 'repository'`
   - Assigns next available position
   - Calls `syncDevicesToStore()`

### Device Enrichment (`src/backend/shared/ethercat/enrich-device-data.ts`)

`enrichDeviceData(esiDevice)` extracts fields spread into `ConfiguredEtherCATDevice`:

| Field | Source |
|-------|--------|
| `channelInfo: PersistedChannelInfo[]` | `buildChannelInfo()` — full channel metadata with IEC types |
| `rxPdos, txPdos: PersistedPdo[]` | `persistPdos()` — PDOs with padding preserved |
| `slaveType: string` | `deriveSlaveType()` — heuristic: `digital_input`, `analog_output`, `coupler`, etc. |
| `sdoConfigurations: SDOConfigurationEntry[]` | `extractDefaultSdoConfigurations()` — RW objects in 0x2000+ range |

### Default Slave Config (`src/backend/shared/ethercat/device-config-defaults.ts`)

`createDefaultSlaveConfig()` returns:
```typescript
{
  startupChecks: { checkVendorId: true, checkProductCode: true },
  addressing: { ethercatAddress: 0 },  // 0 = auto from position
  timeouts: { sdoTimeoutMs: 1000, initToPreOpTimeoutMs: 3000, safeOpToOpTimeoutMs: 10000 },
  watchdog: { smWatchdogEnabled: true, smWatchdogMs: 100, pdiWatchdogEnabled: false, ... },
  distributedClocks: { dcEnabled: false, dcSync0Enabled: false, ... },
}
```

---

## 8. Device Configuration (Per-Slave)

### Editor Components

```
src/frontend/components/_features/[workspace]/editor/device/ethercat/
├── index.tsx                          # Bus-level editor (3 tabs: Network, Repository, Advanced)
├── ethercat-device-editor.tsx         # Per-device editor (4 tabs below)
└── components/
    ├── scan-bus-tab.tsx               # Network scan + configured devices list
    ├── repository-tab.tsx             # ESI file management
    ├── advanced-tab.tsx               # Master config (cycle time, watchdog)
    ├── device-configuration-form.tsx  # Slave config forms (addressing, DC, watchdog)
    ├── channel-mapping-table.tsx      # IEC variable mapping table
    ├── sdo-parameters-table.tsx       # CoE SDO configuration table
    ├── device-browser-modal.tsx       # Modal for browsing ESI repo to add devices
    ├── interface-selector.tsx         # Network interface dropdown
    └── discovered-device-table.tsx    # Scan results table
```

### Per-Device Editor Tabs

1. **Device Info** — vendor, product code, revision, source, channel counts
2. **Configuration** — `DeviceConfigurationForm` with sections:
   - Addressing (EtherCAT address)
   - Timeouts (SDO, init→preop, safeop→op)
   - Watchdog (SM watchdog, PDI watchdog)
   - Distributed Clocks (DC sync0/sync1)
3. **Startup Parameters** — `SdoParametersSection`: editable CoE SDO entries
4. **Channel Mappings** — `ChannelMappingsSection`: IEC 61131-3 located variable assignments

### Channel Mapping Utilities (`src/backend/shared/ethercat/esi-parser.ts`)

| Function | Purpose |
|----------|---------|
| `pdoToChannels(device)` | Flatten PDOs → `ESIChannel[]` (skips padding `0x0000`) |
| `generateIecLocation(channel, offset?)` | Generate `%IX0.0`, `%QW2`, etc. |
| `generateDefaultChannelMappings(channels, usedAddresses?)` | Auto-generate non-conflicting IEC addresses |
| `esiTypeToIecType(dataType, bitLen)` | Map ESI types → IEC types (BOOL, BYTE, WORD, ...) |

IEC location format:
```
%<direction><size><byte>.<bit>
  direction: I (input) or Q (output)
  size: X (bit), B (byte), W (word), D (dword), L (lword)
  Example: BOOL input at byte 0, bit 2 → %IX0.2
```

### SDO Extraction (`src/backend/shared/ethercat/sdo-config-defaults.ts`)

`extractDefaultSdoConfigurations(coeObjects)` → `SDOConfigurationEntry[]`

- Filters CoE objects in range 0x2000+ (user-configurable)
- Excludes system objects (0x0000–0x1FFF)
- For complex objects: extracts RW sub-items with default values

### Device Configuration Hook (`src/frontend/hooks/use-device-configuration.ts`)

`useDeviceConfiguration({ device, projectPath, ... })` provides:
- Lazy-loads full ESI device on first render
- Manages channel list and CoE objects
- Handles alias changes in channel mappings
- Provides `updateConfig()` for slave config sections

---

## 9. State Management

### Zustand Store Slices

The EtherCAT state lives primarily in the **Project Slice** (`src/frontend/store/slices/project/slice.ts`):

```
project.data.remoteDevices[] → PLCRemoteDevice[]
  └── ethercatConfig
      ├── masterConfig: { networkInterface, cycleTimeUs, watchdogTimeoutCycles, taskPriority }
      └── devices: ConfiguredEtherCATDevice[]
```

Key actions on the project slice:

| Action | Purpose |
|--------|---------|
| `createRemoteDevice()` | Add bus |
| `deleteRemoteDevice()` | Remove bus |
| `updateEthercatConfig()` | Update master config and/or device list |
| `updateRemoteDeviceName()` | Rename bus |

The **Editor Slice** manages the active editor model:
- Bus editor: `type: 'plc-remote-device'`, `meta: { name, protocol: 'ethercat' }`
- Device editor: `type: 'plc-ethercat-device'`, `meta: { name, busName, deviceId }`

### EtherCAT Editor State (`src/frontend/components/.../ethercat/index.tsx`)

Local component state in `EtherCATEditor`:

```
Repository: ESIRepositoryItemLight[] (loaded from ESI service)
Interfaces: NetworkInterface[] (fetched from runtime)
Scan: scannedDevices[], deviceMatches[], selectedScannedDevices
Service: serviceAvailable, serviceMessage
```

Store-derived:
```
configuredDevices = remoteDevice.ethercatConfig.devices
masterConfig = remoteDevice.ethercatConfig.masterConfig
```

---

## 10. JSON Configuration Generation for Runtime

### Generator (`src/backend/shared/ethercat/generate-ethercat-config.ts`)

`generateEthercatConfig(remoteDevices[])` → JSON string or `null`

Iterates all remote devices with `protocol === 'ethercat'`, produces:

```typescript
interface RuntimeRootEntry {
  name: string
  protocol: "ETHERCAT"
  config: {
    master: {
      interface: string          // "eth0"
      cycle_time_us: number
      watchdog_timeout_cycles: number
      task_priority?: number     // SCHED_FIFO priority of the bus thread (default 90)
    }
    slaves: RuntimeSlave[]
    diagnostics: {
      log_connections: true
      log_data_access: false
      log_errors: true
      max_log_entries: 10000
      status_update_interval_ms: 500
    }
  }
}
```

Each slave:
```typescript
interface RuntimeSlave {
  position: number
  name: string
  type: string                   // "digital_input", "analog_output", etc.
  vendor_id: string              // "0x0002"
  product_code: string
  revision: string
  config: {
    startup_checks: { ... }
    addressing: { ethercat_address: number }
    timeouts: { ... }
    watchdog: { ... }
    distributed_clocks: { ... }
  }
  channels: RuntimeChannel[]     // { index, name, type, bit_length, iec_location, pdo refs }
  sdo_configurations: RuntimeSdoConfig[]
  rx_pdos: RuntimePdo[]          // Full PDO layout with padding
  tx_pdos: RuntimePdo[]
}
```

Channel type derivation: `deriveChannelType(direction, bitLen)` → `"digital_input"` | `"analog_input"` | `"digital_output"` | `"analog_output"`

SDO value parsing: `parseNumericValue(str)` handles decimal, hex (`0xFF`, `#xFF`), float, negative.

Process data SDOs: with `PdoAssign` or `PdoConfig` set in the device's CoE flags, `buildProcessDataSdos` adds one
block per sync manager (SM2 `0x1C12` for RxPDOs, SM3 `0x1C13` for TxPDOs) over the assigned PDOs of `rx_pdos` /
`tx_pdos`, in that order (`orderedAssignedPdos`): the device's own PDOs and, on a modular station, its modules'.
With `PdoAssign` the block clears the assignment, writes one entry per PDO and the count, or the whole list in one
Complete Access write; with `PdoConfig` each assigned PDO that is not Fixed has its mapping rewritten first. With no
assigned PDO in a direction the clear is the only write, and a slave that takes no modules and declares no PDO for
that direction gets no write at all.

### Compiler Integration (`src/backend/shared/compile/steps/generate-confs.ts`)

`generateRuntimeConfs()`:

1. Calls `generateEthercatConfig(remoteDevices)` and validates the result with `validateEthercatConfig()`
2. Returns the JSON alongside the other runtime configs (Modbus slave/master, S7comm, OPC UA)
3. The bundle composer (`src/middleware/shared/utils/library/compose-runtime-v4-bundle.ts`) writes it to `conf/ethercat.json`, next to `conf/modbus_master.json`, `conf/s7comm.json`, `conf/opcua.json`

---

## 11. End-to-End Flow

```
1. CREATE BUS
   UI: Add Remote Device → protocol: ethercat
   Store: createRemoteDevice() → remoteDevices[]

2. UPLOAD ESI FILES
   UI: Repository tab → drag & drop XML
   IPC: esiParseAndSaveFile() → main process → parseESILight()
   Disk: devices/esi/<uuid>.xml + repository.json

3. SCAN NETWORK (online) or ADD MANUALLY (offline)
   Online:
     IPC: etherCATScan() → runtime HTTP → EtherCATScanResponse
     Match: matchDevicesToRepository() → exact/partial/none
     Select: user picks matched devices → handleAddSelectedFromScan()
   Offline:
     UI: + button → DeviceBrowserModal → select from repository
     Handler: handleAddDeviceFromBrowser()

4. ENRICH & STORE
   IPC: esiLoadDeviceFull() → parseESIDeviceFull()
   Util: enrichDeviceData() → channelInfo, PDOs, slaveType, SDOs
   Store: updateEthercatConfig() → devices[]

5. CONFIGURE DEVICE
   UI: Click device in tree → EtherCATDeviceEditor
   Tabs: Config (addressing, DC, watchdog), SDO params, Channel mappings
   Store: updateEthercatConfig() on each change

6. BUILD FIRMWARE
   Compiler: generateEthercatConfig(remoteDevices)
   Output: conf/ethercat.json
   Runtime: loads JSON → initializes master/slaves → starts cyclic task
```

---

## 12. File Reference

### Types
| File | Contents |
|------|----------|
| `src/middleware/shared/ports/esi-types.ts` | ESIDevice, ConfiguredEtherCATDevice, channels, PDOs, SDOs |
| `src/middleware/shared/ports/ethercat-types.ts` | EtherCATDevice, scan/status responses, NetworkInterface |
| `src/backend/shared/types/PLC/open-plc.ts` | Zod schemas: EthercatConfig, EtherCATMasterConfig, PLCRemoteDevice |

### Main Process
| File | Contents |
|------|----------|
| `src/backend/editor/ethercat/esi-service.ts` | ESI file persistence and repository management |
| `src/backend/shared/ethercat/esi-parser-main.ts` | XML parsing (light and full modes) |
| `src/main/modules/ipc/main.ts` | IPC handlers for scan, status, ESI operations |
| `src/main/modules/ipc/renderer.ts` | Renderer-side IPC bridge (`window.bridge.*`) |
| `src/backend/shared/compile/steps/generate-confs.ts` | Build pipeline: generates the `conf/ethercat.json` payload |

### Shared Utilities
| File | Contents |
|------|----------|
| `src/backend/shared/ethercat/device-matcher.ts` | Match scanned devices against ESI repository |
| `src/backend/shared/ethercat/enrich-device-data.ts` | Extract persistable data from full ESI device |
| `src/backend/shared/ethercat/esi-parser.ts` | pdoToChannels, generateIecLocation, default mappings |
| `src/backend/shared/ethercat/device-config-defaults.ts` | DEFAULT_SLAVE_CONFIG |
| `src/backend/shared/ethercat/sdo-config-defaults.ts` | Extract default SDO configurations from CoE |
| `src/backend/shared/ethercat/generate-ethercat-config.ts` | Generate runtime JSON from project state |
| `src/backend/shared/ethercat/validate-ethercat-config.ts` | Validate generated runtime JSON |

### Renderer — Components
| File | Contents |
|------|----------|
| `src/frontend/components/.../ethercat/index.tsx` | Bus-level editor (Network, Repository, Advanced tabs) |
| `src/frontend/components/.../ethercat/ethercat-device-editor.tsx` | Per-device editor (Info, Config, SDO, Channels tabs) |
| `src/frontend/components/.../ethercat/components/scan-bus-tab.tsx` | Scan UI + configured devices list with +/- |
| `src/frontend/components/.../ethercat/components/device-browser-modal.tsx` | Browse ESI repo to add devices |
| `src/frontend/components/.../ethercat/components/device-configuration-form.tsx` | Slave config forms |
| `src/frontend/components/.../ethercat/components/channel-mapping-table.tsx` | IEC variable mapping |
| `src/frontend/components/.../ethercat/components/sdo-parameters-table.tsx` | CoE SDO editing |

### Renderer — Store
| File | Contents |
|------|----------|
| `src/frontend/store/slices/project/slice.ts` | createRemoteDevice, updateEthercatConfig, delete, rename |
| `src/frontend/store/slices/editor/types.ts` | Editor model schema (plc-ethercat-device variant) |
| `src/frontend/store/slices/tabs/utils.ts` | CreateEtherCATDeviceEditor |
| `src/frontend/store/slices/shared/slice.ts` | closeFile, forceCloseFile, ethercatDeviceActions.delete |
| `src/frontend/hooks/use-device-configuration.ts` | Lazy-load full device, manage channels/SDOs |

---

## 13. Constraints & Notes

1. **ESI parsing is CPU-bound** — runs in main process. Sequential uploads recommended for UI responsiveness.
2. **No IEC task** — the EtherCAT bus is driven by a dedicated thread inside the runtime plugin; timing comes from `masterConfig` (`cycleTimeUs`, `taskPriority`).
3. **Address uniqueness** — IEC addresses must be unique across all remote devices (Modbus + EtherCAT). `usedAddresses` is tracked when generating mappings.
4. **CoE SDO range** — only objects in 0x2000+ are user-configurable. System objects (0x0000–0x1FFF) are runtime-managed.
5. **PDO padding** — entries with `index: "0x0000"` are padding: excluded from channel lists but preserved in persisted PDOs for correct byte offsets.
6. **Repository v2 migration** — old v1 (metadata-only) auto-migrates to v2 (with device summaries) on first load.
7. **Editor caching** — editor models are cached by `meta.name`. When removing a device, its tab/editor must be explicitly closed to avoid stale `deviceId` references on re-add.
