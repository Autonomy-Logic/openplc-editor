import { z } from 'zod'

import { zodFBDFlowSchema, zodLadderFlowSchema } from '../../../../middleware/shared/ports/flow-schemas'
// One source of truth for the IEC base-type list: the canonical
// schema lives in `middleware/shared/ports/plc-schemas` and is
// derived from strucpp's `iec-types.json`.  It accepts any case on
// input and normalises to the canonical uppercase form, which is
// what makes load / save round-trips case-insensitive (legacy
// `'real'` files keep loading, modern `'REAL'` files too).
//
// Re-importing here — rather than redefining the list — guarantees
// the save / load schemas stay in sync with the runtime UI's idea
// of "what's an IEC base type."  The previous local lowercase enum
// drifted from the runtime uppercase one and caused projects to
// fail validation on open.
import { baseTypeSchema } from '../../../../middleware/shared/ports/plc-schemas'
import type { ImageTableKey } from '../../../../middleware/shared/utils/io-image/tables'
import { IMAGE_TABLES } from '../../../../middleware/shared/utils/io-image/tables'

type BaseType = z.infer<typeof baseTypeSchema>

const PLCArrayDatatypeSchema = z.object({
  name: z.string(),
  derivation: z.literal('array'),
  baseType: z.discriminatedUnion('definition', [
    z.object({
      definition: z.literal('base-type'),
      value: baseTypeSchema,
    }),
    z.object({
      definition: z.literal('user-data-type'),
      value: z.string(),
    }),
  ]),
  initialValue: z.string().optional(),
  dimensions: z.array(z.object({ dimension: z.string() })),
})

const PLCEnumeratedDatatypeSchema = z.object({
  name: z.string(),
  derivation: z.literal('enumerated'),
  initialValue: z.string().optional(),
  values: z.array(z.object({ description: z.string() })),
})

const PLCStructureVariableSchema = z.object({
  name: z.string(),
  type: z.discriminatedUnion('definition', [
    z.object({
      definition: z.literal('base-type'),
      value: baseTypeSchema,
    }),
    z.object({
      definition: z.literal('user-data-type'),
      value: z.string(),
    }),
    z.object({
      definition: z.literal('array'),
      value: z.string(),
      data: z.object({
        /** This must also include the data types created by the user */
        baseType: z.discriminatedUnion('definition', [
          z.object({
            definition: z.literal('base-type'),
            value: baseTypeSchema,
          }),
          z.object({
            definition: z.literal('user-data-type'),
            value: z.string(),
          }),
        ]),
        dimensions: z.array(z.object({ dimension: z.string() })),
      }),
    }),
    z.object({
      /**
       * This should be omitted at variable table type options
       */
      definition: z.literal('derived'),
      value: z.string(),
    }),
  ]),
  initialValue: z
    .object({
      simpleValue: z.object({
        value: z.string(),
      }),
    })
    .optional(),
  // Preserved through load — the .dt serializer emits it as a
  // trailing (* … *) comment; omitting it here strips it on open.
  documentation: z.string().optional(),
})
const PLCStructureDatatypeSchema = z.object({
  name: z.string(),
  derivation: z.literal('structure'),
  variable: z.array(PLCStructureVariableSchema),
})

type PLCEnumeratedDatatype = z.infer<typeof PLCEnumeratedDatatypeSchema>
type PLCArrayDatatype = z.infer<typeof PLCArrayDatatypeSchema>
type PLCStructureDatatype = z.infer<typeof PLCStructureDatatypeSchema>
type PLCStructureVariable = z.infer<typeof PLCStructureVariableSchema>

const PLCDataTypeSchema = z.discriminatedUnion('derivation', [
  PLCStructureDatatypeSchema,
  PLCEnumeratedDatatypeSchema,
  PLCArrayDatatypeSchema,
])

type PLCDataType = z.infer<typeof PLCDataTypeSchema>

const PLCVariableSchema = z.object({
  name: z.string(),
  class: z.enum(['input', 'output', 'inOut', 'external', 'local', 'temp', 'global']).optional(),
  type: z.discriminatedUnion('definition', [
    z.object({
      definition: z.literal('base-type'),
      value: baseTypeSchema,
    }),
    z.object({
      definition: z.literal('user-data-type'),
      value: z.string(),
    }),
    z.object({
      definition: z.literal('array'),
      value: z.string(),
      data: z.object({
        /** This must also include the data types created by the user */
        baseType: z.discriminatedUnion('definition', [
          z.object({
            definition: z.literal('base-type'),
            value: baseTypeSchema,
          }),
          z.object({
            definition: z.literal('user-data-type'),
            value: z.string(),
          }),
        ]),
        dimensions: z.array(z.object({ dimension: z.string() })),
      }),
    }),
    z.object({
      definition: z.literal('derived'),
      value: z.string(),
    }),
  ]),
  /**
   * The variable's binding. Single-field model: holds EITHER an alias name
   * (bound to a producer channel) OR a literal IEC address the user typed
   * (`%QX0.0`). Empty = unlocated. Alias→address resolution happens at
   * compile time; a manual literal is honoured verbatim. Legacy projects
   * that carried a separate `alias` field are migrated on load (the alias
   * name is folded into `location`).
   */
  location: z.string(),
  initialValue: z.string().or(z.null()).optional(),
  documentation: z.string(),
  debug: z.boolean().optional(),
  /**
   * IEC block qualifier — the variables table's **Flags** column.
   *
   * Optional, so every project written before this field existed still
   * validates: absent means a plain `VAR`, which is IEC's NON_RETAIN default
   * and exactly what those projects meant. One field rather than two booleans
   * because CONSTANT and RETAIN are mutually exclusive — the invalid pair is
   * unrepresentable instead of merely rejected.
   */
  flag: z.enum(['constant', 'retain']).optional(),
})

