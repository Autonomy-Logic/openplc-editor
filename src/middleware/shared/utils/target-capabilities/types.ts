/**
 * Per-target capability matrix. Drives every UI affordance, build-flow
 * behavior, and runtime feature gate that depends on which board the
 * project is currently targeting.
 *
 * Two reasons this isn't `PlatformCapabilities` (which already exists
 * in middleware):
 *
 *   - `PlatformCapabilities` describes the *host* (desktop vs web vs
 *     test). Stable across the whole editor session.
 *   - `TargetCapabilities` describes the *currently selected board*.
 *     Changes every time the user picks a different target.
 *
 * Both byte-identical between openplc-editor and openplc-web. The
 * platforms differ only in *how* they obtain a BoardInfo (hals.json
 * + VPP merger on desktop; orchestrator devices on web), not in how
 * its capabilities are read.
 */

/**
 * Wire protocols a target can speak to the debugger.
 *
 *   - modbus-serial: Modbus RTU over USB / virtual serial. Used by
 *     Arduino targets and the in-process Simulator.
 *   - modbus-tcp:    Modbus TCP. Used by Runtime v3 and Arduino with
 *     an ethernet shield.
 *   - websocket:     Runtime v4 native debug channel.
 *
 * All three paths share the same payload protocol; only the
 * transport differs.
 */
export type DebuggerTransport = 'modbus-serial' | 'modbus-tcp' | 'websocket'

/**
 * Per-target OPC-UA server dimensions for the baremetal runtime.
 *
 * A capability block rather than runtime constants because only the VPP knows
 * the silicon: a part without crypto accelerator, TRNG or RTC builds with
 * encryption and certificates out. Every field lands in the generated
 * `src/opcua_config.h` as an `OPCUA_*` define.
 *
 * OPC-UA Part 6 6.7.1 requires an 8192-byte chunk in each direction, so each
 * session costs 16 KB; `maxSessions` is the expensive dimension.
 */
export interface OpcUaTargetProfile {
  /** Bytes of the static arena that backs `UA_malloc` / `UA_free`. A fixed arena
   *  rather than the newlib heap: a hard cap by construction, it overflows at
   *  link time rather than in the field, and it cannot fragment the user
   *  program's heap. */
  arenaBytes: number

  /** Concurrent OPC-UA sessions. 16 KB of protocol-mandated buffers each —
   *  the dominant RAM term. Default 1. */
  maxSessions: number

  /** RAM slots for materialising flash-resident nodes on demand. What has to be
   *  in RAM is how many nodes are held at once, which the operation limits bound. */
  nodePoolSlots: number

  /** OPC-UA `ServerCapabilities.OperationLimits`, published so conformant
   *  clients split their own requests, and enforced so the rest get
   *  `Bad_TooManyOperations` instead of exhausting the arena. */
  maxNodesPerRead: number
  maxNodesPerWrite: number
  maxNodesPerBrowse: number
  /** References returned per node before the client must continue with
   *  `BrowseNext` and a continuation point. */
  maxReferencesPerNode: number
  /** Longest array a single node may expose. An array node is the one case where
   *  a value must be materialised whole, so it needs a real bound. */
  maxArrayLength: number

  /** Highest security mode the target can sustain. `'none'` keeps mbedTLS out of
   *  the link entirely; anything above it requires `hw.trng`. */
  security: 'none' | 'sign' | 'sign-and-encrypt'

  /** X.509 server certificate + client trust list. Requires `hw.rtc`:
   *  `notBefore` / `notAfter` cannot be checked against an uptime counter. */
  certificates: boolean

  /** Data-change subscriptions (the Micro Embedded Device profile's addition
   *  over Nano). Off means Nano only — clients must poll. */
  subscriptions: boolean

  /** PBKDF2-HMAC-SHA256 work factor for username/password auth. Only meaningful
   *  when `passwordScheme` is `pbkdf2-sha256`; 600 000 is the OWASP figure and
   *  what Runtime v4 uses. */
  kdfIterations: number

  /** How the build turns a project's plaintext password into what this target
   *  stores and compares against. A device property, not an editor preference.
   *
   *  - `pbkdf2-sha256` — the string Runtime v4 consumes. The default.
   *  - `plain` — for parts with no crypto acceleration, where PBKDF2 at a secure
   *    iteration count costs seconds of stalled scan. */
  passwordScheme: 'pbkdf2-sha256' | 'plain'