type PLCVariable = z.infer<typeof PLCVariableSchema>
const PLCGlobalVariableSchema = PLCVariableSchema
type PLCGlobalVariable = z.infer<typeof PLCGlobalVariableSchema>

const PLCTaskSchema = z.object({
  name: z.string(), // TODO: This should be homologate. Concept: An unique identifier for the task object.
  triggering: z.enum(['Cyclic', 'Interrupt']),
  interval: z.string(), // TODO: Must have a regex validation for this. Probably a new modal must be created to handle this.
  priority: z.number(), // TODO: implement this validation. This must be a positive integer from 0 to 100
})

type PLCTask = z.infer<typeof PLCTaskSchema>

const bodySchema = z.discriminatedUnion('language', [
  z.object({
    language: z.literal('il'),
    value: z.string(),
  }),
  z.object({
    language: z.literal('st'),
    value: z.string(),
  }),
  z.object({
    language: z.literal('ld'),
    value: zodLadderFlowSchema,
  }),
  z.object({
    language: z.literal('sfc'),
    value: z.string(),
  }),
  z.object({
    language: z.literal('fbd'),
    value: zodFBDFlowSchema,
  }),
  z.object({
    language: z.literal('python'),
    value: z.string(),
  }),
  z.object({
    language: z.literal('cpp'),
    value: z.string(),
  }),
])

type BodySchema = z.infer<typeof bodySchema>
//
const PLCFunctionSchema = z.object({
  language: z.enum(['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp']),
  name: z.string(),
  returnType: z.union([baseTypeSchema, z.string()]),
  /** Array of variable - will be implemented */
  variables: z.array(PLCVariableSchema),
  body: bodySchema,
  documentation: z.string(),
  /** Raw unparsed variables text - used to preserve user input even if it doesn't parse correctly */
  variablesText: z.string().optional(),
})

type PLCFunction = z.infer<typeof PLCFunctionSchema>

const PLCProgramSchema = z.object({
  language: z.enum(['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp']),
  name: z.string(),
  /** Array of variable - will be implemented */
  variables: z.array(PLCVariableSchema),
  body: bodySchema,
  documentation: z.string(),
  /** Raw unparsed variables text - used to preserve user input even if it doesn't parse correctly */
  variablesText: z.string().optional(),
})

type PLCProgram = z.infer<typeof PLCProgramSchema>

const PLCInstanceSchema = z.object({
  name: z.string(), // TODO: This should be homologate. Concept: An unique identifier for the instance object.
  task: z.string(), // TODO: Implement this validation. This task must be one of the objects in the "tasks" array defined right above.
  program: z.string(), // TODO: Implement this validation. This program must be one of the user's defined pou of program type.
})

type PLCInstance = z.infer<typeof PLCInstanceSchema>

const PLCFunctionBlockSchema = z.object({
  language: z.enum(['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp']),
  name: z.string(),
  /** Array of variable - will be implemented */
  variables: z.array(PLCVariableSchema),
  body: bodySchema,
  documentation: z.string(),
  /** Raw unparsed variables text - used to preserve user input even if it doesn't parse correctly */
  variablesText: z.string().optional(),
})

type PLCFunctionBlock = z.infer<typeof PLCFunctionBlockSchema>

const PLCPouSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('program'),
    data: PLCProgramSchema,
  }),
  z.object({
    type: z.literal('function'),
    data: PLCFunctionSchema,
  }),
  z.object({
    type: z.literal('function-block'),
    data: PLCFunctionBlockSchema,
  }),
])
type PLCPou = z.infer<typeof PLCPouSchema>

const PLCConfigurationSchema = z.object({
  resource: z.object({
    tasks: z.array(PLCTaskSchema),
    instances: z.array(PLCInstanceSchema),
    globalVariables: z.array(PLCVariableSchema.omit({ class: true })),
  }),
})
type PLCConfiguration = z.infer<typeof PLCConfigurationSchema>

const PLCServerProtocolSchema = z.enum(['modbus-tcp', 's7comm', 'ethernet-ip', 'opcua'])
type PLCServerProtocol = z.infer<typeof PLCServerProtocolSchema>

/**
 * Every segment and every count is OPTIONAL, and absent is not zero.
 *
 * Absent means "publish whatever the image turns out to be"; a number is a
 * request that sizes the area. The screen persists only what was edited, so a
 * server with one count set is the ordinary shape on disk -- requiring all
 * seven here dropped the whole server at parse time, and the build then
 * reported that nothing produced the addresses it serves.
 */
const ModbusSlaveBufferMappingSchema = z.object({
  holdingRegisters: z
    .object({
      qwCount: z.number().optional(),
      mwCount: z.number().optional(),
      mdCount: z.number().optional(),
      mlCount: z.number().optional(),
    })
    .optional(),
  coils: z
    .object({
      qxBits: z.number().optional(),
      mxBits: z.number().optional(),
    })
    .optional(),
  discreteInputs: z
    .object({
      ixBits: z.number().optional(),
    })
    .optional(),
  inputRegisters: z
    .object({
      iwCount: z.number().optional(),
    })
    .optional(),
})
type ModbusSlaveBufferMapping = z.infer<typeof ModbusSlaveBufferMappingSchema>

// Wire transports a Modbus endpoint answers on. Shared by the slave (server)
// and the master (remote device): the same two wires carry both roles, and the
// unified server screen is modelled on the master's transport selector.
const ModbusTransportTypeSchema = z.enum(['tcp', 'rtu'])
type ModbusTransportType = z.infer<typeof ModbusTransportTypeSchema>

// Modbus RTU parity settings
const ModbusParitySchema = z.enum(['N', 'E', 'O'])
type ModbusParity = z.infer<typeof ModbusParitySchema>

const ModbusSlaveConfigSchema = z.object({
  enabled: z.boolean(),
  /**
   * Transports this server answers on. RTU and TCP together are ONE server with
   * two transports, never two servers, so this is a set rather than the single
   * `transport` the master carries -- a master dials one endpoint, a server
   * listens on everything it was given.
   *
   * Absent means TCP, which is what every project saved before baremetal gained
   * a real `PLCServer` implies: Runtime v4 serves TCP and nothing else.
   */
  transports: z.array(ModbusTransportTypeSchema).optional(),
  networkInterface: z.string(),
  // Reaches `#define MBTCP_PORT` verbatim, so it is bounded like every sibling
  // port in this file. A project file not authored by the screen -- the very
  // population the migration exists for -- is the only way an unbounded value
  // could arrive.
  port: z.number().int().min(1).max(65535),
  /**
   * Slave id this server answers to. Meaningful on RTU, where it is the only
   * addressing there is; on TCP the MBAP unit id is a gateway routing field and
   * is deliberately not filtered on.
   *
   * 1-247 is the addressable range the screen enforces. `0` is the broadcast
   * address, which a server must never answer on, and 248-255 are reserved.
   */
  slaveId: z.number().int().min(1).max(247).optional(),
  // RTU wiring, mirroring the master's serial half. Absent on a TCP-only
  // server, and absent on baremetal when the RTU shares the editor's default
  // port, where the package owns the port's speed.
  serialPort: z.string().optional(),
  baudRate: z.number().int().positive().optional(),
  parity: ModbusParitySchema.optional(),
  stopBits: z.number().int().min(1).max(2).optional(),
  dataBits: z.number().int().min(7).max(8).optional(),
  bufferMapping: ModbusSlaveBufferMappingSchema.optional(),
})
type ModbusSlaveConfig = z.infer<typeof ModbusSlaveConfigSchema>

// S7Comm Buffer Type Enumeration
/* The tables an S7comm data block may be mapped onto are the tables the
 * runtime HAS, so the list is derived rather than transcribed. A table added
 * to the runtime and forgotten here would be a block the user cannot declare;
 * one removed and forgotten would be a block that sizes storage that is gone.
 *
 * `z.enum` needs a non-empty tuple literal, hence the cast on the spread. */
const S7CommBufferTypeSchema = z.enum(IMAGE_TABLES.map((table) => table.key) as [ImageTableKey, ...ImageTableKey[]])
type S7CommBufferType = z.infer<typeof S7CommBufferTypeSchema>

// S7Comm Server Settings Schema
const S7CommServerSettingsSchema = z.object({
  enabled: z.boolean(),
  bindAddress: z.string(),
  port: z.number().min(1).max(65535),
  maxClients: z.number().min(1).max(1024),
  workIntervalMs: z.number().min(1).max(10000),
  sendTimeoutMs: z.number().min(100).max(60000),
  recvTimeoutMs: z.number().min(100).max(60000),
  pingTimeoutMs: z.number().min(1000).max(300000),
  pduSize: z.number().min(240).max(960),
})
type S7CommServerSettings = z.infer<typeof S7CommServerSettingsSchema>

// S7Comm PLC Identity Schema
const S7CommPlcIdentitySchema = z.object({
  name: z.string().max(64),
  moduleType: z.string().max(64),
  serialNumber: z.string().max(64),
  copyright: z.string().max(64),
  moduleName: z.string().max(64),
})
type S7CommPlcIdentity = z.infer<typeof S7CommPlcIdentitySchema>

// S7Comm Buffer Mapping Schema
const S7CommBufferMappingSchema = z.object({
  type: S7CommBufferTypeSchema,
  // 65535, not 1023: 1023 was the runtime's old fixed BUFFER_SIZE, copied
  // here as if it were a property of S7comm. The image is sized from the
  // project now, so the only ceiling left is the ABI's own — a located
  // variable's index is a uint16 (CON03, strucpp_abi.hpp), which makes 65535
  // the highest addressable element. The bound stays: an unbounded start
  // buffer would be a number with no meaning rather than a freedom.
  startBuffer: z.number().min(0).max(65535),
  bitAddressing: z.boolean(),
})
type S7CommBufferMapping = z.infer<typeof S7CommBufferMappingSchema>

// S7Comm Data Block Schema
const S7CommDataBlockSchema = z.object({
  dbNumber: z.number().min(1).max(65535),
  description: z.string().max(128),
  sizeBytes: z.number().min(1).max(65536),
  mapping: S7CommBufferMappingSchema,
})
type S7CommDataBlock = z.infer<typeof S7CommDataBlockSchema>

// S7Comm System Area Schema
const S7CommSystemAreaSchema = z.object({
  enabled: z.boolean(),
  sizeBytes: z.number().min(1).max(65536),
  mapping: S7CommBufferMappingSchema.optional(),
})
type S7CommSystemArea = z.infer<typeof S7CommSystemAreaSchema>

// S7Comm System Areas Container Schema
const S7CommSystemAreasSchema = z.object({
  peArea: S7CommSystemAreaSchema.optional(),
  paArea: S7CommSystemAreaSchema.optional(),
  mkArea: S7CommSystemAreaSchema.optional(),
})
type S7CommSystemAreas = z.infer<typeof S7CommSystemAreasSchema>

// S7Comm Logging Schema
const S7CommLoggingSchema = z.object({
  logConnections: z.boolean(),
  logDataAccess: z.boolean(),
  logErrors: z.boolean(),
})
type S7CommLogging = z.infer<typeof S7CommLoggingSchema>

// Complete S7Comm Slave Config Schema
const S7CommSlaveConfigSchema = z.object({
  server: S7CommServerSettingsSchema,
  plcIdentity: S7CommPlcIdentitySchema.optional(),
  dataBlocks: z.array(S7CommDataBlockSchema).max(64),
  systemAreas: S7CommSystemAreasSchema.optional(),
  logging: S7CommLoggingSchema.optional(),
})
type S7CommSlaveConfig = z.infer<typeof S7CommSlaveConfigSchema>