  /** Hardware facts about the part. These gate the fields above; they are
   *  not user preferences. */
  hw: {
    sha256: boolean
    aes: boolean
    /** Public-key accelerator (RSA / ECC). Without it a Basic256Sha256
     *  handshake is software RSA-2048. */
    pk: boolean
    trng: boolean
    rtc: boolean
  }
}

/**
 * Baremetal S7Comm server dimensions, the same role `OpcUaTargetProfile` plays.
 * Smaller because S7 has no address space, node ids, sessions or security
 * handshake: a request names (area, db, offset, length) and the server answers
 * with bytes.
 */
export interface S7TargetProfile {
  /** Concurrent S7 connections; the expensive dimension. Each costs a
   *  receive/transmit PDU pair, so RAM is `2 * pduSize` per client. Runtime v4
   *  allows 32 as a Linux process with a thread each. */
  maxClients: number

  /** Negotiated S7 PDU ceiling, 240..960. 240 is what an S7-300 offers and what
   *  every client copes with. The server answers a client's proposal with the
   *  smaller of the two, so raising this never breaks a client that wanted less. */
  pduSize: number

  /** Ceiling on data blocks, enforced by the editor before the build rather
   *  than discovered on a device that stops answering. Flash, not RAM: the
   *  area table is `const`. v4 allows 64. */
  maxDataBlocks: number

  /** Build the System Status List / identification service at all. Many clients
   *  query SZL to identify the CPU before doing anything else and some refuse to
   *  connect without it, so it is a capability rather than an assumption. */
  szl: boolean

  /** Serve Write Var at all. A read-only server is cheaper and, for a protocol
   *  with no authentication, often the right default on a plant network. The
   *  refusal is a proper S7 error, not a dropped connection. */
  writeEnabled: boolean

  /** Mapping types this target's S7 server can address. Bare metal declares an
   *  array for seven of the fourteen; v4's plugin accepts all. A block naming
   *  anything else is dropped before the build, not on the device. */
  buffers: readonly string[]
}

/**
 * A display the board drives itself. Buffer sizes left out take the defaults in `hmi-panel.ts`, which
 * `resolveTargetCapabilities` fills in.
 */
export interface HmiPanelCapability {
  /** Panel width in pixels. */
  width: number
  /** Panel height in pixels. */
  height: number
  /** Integer UI scale, at least 1. */
  density: number
  touch: boolean
  /** Pixel format the panel takes; the board's HAL converts the RGBA bands to it. */
  colorFormat: 'rgb565' | 'rgb666' | 'rgb888'
  /**
   * The touch panel reports raw readings that need calibrating (resistive panels): the HAL implements
   * `hmi_panel_read_touch_raw` and `hmi_panel_store_read`/`_write`, and the core's calibration screen maps them.
   */
  touchCalibration?: boolean
  /** Static display-list capacity in bytes. */
  displayListBytes?: number
  /** Static glyph cache in bytes. */
  glyphCacheBytes?: number
  /** Static band buffer in bytes. */
  bandBytes?: number
}

/** MQTT client dimensions of a target. Every key lands in the firmware as the define `MQTT_PROFILE_DEFINES` names. */
export interface MqttTargetProfile {
  /** Concurrent broker connections. */
  maxConnections: number
  /** Subscriptions each connection holds at once. */
  maxSubscriptionsPerConnection: number
  /** Messages each subscription queues before it counts a loss. */
  queueDepth: number
  /** Largest payload the client sends or receives, in bytes. */
  maxPayloadBytes: number
  /** Length of topics, filters, broker, client ID, username, password and certificate names, in bytes. */
  stringLength: number
  /** Length of the client private key, in bytes. */
  privateKeyLength: number
  /** The target can open TLS connections. */
  tls: boolean
  /** Connections that may use TLS at once: 0 without TLS, else 1 to `maxConnections`. */
  maxTlsConnections: number
}

export interface TargetCapabilities {
  /* ---------------------------------------------------------------
   * Address producers — sources that allocate IEC addresses and
   * therefore participate in the address pool when their target is
   * active. Switching to a target where a producer is `false` makes
   * the addresses it would have claimed available again.
   * --------------------------------------------------------------- */