// ═══════════════════════════════════════════════════════════════════════════
// OPC-UA Server Configuration Types
// ═══════════════════════════════════════════════════════════════════════════

// OPC-UA Security Policy Enumeration
const OpcUaSecurityPolicySchema = z.enum(['None', 'Basic128Rsa15', 'Basic256', 'Basic256Sha256'])
type OpcUaSecurityPolicy = z.infer<typeof OpcUaSecurityPolicySchema>

// OPC-UA Security Mode Enumeration
const OpcUaSecurityModeSchema = z.enum(['None', 'Sign', 'SignAndEncrypt'])
type OpcUaSecurityMode = z.infer<typeof OpcUaSecurityModeSchema>

// OPC-UA Authentication Method Enumeration
const OpcUaAuthMethodSchema = z.enum(['Anonymous', 'Username', 'Certificate'])
type OpcUaAuthMethod = z.infer<typeof OpcUaAuthMethodSchema>

// OPC-UA User Role Enumeration
const OpcUaUserRoleSchema = z.enum(['viewer', 'operator', 'engineer'])
type OpcUaUserRole = z.infer<typeof OpcUaUserRoleSchema>

// OPC-UA Security Profile Schema
const OpcUaSecurityProfileSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(64),
  enabled: z.boolean(),
  securityPolicy: OpcUaSecurityPolicySchema,
  securityMode: OpcUaSecurityModeSchema,
  authMethods: z.array(OpcUaAuthMethodSchema).min(1),
  /** Role granted to Anonymous sessions on this profile. An anonymous client
   *  carries no identity, so the role it maps to must be stated explicitly
   *  rather than inferred. Defaults to the least-privilege 'viewer'
   *  (read-only); an administrator raises it deliberately to allow anonymous
   *  writes. Only meaningful when authMethods includes 'Anonymous'. Optional
   *  for backward compatibility with projects authored before this field —
   *  those are treated as 'viewer'. */
  anonymousRole: OpcUaUserRoleSchema.optional(),
})
type OpcUaSecurityProfile = z.infer<typeof OpcUaSecurityProfileSchema>

// OPC-UA Trusted Certificate Schema
const OpcUaTrustedCertificateSchema = z.object({
  id: z.string().min(1).max(64),
  pem: z.string(),
  subject: z.string().optional(),
  validFrom: z.string().optional(),
  validTo: z.string().optional(),
  fingerprint: z.string().optional(),
})
type OpcUaTrustedCertificate = z.infer<typeof OpcUaTrustedCertificateSchema>

/** One entry of the project certificate list: a name MQTT_CLIENT refers to and its PEM text, both as typed. */
const PLCProjectCertificateSchema = z.object({
  name: z.string(),
  pem: z.string(),
})
type PLCProjectCertificate = z.infer<typeof PLCProjectCertificateSchema>

// OPC-UA User Schema
const OpcUaUserSchema = z.object({
  id: z.string(),
  type: z.enum(['password', 'certificate']),
  username: z.string().nullable(),
  /** The password, in the clear. Deliberate: how a credential is stored is a
   *  device property, so the build derives it, and to derive it the build needs
   *  the password. A project file containing OPC-UA users is therefore a secret
   *  and must be handled as one. */
  password: z.string().nullable().optional(),
  /** Legacy: a pre-hashed credential from a project authored before the build
   *  took over derivation. Passed through untouched so existing Runtime v4
   *  projects keep working; it cannot be re-derived for another target, so the
   *  build warns when one is used on a target that wants a different scheme. */
  passwordHash: z.string().nullable(),
  certificateId: z.string().nullable(),
  role: OpcUaUserRoleSchema,
})
type OpcUaUser = z.infer<typeof OpcUaUserSchema>

// OPC-UA Permissions Schema (per-variable access control)
const OpcUaPermissionsSchema = z.object({
  viewer: z.enum(['r', 'w', 'rw']),
  operator: z.enum(['r', 'w', 'rw']),
  engineer: z.enum(['r', 'w', 'rw']),
})
type OpcUaPermissions = z.infer<typeof OpcUaPermissionsSchema>

// OPC-UA Field Configuration Schema (for structure fields)
// Uses z.lazy() to support recursive nested fields for complex types (FBs, structs)
interface OpcUaFieldConfig {
  fieldPath: string
  displayName: string
  /** Data type of the field. Optional for backward compatibility with existing projects. */
  datatype?: string
  permissions: OpcUaPermissions
  /** Nested fields for complex types (FB instances, nested structs). Undefined or empty for leaf fields. */
  fields?: OpcUaFieldConfig[]
}
// `initialValue` was removed in the OPC-UA STruC++ migration — the
// plugin reads the program's actual value via debug_read at server
// startup, so no per-variable default is configured anymore. The
// schema accepts (and silently drops) unknown keys via Zod's default
// passthrough behaviour, so projects saved before the removal still
// load cleanly without a migration step.
const OpcUaFieldConfigSchema: z.ZodType<OpcUaFieldConfig> = z.lazy(() =>
  z.object({
    fieldPath: z.string(),
    displayName: z.string(),
    datatype: z.string().optional(),
    permissions: OpcUaPermissionsSchema,
    fields: z.array(OpcUaFieldConfigSchema).optional(),
  }),
)

// OPC-UA Node Configuration Schema (variable/structure/array)
const OpcUaNodeConfigSchema = z.object({
  id: z.string(),
  pouName: z.string(),
  variablePath: z.string(),
  variableType: z.string(),
  nodeId: z.string(),
  browseName: z.string(),
  displayName: z.string(),
  description: z.string(),
  permissions: OpcUaPermissionsSchema,
  nodeType: z.enum(['variable', 'structure', 'array']),
  fields: z.array(OpcUaFieldConfigSchema).optional(),
  arrayLength: z.number().optional(),
  elementType: z.string().optional(),
})
type OpcUaNodeConfig = z.infer<typeof OpcUaNodeConfigSchema>