  /** Arduino-style fixed-address pin mapping (hardware-bound). */
  pinMapping: boolean

  /** VPP module slots (e.g. SLM-RP4 backplane modules). */
  vppIo: boolean

  /** The target runs a Modbus TCP master, so a remote device can poll a slave
   *  over the network. On baremetal a VPP manifest raises it. */
  modbusTcpMaster: boolean

  /** The target runs a Modbus RTU master over a UART. On baremetal the family
   *  can; the master profile narrows it to boards with a UART besides the
   *  debugger's. A VPP manifest cannot set it (the resolver ignores it on a VPP
   *  board); built-in hals.json entries do. */
  modbusRtuMaster: boolean

  /** EtherCAT slaves. */
  ethercat: boolean

  /* ---------------------------------------------------------------
   * Server protocols — expose existing IEC addresses to external
   * clients. They don't produce addresses, so they don't enter the
   * address pool, but they're gated the same way feature-wise.
   *
   * The Simulator reports `true` for every server even though it
   * runs them as no-ops at the bytecode level. The rationale is
   * UX: a project authored for Runtime v4 shouldn't drop its
   * server config when the user picks Simulator to test it.
   * --------------------------------------------------------------- */

  modbusTcpServer: boolean

  /** The target can serve Modbus as an RTU slave over one of its hardware
   *  UARTs. Only the baremetal firmware does: `ModbusSlave.cpp` compiles a
   *  serial transport under `MBSERIAL`, while the Runtime v4 slave plugin is
   *  a TCP listener with no serial path at all.
   *
   *  Separate from `modbusTcpServer` rather than folded into it because the
   *  unified server screen offers a transport selector, and "which transports"
   *  is exactly the question it asks the target. A board reporting both gets
   *  the selector; a board reporting one gets that one, with no control to
   *  choose from a set of one. */
  modbusRtuServer: boolean

  opcuaServer: boolean
  s7Server: boolean

  /** Sockets the baremetal network stack can hold open at once, as the VPP
   *  manifest declares them; `null` where nothing declares a count. */
  networkSockets: number | null

  /** Baremetal OPC-UA server dimensions. Meaningful only where `opcuaServer` is
   *  true and the target compiles the baremetal runtime. Optional so a VPP
   *  declares only what it overrides; `resolveTargetCapabilities` fills the rest
   *  from `DEFAULT_OPCUA_PROFILE`. */
  opcua?: OpcUaTargetProfile

  /** Baremetal S7Comm server dimensions. Meaningful only where `s7Server` is
   *  true and the target compiles the baremetal runtime. Optional so a VPP
   *  declares only what it overrides; `resolveTargetCapabilities` fills the rest
   *  from `DEFAULT_S7_PROFILE`. */
  s7?: S7TargetProfile

  /** The target runs the MQTT client function blocks. Absent reads as false. */
  mqttClient?: boolean

  /** MQTT client dimensions, present only where `mqttClient` is true; `resolveTargetCapabilities` takes them from the
   *  target's preset, or on an `arduino-cli` board from `mqttBoardProfile`, never from a board package. */
  mqtt?: MqttTargetProfile

  /** The board's local display, or null when it has none. Absent reads as none. */
  hmi?: HmiPanelCapability | null

  /** The target serves the HMI's heavy data widgets (alarm list, event log): offered in the designer's palette and
   *  accepted by the HMI build. Declared per device by a VPP; on in the plain Runtime v4 preset. */
  hmiDataWidgets: boolean

  /* ---------------------------------------------------------------
   * Build / runtime behavior
   * --------------------------------------------------------------- */

  /** Which wire protocols the target supports for the debugger. */
  debuggerTransports: DebuggerTransport[]

  /** Python function blocks compile and run on the target (Runtime
   *  v3 / v4 and the Simulator run them; Arduino-CLI targets reject
   *  them at build time). */
  pythonFunctionBlocks: boolean

  /** Monaco surfaces Arduino API completions when authoring C
   *  blocks. Arduino-CLI targets + Simulator (mega-based). */
  arduinoApiCompletions: boolean

  /** Runtime v4 stats panel (scan cycle, plugin stats, EtherCAT
   *  stats when applicable). VPP packages can layer their own stats
   *  on top via their screen-definition mechanism; that lives on the
   *  manifest, not here. */
  hasRuntimeStats: boolean

  /** Target is the built-in in-process Simulator. Distinct from
   *  `PlatformCapabilities.hasInProcessSimulator`, which is about
   *  whether the host *can* run a simulator. */
  isInProcessSimulator: boolean

  /** Target implements the runtime run/stop state machine, so the
   *  Start/Stop control is meaningful.  Runtime v3 AND v4 drive it over
   *  the same REST API (`/api/start-plc`, `/api/stop-plc`, both
   *  JWT-authenticated); arduino-cli targets drive it over the device
   *  connection (Modbus FC 0x4b).  Only the Simulator is excluded, and
   *  only because it keeps its dedicated start/stop path.
   *
   *  Runtime v3 having its own web UI is NOT a reason to exclude it: the
   *  editor's REST access is unaffected by that, the editor has shipped
   *  this button working against v3, and gating it off here made Start /
   *  Stop a silent no-op on a target where it had always worked. */
  plcStateControl: boolean

  /** The target's runtime ships a BUILT-IN retain store the project can
   *  configure — the file-backed one in runtime v4. True only there: on
   *  baremetal the store is whatever the board's driver provides and nothing in
   *  the project can point it anywhere, so a Persistent Storage screen would
   *  offer settings no one reads.
   *
   *  This gates the SCREEN, offline and with no device attached. It is not the
   *  same question as whether retention works at all — a VPP shipping its own
   *  store gives a target retention while declaring
   *  `hidesNativeScreens: ['persistent-storage']`, which removes the screen and
   *  suppresses `retain.conf` so the vendor's driver is the only store. */
  nativeRetainStore: boolean

  /** Upload happens over a local connection (USB / loopback) and
   *  doesn't require a separate "Connect" step. Arduino-CLI + the
   *  in-process Simulator. Runtime v3 / v4 require an established
   *  network connection. */
  directUsbUpload: boolean

  /** The selected board's VPP is sold as a licensed product, so the
   *  licensing flow runs for it.  Flows verbatim from the VPP manifest's
   *  `device.capabilities.isLicensable`, exactly like `vppIo`.
   *
   *  This is THE gate on the whole flow, and the reason it is a
   *  capability rather than an inference: when it is `false` a connect is
   *  an ordinary connect — no anchor read beyond the usual
   *  classification, no license FCs, no backend call. Every board that
   *  does not declare it is `false`, which is every built-in hals.json
   *  board, plain Runtime v3/v4, Linux, Arduino, and the Simulator.
   *
   *  There is deliberately NO companion "can this board store a licence"
   *  capability. Every licensable VPP targets hardware that persists a
   *  licence across a reboot — that is a product rule, not something a
   *  manifest gets to vary — so the answer would be `true` wherever
   *  `isLicensable` is true and irrelevant everywhere else. What the
   *  build actually needs is the storage SOURCE, which travels as
   *  `BoardBuildInfo.licenseStoreFiles`; a second derived boolean on top
   *  of it bought one diagnostic sentence and one more way for two
   *  representations of one fact to disagree.
   *
   *  A licensable board that answers `LIC_UNSUPPORTED` on the wire is
   *  therefore a FIRMWARE fault (built without the backend), never a
   *  hardware limitation — and the flow says exactly that. */
  isLicensable: boolean
}

/** The flags that decide which producers claim IEC addresses. */
export type AddressProducerCapabilities = Pick<
  TargetCapabilities,
  'pinMapping' | 'vppIo' | 'modbusTcpMaster' | 'modbusRtuMaster' | 'ethercat'
>

/**
 * The servers a target actually runs — which decides whether their configured
 * exposure reaches the device at all.
 *
 * Separate from `AddressProducerCapabilities` because the two answer different
 * questions and one is not a superset of the other. A producer PUTS something
 * at an address; a server PUBLISHES what is already there. The image needs
 * both, and a target can have either without the other.
 *
 * It matters because a server config outlives a target change. Retarget a
 * project from Runtime v4 to a bare-metal board and `servers` stays in
 * project.json — it is only hidden in the UI — so without this the `MAX_*`
 * macros are sized from a slave config that board will never run.
 */
export type ServerCapabilities = Pick<TargetCapabilities, 'modbusTcpServer' | 'opcuaServer' | 's7Server' | 's7'>