// OPC-UA Server Settings Schema
const OpcUaServerSettingsSchema = z.object({
  enabled: z.boolean(),
  name: z.string().max(128),
  applicationUri: z.string(),
  productUri: z.string(),
  bindAddress: z.string(),
  port: z.number().int().min(1).max(65535),
  endpointPath: z.string(),
})
type OpcUaServerSettings = z.infer<typeof OpcUaServerSettingsSchema>

// OPC-UA Security Configuration Schema
const OpcUaSecurityConfigSchema = z.object({
  serverCertificateStrategy: z.enum(['auto_self_signed', 'custom']),
  serverCertificateCustom: z.string().nullable(),
  serverPrivateKeyCustom: z.string().nullable(),
  trustedClientCertificates: z.array(OpcUaTrustedCertificateSchema),
})
type OpcUaSecurityConfig = z.infer<typeof OpcUaSecurityConfigSchema>

// OPC-UA Address Space Configuration Schema
const OpcUaAddressSpaceConfigSchema = z.object({
  namespaceUri: z.string(),
  nodes: z.array(OpcUaNodeConfigSchema),
})
type OpcUaAddressSpaceConfig = z.infer<typeof OpcUaAddressSpaceConfigSchema>

// Complete OPC-UA Server Configuration Schema
const OpcUaServerConfigSchema = z.object({
  server: OpcUaServerSettingsSchema,
  securityProfiles: z.array(OpcUaSecurityProfileSchema),
  security: OpcUaSecurityConfigSchema,
  users: z.array(OpcUaUserSchema),
  cycleTimeMs: z.number().int().min(10).max(10000),
  addressSpace: OpcUaAddressSpaceConfigSchema,
})
type OpcUaServerConfig = z.infer<typeof OpcUaServerConfigSchema>

const PLCServerSchema = z.object({
  name: z.string(),
  protocol: PLCServerProtocolSchema,
  modbusSlaveConfig: ModbusSlaveConfigSchema.optional(),
  s7commSlaveConfig: S7CommSlaveConfigSchema.optional(),
  opcuaServerConfig: OpcUaServerConfigSchema.optional(),
})
type PLCServer = z.infer<typeof PLCServerSchema>

// Remote Device (Modbus Master) types
const ModbusFunctionCodeSchema = z.enum(['1', '2', '3', '4', '5', '6', '15', '16'])
type ModbusFunctionCode = z.infer<typeof ModbusFunctionCodeSchema>

const ModbusErrorHandlingSchema = z.enum(['keep-last-value', 'set-to-zero'])
type ModbusErrorHandling = z.infer<typeof ModbusErrorHandlingSchema>

const ModbusIOPointSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  iecLocation: z.string(),
  alias: z.string().optional(),
})
type ModbusIOPoint = z.infer<typeof ModbusIOPointSchema>

const ModbusIOGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  functionCode: ModbusFunctionCodeSchema,
  cycleTime: z.number(),
  offset: z.string(),
  length: z.number(),
  errorHandling: ModbusErrorHandlingSchema,
  ioPoints: z.array(ModbusIOPointSchema),
})
type ModbusIOGroup = z.infer<typeof ModbusIOGroupSchema>

const ModbusTcpConfigSchema = z.object({
  // Transport type: 'tcp' (default) or 'rtu' (serial)
  transport: ModbusTransportTypeSchema.optional(),
  // TCP-specific fields (optional when using RTU)
  host: z.string().optional(),
  port: z.number().optional(),
  reconnect: z.boolean().optional(),
  // RTU-specific fields (optional when using TCP)
  serialPort: z.string().optional(),
  baudRate: z.number().optional(),
  parity: ModbusParitySchema.optional(),
  stopBits: z.number().int().min(1).max(2).optional(),
  dataBits: z.number().int().min(7).max(8).optional(),
  // Common fields
  timeout: z.number(),
  slaveId: z.number().int().min(0).max(255).optional(),
  ioGroups: z.array(ModbusIOGroupSchema),
})
type ModbusTcpConfig = z.infer<typeof ModbusTcpConfigSchema>

const PLCRemoteDeviceProtocolSchema = z.enum(['modbus-tcp', 'ethernet-ip', 'ethercat', 'profinet'])
type PLCRemoteDeviceProtocol = z.infer<typeof PLCRemoteDeviceProtocolSchema>

// ---- EtherCAT Configuration Schemas ----

const EtherCATChannelMappingSchema = z.object({
  channelId: z.string(),
  iecLocation: z.string(),
  /* `userEdited` was carried here historically; addresses are always
   * editor-allocated, so the flag was dead. Accepted but ignored on
   * load (via Zod's stripping unknown keys) to keep legacy projects
   * compatible. */
  alias: z.string().optional(),
})

const ESIDeviceRefSchema = z.object({
  repositoryItemId: z.string(),
  deviceIndex: z.number(),
})

const EtherCATStartupChecksSchema = z.object({
  checkVendorId: z.boolean(),
  checkProductCode: z.boolean(),
})

const EtherCATAddressingSchema = z.object({
  ethercatAddress: z.number().int().min(0).max(65535),
})

const EtherCATTimeoutsSchema = z.object({
  sdoTimeoutMs: z.number().int().min(0),
  initToPreOpTimeoutMs: z.number().int().min(0),
  safeOpToOpTimeoutMs: z.number().int().min(0),
})

const EtherCATWatchdogSchema = z.object({
  smWatchdogEnabled: z.boolean(),
  smWatchdogMs: z.number().int().min(0),
  pdiWatchdogEnabled: z.boolean(),
  pdiWatchdogMs: z.number().int().min(0),
})

const EtherCATDistributedClocksSchema = z.object({
  dcEnabled: z.boolean(),
  dcSyncUnitCycleUs: z.number().int().min(0),
  dcSync0Enabled: z.boolean(),
  dcSync0CycleUs: z.number().int().min(0),
  dcSync0ShiftUs: z.number().int().min(0),
  dcSync1Enabled: z.boolean(),
  dcSync1CycleUs: z.number().int().min(0),
  dcSync1ShiftUs: z.number().int().min(0),
})

const EtherCATSlaveConfigSchema = z.object({
  startupChecks: EtherCATStartupChecksSchema,
  addressing: EtherCATAddressingSchema,
  timeouts: EtherCATTimeoutsSchema,
  watchdog: EtherCATWatchdogSchema,
  distributedClocks: EtherCATDistributedClocksSchema,
  /**
   * CoE flags defaulted from the ESI, overridable in the Expert view.
   * Optional for backward compatibility; the project loader runs the one-pass migration
   * helper to fill them in from the ESI on projects saved under the earlier schema, without CoE flags or per-PDO flags.
   */
  coeFlags: z
    .object({
      pdoAssign: z.boolean(),
      pdoConfig: z.boolean(),
      completeAccess: z.boolean(),
    })
    .optional(),
})

const PersistedPdoEntrySchema = z.object({
  index: z.string(),
  subIndex: z.string(),
  bitLen: z.number(),
  name: z.string(),
  dataType: z.string(),
  dependOnSlot: z.boolean().optional(),
})

const PersistedPdoSchema = z.object({
  index: z.string(),
  name: z.string(),
  entries: z.array(PersistedPdoEntrySchema),
  dependOnSlot: z.boolean().optional(),
  assigned: z.boolean().optional(),
  /** ESI defaults carried forward on first import. */
  fixed: z.boolean().optional(),
  mandatory: z.boolean().optional(),
  sm: z.number().int().optional(),
  exclude: z.array(z.string()).optional(),
})

const PersistedChannelInfoSchema = z.object({
  channelId: z.string(),
  name: z.string(),
  direction: z.enum(['input', 'output']),
  pdoIndex: z.string(),
  entryIndex: z.string(),
  entrySubIndex: z.string(),
  dataType: z.string(),
  bitLen: z.number(),
  iecType: z.string(),
})

const SDOConfigurationEntrySchema = z.object({
  index: z.string(),
  subIndex: z.number(),
  value: z.string(),
  defaultValue: z.string(),
  dataType: z.string(),
  bitLength: z.number(),
  name: z.string(),
  objectName: z.string(),
  /** Byte-string payload (hex-encoded) sent via EtherDOG's value_bytes. */
  valueBytes: z.string().optional(),
  /** Send with CoE Complete Access. */
  completeAccess: z.boolean().optional(),
  dependOnSlot: z.boolean().optional(),
  transition: z.string().optional(),
})

const ESISlotSchema = z.object({
  name: z.string().optional(),
  minInstances: z.number().int().min(0),
  maxInstances: z.number().int().min(0),
  moduleClasses: z.array(z.string()).optional(),
  moduleIdents: z.array(z.string()).optional(),
  defaultModuleIdent: z.string().optional(),
})

const ESISlotsSpecSchema = z.object({
  slots: z.array(ESISlotSchema),
  slotIndexIncrement: z.number().int(),
  slotPdoIncrement: z.number().int(),
  downloadModuleIdentList: z.boolean(),
  downloadModuleListTransition: z.string().optional(),
  identifyModuleBy: z.string().optional(),
  maxSlotCount: z.number().int().optional(),
})

const ESIModulePdoGroupSchema = z.object({
  group: z.number().int(),
  sm: z.number().int().optional(),
  alignment: z.number().int().optional(),
  rxPdoIndex: z.string().optional(),
  txPdoIndex: z.string().optional(),
})

/**
 * CiA 402 SoftMotion axis configuration on a recognized EtherCAT drive. When
 * present and enabled, the device is treated as a SoftMotion axis: at compile
 * time the editor generates an AXIS_REF_SM3 global (named after the device),
 * located scalar globals bound to the drive's CiA 402 PDO addresses, and a
 * per-scan SM_Drive_GenericDS402 bridge. Scaling mirrors the AXIS_REF_SM3
 * fields (increments per unit = scaleFactor * scaleNum / scaleDenom).
 */
const Cia402AxisConfigSchema = z.object({
  enabled: z.boolean(),
  scaleNum: z.number(),
  scaleDenom: z.number(),
  scaleFactor: z.number(),
})

/**
 * One I/O module plugged into a modular coupler (ETG.5001). Mirror of
 * {@link ConfiguredEtherCATModule} in esi-types.ts; the Zod schema is what the project
 * loader validates against.
 */
const ConfiguredEtherCATModuleSchema = z.object({
  id: z.string(),
  slot: z.number().int().min(1),
  name: z.string(),
  ident: z.string(),
  esiModuleRef: z.object({
    repositoryItemId: z.string(),
    moduleIdent: z.string(),
  }),
  channelMappings: z.array(EtherCATChannelMappingSchema),
  channelInfo: z.array(PersistedChannelInfoSchema).optional(),
  rxPdos: z.array(PersistedPdoSchema).optional(),
  txPdos: z.array(PersistedPdoSchema).optional(),
  sdoConfigurations: z.array(SDOConfigurationEntrySchema).optional(),
  moduleClass: z.string().optional(),
  modulePdoGroup: z.number().int().optional(),
})

const ConfiguredEtherCATDeviceSchema = z.object({
  id: z.string(),
  position: z.number().optional(),
  name: z.string(),
  esiDeviceRef: ESIDeviceRefSchema,
  vendorId: z.string(),
  productCode: z.string(),
  revisionNo: z.string(),
  addedFrom: z.enum(['repository', 'scan']),
  config: EtherCATSlaveConfigSchema,
  channelMappings: z.array(EtherCATChannelMappingSchema),
  channelInfo: z.array(PersistedChannelInfoSchema).optional(),
  rxPdos: z.array(PersistedPdoSchema).optional(),
  txPdos: z.array(PersistedPdoSchema).optional(),
  slaveType: z.string().optional(),
  sdoConfigurations: z.array(SDOConfigurationEntrySchema).optional(),
  /** Present when this drive is a CiA 402 SoftMotion axis (see schema above). */
  cia402: Cia402AxisConfigSchema.optional(),
  /**
   * Modules plugged into this coupler, in slot order. Present only when the
   * underlying ESI declares a `<Slots>` block (ETG.5001 modular coupler).
   */
  modules: z.array(ConfiguredEtherCATModuleSchema).optional(),
  /**
   * True when the ESI declares a `<Slots>` block. Set once at import time so
   * the UI can offer the "Add module to slot N" affordance before any module is attached.
   */
  isModularCoupler: z.boolean().optional(),
  esiInitCmdSdos: z.array(SDOConfigurationEntrySchema).optional(),
  slotsSpec: ESISlotsSpecSchema.optional(),
  modulePdoGroups: z.array(ESIModulePdoGroupSchema).optional(),
})

const EtherCATMasterConfigSchema = z.object({
  enabled: z.boolean().optional(),
  networkInterface: z.string(),
  cycleTimeUs: z.number().int().min(100).max(100000),
  watchdogTimeoutCycles: z.number().int().min(1).max(100).optional(),
  taskPriority: z.number().int().min(1).max(31).optional(),
})
type EtherCATMasterConfig = z.infer<typeof EtherCATMasterConfigSchema>

const EthercatConfigSchema = z.object({
  masterConfig: EtherCATMasterConfigSchema.optional(),
  devices: z.array(ConfiguredEtherCATDeviceSchema),
})
type EthercatConfig = z.infer<typeof EthercatConfigSchema>

const PLCRemoteDeviceSchema = z.object({
  name: z.string(),
  protocol: PLCRemoteDeviceProtocolSchema,
  modbusTcpConfig: ModbusTcpConfigSchema.optional(),
  ethercatConfig: EthercatConfigSchema.optional(),
})
type PLCRemoteDevice = z.infer<typeof PLCRemoteDeviceSchema>

/**
 * Schema for storing debug variable flags.
 * Since POU variables are saved as text files (IEC 61131-3 format) which don't support debug flags,
 * we store the debug flags separately in project.json.
 */
const PLCDebugVariablesSchema = z
  .object({
    global: z.array(z.string()).optional(),
    pous: z.record(z.string(), z.array(z.string())).optional(),
  })
  .optional()

type PLCDebugVariables = z.infer<typeof PLCDebugVariablesSchema>

/**
 * One row of the project's per-project library enablement.  Records
 * the subset of the system-wide library pool the project pulls into
 * its compile + UI surfaces.
 *
 * `name` matches the strucpp manifest identifier used by
 * LibraryManagerModule (the same value `InstalledLibrary.name`
 * carries), so project ↔ system pool joins are O(1) on a Map.
 *
 * `version` is informational on load — name-only match against the
 * pool is the contract today; a soft warning surfaces when the
 * installed version differs.  Strict version pinning is a future
 * feature.
 *
 * Bundled / canonical libraries (every .stlib strucpp ships) are
 * always-on regardless of this field — they can't be disabled and
 * do not need to be listed here.  Only opt-in libraries belong in
 * this array.
 */
const PLCProjectLibraryRefSchema = z.object({
  name: z.string(),
  version: z.string(),
})
type PLCProjectLibraryRef = z.infer<typeof PLCProjectLibraryRefSchema>

/**
 * A Global Variable List — the object CODESYS calls a GVL.
 *
 * Optional on the wire so projects written before lists existed still validate; absent
 * reads as no lists. Members keep their `location`, which is deliberately not compiled
 * (a struct member cannot be bound to I/O yet) but has to survive so the CODESYS export
 * can put it back. `qualifier` is carried for the same reason — see
 * `PLCGlobalVariableList` in `middleware/shared/ports/types.ts`.
 */
const PLCGlobalVariableListSchema = z.object({
  name: z.string(),
  variables: z.array(PLCVariableSchema).default([]),
  qualifier: z.string().optional(),
  /** Raw declaration kept while it does not parse — see `PLCGlobalVariableList.text`. */
  text: z.string().optional(),
  documentation: z.string().optional(),
})

const PLCProjectDataSchema = z.object({
  // Defaulted: once data types live in datatypes/<Name>.dt files the
  // field disappears from newly-written project.json (DOPE-385);
  // legacy projects still carry it and keep validating.
  dataTypes: z.array(PLCDataTypeSchema).default([]),
  globalVariableLists: z.array(PLCGlobalVariableListSchema).optional(),
  pous: z.array(PLCPouSchema).default([]),
  configuration: PLCConfigurationSchema,
  servers: z.array(PLCServerSchema).optional(),
  remoteDevices: z.array(PLCRemoteDeviceSchema).optional(),
  /**
   * Opt-in libraries enabled for this project.  Defaults to `[]`
   * (legacy projects load with bundled-only — those are always-on
   * regardless of this field).  Order is alphabetical-by-name on
   * save for stable diffs.
   */
  libraries: z.array(PLCProjectLibraryRefSchema).default([]),
  /** Raw bytes of the library project's `library.json` manifest.
   *  Lives in-memory exactly like POU bodies (`pous[i].body.value`)
   *  — set for library projects when the project opens, serialised
   *  out to `library.json` by the save pipeline, NEVER embedded in
   *  the on-disk `project.json` (the save serialiser drops it the
   *  same way it drops POU bodies, which write to their own
   *  `.st`/`.il`/etc. files).  Optional / undefined for PLC projects. */
  libraryManifest: z.string().optional(),
  debugVariables: PLCDebugVariablesSchema,
  deletedPous: z
    .array(
      z.object({
        name: z.string(),
        type: z.enum(['program', 'function', 'function-block']),
        language: z.enum(['il', 'st', 'ld', 'sfc', 'fbd', 'python', 'cpp']),
      }),
    )
    .optional(),
  deletedServers: z
    .array(
      z.object({
        name: z.string(),
        protocol: PLCServerProtocolSchema,
      }),
    )
    .optional(),
  deletedRemoteDevices: z
    .array(
      z.object({
        name: z.string(),
        protocol: PLCRemoteDeviceProtocolSchema,
      }),
    )
    .optional(),
  /** Opaque VPP screen data keyed by (packageId, screenId). */
  vppExtensions: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /** The project certificate list, in list order; absent reads as an empty list. */
  certificates: z.array(PLCProjectCertificateSchema).optional(),
  /** Monitoring screen layout. Not checked here: `toMonitorLayout` in `parse-project-files`
   *  normalizes it, so a hand-edited value cannot cost the user the rest of the project. */
  monitor: z.unknown().optional(),
})

type PLCProjectData = z.infer<typeof PLCProjectDataSchema>

const PLCProjectMetaSchema = z.object({
  name: z.string(),
  type: z.enum(['plc-project', 'plc-library', 'PLC']),
})
type PLCProjectMeta = z.infer<typeof PLCProjectMetaSchema>

const PLCProjectSchema = z.object({
  meta: PLCProjectMetaSchema,
  data: PLCProjectDataSchema,
})

type PLCProject = z.infer<typeof PLCProjectSchema>

export {
  baseTypeSchema,
  bodySchema,
  ConfiguredEtherCATDeviceSchema,
  EthercatConfigSchema,
  EtherCATMasterConfigSchema,
  ModbusErrorHandlingSchema,
  ModbusFunctionCodeSchema,
  ModbusIOGroupSchema,
  ModbusIOPointSchema,
  ModbusParitySchema,
  ModbusSlaveBufferMappingSchema,
  ModbusSlaveConfigSchema,
  ModbusTcpConfigSchema,
  ModbusTransportTypeSchema,
  OpcUaAddressSpaceConfigSchema,
  OpcUaAuthMethodSchema,
  OpcUaFieldConfigSchema,
  OpcUaNodeConfigSchema,
  OpcUaPermissionsSchema,
  OpcUaSecurityConfigSchema,
  OpcUaSecurityModeSchema,
  OpcUaSecurityPolicySchema,
  OpcUaSecurityProfileSchema,
  OpcUaServerConfigSchema,
  OpcUaServerSettingsSchema,
  OpcUaTrustedCertificateSchema,
  OpcUaUserRoleSchema,
  OpcUaUserSchema,
  PLCArrayDatatypeSchema,
  PLCConfigurationSchema,
  PLCDataTypeSchema,
  PLCDebugVariablesSchema,
  PLCEnumeratedDatatypeSchema,
  PLCFunctionBlockSchema,
  PLCFunctionSchema,
  PLCGlobalVariableListSchema,
  PLCGlobalVariableSchema,
  PLCInstanceSchema,
  PLCPouSchema,
  PLCProgramSchema,
  PLCProjectCertificateSchema,
  PLCProjectDataSchema,
  PLCProjectLibraryRefSchema,
  PLCProjectMetaSchema,
  PLCProjectSchema,
  PLCRemoteDeviceProtocolSchema,
  PLCRemoteDeviceSchema,
  PLCServerProtocolSchema,
  PLCServerSchema,
  PLCStructureDatatypeSchema,
  PLCStructureVariableSchema,
  PLCTaskSchema,
  PLCVariableSchema,
  S7CommBufferMappingSchema,
  S7CommBufferTypeSchema,
  S7CommDataBlockSchema,
  S7CommLoggingSchema,
  S7CommPlcIdentitySchema,
  S7CommServerSettingsSchema,
  S7CommSlaveConfigSchema,
  S7CommSystemAreaSchema,
  S7CommSystemAreasSchema,
  SDOConfigurationEntrySchema,
}

export type {
  BaseType,
  BodySchema,
  EthercatConfig,
  EtherCATMasterConfig,
  ModbusErrorHandling,
  ModbusFunctionCode,
  ModbusIOGroup,
  ModbusIOPoint,
  ModbusParity,
  ModbusSlaveBufferMapping,
  ModbusSlaveConfig,
  ModbusTcpConfig,
  ModbusTransportType,
  OpcUaAddressSpaceConfig,
  OpcUaAuthMethod,
  OpcUaFieldConfig,
  OpcUaNodeConfig,
  OpcUaPermissions,
  OpcUaSecurityConfig,
  OpcUaSecurityMode,
  OpcUaSecurityPolicy,
  OpcUaSecurityProfile,
  OpcUaServerConfig,
  OpcUaServerSettings,
  OpcUaTrustedCertificate,
  OpcUaUser,
  OpcUaUserRole,
  PLCArrayDatatype,
  PLCConfiguration,
  PLCDataType,
  PLCDebugVariables,
  PLCEnumeratedDatatype,
  PLCFunction,
  PLCFunctionBlock,
  PLCGlobalVariable,
  PLCInstance,
  PLCPou,
  PLCProgram,
  PLCProject,
  PLCProjectCertificate,
  PLCProjectData,
  PLCProjectLibraryRef,
  PLCProjectMeta,
  PLCRemoteDevice,
  PLCRemoteDeviceProtocol,
  PLCServer,
  PLCServerProtocol,
  PLCStructureDatatype,
  PLCStructureVariable,
  PLCTask,
  PLCVariable,
  S7CommBufferMapping,
  S7CommBufferType,
  S7CommDataBlock,
  S7CommLogging,
  S7CommPlcIdentity,
  S7CommServerSettings,
  S7CommSlaveConfig,
  S7CommSystemArea,
  S7CommSystemAreas,
}
