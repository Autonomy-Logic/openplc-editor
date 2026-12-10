import { PackageManifestSchema, parseInstalledPackageManifest } from '../package-manifest-schema'

/** A minimal manifest the schema accepts, with room to override `package`. */
const manifest = (pkg: Record<string, unknown> = {}) => ({
  formatVersion: '1.0',
  package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0', ...pkg },
  devices: [{ id: 'slm-rp4', name: 'SLM-RP4' }],
})

describe('PackageManifestSchema — compatibility floors', () => {
  it('accepts a manifest that declares no floors at all', () => {
    // Packages built before DOPE-448 must keep installing.
    expect(PackageManifestSchema.safeParse(manifest()).success).toBe(true)
  })

  // These are the shorthands a human writes by hand. Each means exactly its
  // zero-filled equivalent and is enforced as such, so accepting them here is
  // not leniency — it is the same rule the comparator applies.
  it.each([
    ['4.3.2', 'a full triple'],
    ['v4.3.2', 'a tag-style v prefix'],
    ['4.3', 'a two-part shorthand'],
    ['4', 'a bare major'],
    ['v5', 'a v-prefixed bare major'],
    ['4.3.2-rc.1', 'a pre-release'],
    ['4.3.2+build.5', 'a build suffix'],
  ])('accepts minEditorVersion %p (%s)', (minEditorVersion) => {
    expect(PackageManifestSchema.safeParse(manifest({ minEditorVersion })).success).toBe(true)
  })

  // The reason this check exists: an unreadable floor is not inert. The
  // comparator treats it as "declares nothing", so the package installs
  // everywhere while its author believes a constraint is being enforced.
  // A sideloaded `.vpp` never passes through openplc-packages' validator, so
  // for that entry path this schema is the only boundary there is.
  it.each([
    ['garbage', 'a non-version word'],
    ['next', 'a channel name mistaken for a version'],
    ['4,3,0', 'the wrong separator'],
    ['4.3 or newer', 'prose'],
    ['   ', 'whitespace only'],
    ['', 'an empty string'],
  ])('rejects minEditorVersion %p (%s)', (minEditorVersion) => {
    expect(PackageManifestSchema.safeParse(manifest({ minEditorVersion })).success).toBe(false)
  })

  it('applies the same rule to minRuntimeVersion', () => {
    expect(PackageManifestSchema.safeParse(manifest({ minRuntimeVersion: '4.2' })).success).toBe(true)
    expect(PackageManifestSchema.safeParse(manifest({ minRuntimeVersion: 'garbage' })).success).toBe(false)
  })

  it('names the offending field so the install error is actionable', () => {
    const result = PackageManifestSchema.safeParse(manifest({ minEditorVersion: 'garbage' }))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0].path).toEqual(['package', 'minEditorVersion'])
    expect(result.error.issues[0].message).toContain('must be a version')
  })

  it('still lets unknown fields through untouched', () => {
    // The editor stays agnostic to manifest contents; the floors are the
    // deliberate exception, not a new general policy.
    const result = PackageManifestSchema.safeParse(manifest({ vendorExtension: { anything: true } }))
    expect(result.success).toBe(true)
  })
})

// The other half of the same rule: strict where a package ENTERS the editor,
// tolerant where an installed one is READ BACK. Without this split, the format
// check above would retroactively unresolve a package installed by an older
// editor — its boards would vanish from the board lookup with no message, on an
// upgrade where the user did nothing.
describe('parseInstalledPackageManifest — the load path', () => {
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('reads a well-formed manifest exactly as the strict parser does', () => {
    const parsed = parseInstalledPackageManifest(manifest({ minEditorVersion: '4.3' }))
    expect(parsed?.package.minEditorVersion).toBe('4.3')
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['minEditorVersion', 'garbage'],
    ['minRuntimeVersion', '4,3,0'],
  ])('drops an uncomparable %s and keeps the package readable', (field, value) => {
    const parsed = parseInstalledPackageManifest(manifest({ [field]: value }))

    // The package still resolves — this is the whole point — and the floor it
    // could never have enforced is simply gone.
    expect(parsed?.package.id).toBe('vendor.board')
    expect(parsed?.package).not.toHaveProperty(field)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(field))
  })

  it('drops a floor that is not even a string', () => {
    const parsed = parseInstalledPackageManifest(manifest({ minEditorVersion: 43 }))
    expect(parsed?.package).not.toHaveProperty('minEditorVersion')
  })

  it('drops only the unreadable floor, leaving the readable one enforced', () => {
    const parsed = parseInstalledPackageManifest(manifest({ minEditorVersion: 'garbage', minRuntimeVersion: '4.2' }))
    expect(parsed?.package).not.toHaveProperty('minEditorVersion')
    expect(parsed?.package.minRuntimeVersion).toBe('4.2')
  })

  it('leaves every other field of the package untouched', () => {
    const parsed = parseInstalledPackageManifest(
      manifest({ minEditorVersion: 'garbage', vendorExtension: { anything: true } }),
    )
    expect(parsed?.package).toMatchObject({
      id: 'vendor.board',
      name: 'Vendor Board',
      version: '1.0.0',
      vendorExtension: { anything: true },
    })
  })

  it('still rejects a manifest that is malformed for any other reason', () => {
    // Tolerance is scoped to the floors. A document missing `devices` is not a
    // manifest, and reading it as one would crash deeper in the loader.
    expect(parseInstalledPackageManifest({ formatVersion: '1.0', package: { id: 'x' } })).toBeNull()
  })

  it.each([
    ['a non-object', 'not a manifest'],
    ['null', null],
    ['an array', []],
    ['a manifest whose package is not an object', { formatVersion: '1.0', package: 'nope', devices: [{ id: 'a' }] }],
  ])('passes %s straight to the schema rather than guessing at it', (_label, value) => {
    expect(parseInstalledPackageManifest(value)).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// Board-manager URL
//
// The URL becomes an `--additional-urls` argument to arduino-cli, which then
// downloads a board package containing toolchain executables. The manifest
// signature vouches for the URL, not for what it serves — and arduino-cli's
// package checksums live inside the index it fetches, so a plaintext index is
// MITM-able.
// ---------------------------------------------------------------------------

/** A manifest whose single device carries the given `target`. */
const withTarget = (target: Record<string, unknown>) => ({
  formatVersion: '1.0',
  package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
  devices: [{ id: 'esp32-plc-21', name: 'ESP32 PLC 21', target }],
})

const VENDOR_INDEX = 'https://apps.industrialshields.com/main/arduino/boards/package_industrialshields_index.json'

describe('PackageManifestSchema — board manager URL', () => {
  it('accepts a device that declares no target at all', () => {
    expect(PackageManifestSchema.safeParse(manifest()).success).toBe(true)
  })

  it('accepts a target with no board manager URL', () => {
    expect(PackageManifestSchema.safeParse(withTarget({ type: 'arduino-cli', core: 'arduino:avr' })).success).toBe(true)
  })

  it('accepts the real https vendor index', () => {
    expect(PackageManifestSchema.safeParse(withTarget({ boardManagerUrl: VENDOR_INDEX })).success).toBe(true)
  })

  it('accepts a compressed index — the scheme is constrained, not the suffix', () => {
    // arduino-cli reads .json.gz / .zip / .bz2 indexes too.
    expect(PackageManifestSchema.safeParse(withTarget({ boardManagerUrl: 'https://x.dev/i.json.gz' })).success).toBe(
      true,
    )
  })

  it.each([
    ['plaintext http', 'http://x.dev/package_index.json'],
    ['a local file', 'file:///etc/passwd'],
    ['a bare path', '/tmp/package_index.json'],
    ['junk', 'not a url'],
    ['an empty string', ''],
  ])('rejects %s', (_label, url) => {
    const result = PackageManifestSchema.safeParse(withTarget({ boardManagerUrl: url }))
    expect(result.success).toBe(false)
  })

  it('leaves the rest of target untouched', () => {
    const parsed = PackageManifestSchema.safeParse(
      withTarget({ type: 'arduino-cli', core: 'industrialshields:esp32', boardManagerUrl: VENDOR_INDEX }),
    )
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.devices[0]).toMatchObject({
        target: { type: 'arduino-cli', core: 'industrialshields:esp32', boardManagerUrl: VENDOR_INDEX },
      })
    }
  })
})

describe('parseInstalledPackageManifest — board manager URL', () => {
  it('keeps a usable URL', () => {
    const parsed = parseInstalledPackageManifest(withTarget({ boardManagerUrl: VENDOR_INDEX }))
    expect(parsed?.devices[0].target.boardManagerUrl).toBe(VENDOR_INDEX)
  })

  it('drops a non-https URL instead of hiding every board in the package', () => {
    // A package installed before this constraint existed must keep loading;
    // rejecting it would make its boards vanish on an upgrade the user did
    // not ask for.
    const parsed = parseInstalledPackageManifest(
      withTarget({ type: 'arduino-cli', core: 'x:y', boardManagerUrl: 'http://x.dev/i.json' }),
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.devices[0].target.boardManagerUrl).toBeUndefined()
    // Everything else about the device survives.
    expect(parsed?.devices[0]).toMatchObject({ id: 'esp32-plc-21', target: { type: 'arduino-cli', core: 'x:y' } })
  })

  it('leaves a device with no target alone', () => {
    expect(parseInstalledPackageManifest(manifest())).not.toBeNull()
  })
})

describe('PackageManifestSchema — target.uploadMethod', () => {
  /** A manifest whose single device declares `target.uploadMethod`. */
  const withUploadMethod = (uploadMethod?: unknown) => ({
    formatVersion: '1.0',
    package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
    devices: [
      {
        id: 'slm-rp4',
        name: 'SLM-RP4',
        ...(uploadMethod === undefined ? {} : { target: { uploadMethod } }),
      },
    ],
  })

  it('accepts a device that declares no uploadMethod', () => {
    // Overwhelmingly the common case: serial is the default, so only an
    // ethernet-programmed board says anything at all.
    expect(PackageManifestSchema.safeParse(withUploadMethod()).success).toBe(true)
  })

  it.each<[string]>([['serial'], ['ethernet']])('accepts uploadMethod %p', (uploadMethod) => {
    expect(PackageManifestSchema.safeParse(withUploadMethod(uploadMethod)).success).toBe(true)
  })

  // `target` is `.passthrough()`, so before this was declared any value rode
  // through untouched — and `BoardInfoResolver.#fromVppDevice` copies whatever
  // is here into a field TYPED `'serial' | 'ethernet'`. A typo would therefore
  // be carried as if it were a member of that union, match 'ethernet' nowhere,
  // and silently take the serial path — on a board whose only link is Ethernet.
  it.each<[unknown, string]>([
    ['etherner', 'a typo'],
    ['Ethernet', 'the wrong case'],
    ['usb', 'a transport that is not one of the two'],
    ['', 'an empty string'],
    [1, 'a number'],
    [true, 'a boolean'],
  ])('rejects uploadMethod %p (%s)', (uploadMethod) => {
    expect(PackageManifestSchema.safeParse(withUploadMethod(uploadMethod)).success).toBe(false)
  })

  it('still passes unrelated target keys through untouched', () => {
    // Constraining one field must not turn `target` into a closed shape: every
    // other key on it is VPP-defined and the editor must keep carrying it.
    const parsed = PackageManifestSchema.safeParse({
      formatVersion: '1.0',
      package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
      devices: [{ id: 'd', name: 'D', target: { uploadMethod: 'ethernet', core: 'x:y', anything: 42 } }],
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      const target = parsed.data.devices[0].target as Record<string, unknown>
      expect(target.core).toBe('x:y')
      expect(target.anything).toBe(42)
    }
  })
})

describe('PackageManifestSchema — capabilities.hmi', () => {
  const PANEL = { width: 800, height: 480, density: 1, touch: true, colorFormat: 'rgb565' }
  const withHmi = (hmi: unknown) => ({
    formatVersion: '1.0',
    package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
    devices: [{ id: 'panel', name: 'Panel', capabilities: { vppIo: true, hmi } }],
  })

  it('accepts a device with no hmi block, or hmi: null', () => {
    expect(
      PackageManifestSchema.safeParse({ ...withHmi(null), devices: [{ id: 'd', name: 'D', capabilities: {} }] })
        .success,
    ).toBe(true)
    expect(PackageManifestSchema.safeParse(withHmi(null)).success).toBe(true)
  })

  it('accepts a panel with and without its buffer sizes', () => {
    expect(PackageManifestSchema.safeParse(withHmi(PANEL)).success).toBe(true)
    const sized = {
      ...PANEL,
      colorFormat: 'rgb888',
      displayListBytes: 1024,
      glyphCacheBytes: 1048576,
      bandBytes: 20480,
    }
    expect(PackageManifestSchema.safeParse(withHmi(sized)).success).toBe(true)
  })

  it.each<[string, unknown, string]>([
    ['a width over 4096', { ...PANEL, width: 4097 }, 'width'],
    ['a zero height', { ...PANEL, height: 0 }, 'height'],
    ['a density of 9', { ...PANEL, density: 9 }, 'density'],
    ['a fractional density', { ...PANEL, density: 1.5 }, 'density'],
    ['a non-boolean touch', { ...PANEL, touch: 'yes' }, 'touch'],
    ['an unknown color format', { ...PANEL, colorFormat: 'mono' }, 'colorFormat'],
    ['a display list under 1024 bytes', { ...PANEL, displayListBytes: 1000 }, 'displayListBytes'],
    ['a band buffer over 1 MiB', { ...PANEL, bandBytes: 2097152 }, 'bandBytes'],
  ])('refuses a panel with %s, naming the field', (_case, hmi, field) => {
    const result = PackageManifestSchema.safeParse(withHmi(hmi))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0].path).toEqual(['devices', 0, 'capabilities', 'hmi', field])
  })

  it('refuses a panel missing a required field or carrying an unknown one', () => {
    expect(PackageManifestSchema.safeParse(withHmi({ ...PANEL, width: undefined })).success).toBe(false)
    expect(PackageManifestSchema.safeParse(withHmi({ ...PANEL, bandByte: 4096 })).success).toBe(false)
  })

  it('still passes the other capability keys through untouched', () => {
    const parsed = PackageManifestSchema.safeParse(withHmi(PANEL))
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(parsed.data.devices[0].capabilities?.vppIo).toBe(true)
  })
})

describe('PackageManifestSchema — capabilities.hmiDataWidgets', () => {
  const withFlag = (hmiDataWidgets: unknown) => ({
    formatVersion: '1.0',
    package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
    devices: [{ id: 'panel', name: 'Panel', capabilities: { vppIo: true, hmiDataWidgets } }],
  })

  it('accepts a device that declares it on or off, or not at all', () => {
    expect(PackageManifestSchema.safeParse(withFlag(true)).success).toBe(true)
    expect(PackageManifestSchema.safeParse(withFlag(false)).success).toBe(true)
    expect(PackageManifestSchema.safeParse(withFlag(undefined)).success).toBe(true)
  })

  it('refuses a value that is not a boolean, naming the field', () => {
    const result = PackageManifestSchema.safeParse(withFlag('yes'))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0].path).toEqual(['devices', 0, 'capabilities', 'hmiDataWidgets'])
  })
})

describe('PackageManifestSchema — runtimeLicense', () => {
  it('accepts a manifest that declares none', () => {
    expect(PackageManifestSchema.safeParse(manifest()).success).toBe(true)
  })

  it.each(['user', 'vpp', 'vendor'])('accepts %s', (mode) => {
    expect(PackageManifestSchema.safeParse(manifest({ runtimeLicense: mode })).success).toBe(true)
  })

  it.each([['free'], [''], [1], [null]])('refuses %p at the trust boundary', (mode) => {
    const result = PackageManifestSchema.safeParse(manifest({ runtimeLicense: mode }))
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues[0].path).toEqual(['package', 'runtimeLicense'])
  })
})

describe('parseInstalledPackageManifest — runtimeLicense', () => {
  let warnSpy: jest.SpyInstance

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it.each(['user', 'vpp', 'vendor'])('exposes %s for an installed package', (mode) => {
    const parsed = parseInstalledPackageManifest(manifest({ runtimeLicense: mode }))
    expect(parsed?.package.runtimeLicense).toBe(mode)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('reads a package without the field as declaring none', () => {
    const parsed = parseInstalledPackageManifest(manifest())
    expect(parsed?.package.id).toBe('vendor.board')
    expect(parsed?.package.runtimeLicense).toBeUndefined()
  })

  it('drops an unknown value and keeps the package readable', () => {
    const parsed = parseInstalledPackageManifest(manifest({ runtimeLicense: 'free', minEditorVersion: '4.3' }))
    expect(parsed?.package.id).toBe('vendor.board')
    expect(parsed?.package).not.toHaveProperty('runtimeLicense')
    expect(parsed?.package.minEditorVersion).toBe('4.3')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('runtimeLicense'))
  })
})

describe('PackageManifestSchema — capabilities.mqtt', () => {
  /** Each declarable profile key with its inclusive TD11 bounds. */
  const BOUNDS: Array<[string, number, number]> = [
    ['maxConnections', 1, 16],
    ['maxSubscriptionsPerConnection', 1, 16],
    ['queueDepth', 1, 16],
    ['maxPayloadBytes', 16, 1024],
    ['stringLength', 16, 254],
    ['privateKeyLength', 64, 2048],
  ]
  const withMqtt = (mqtt: unknown) => ({
    formatVersion: '1.0',
    package: { id: 'vendor.board', name: 'Vendor Board', version: '1.0.0' },
    devices: [
      { id: 'esp32-wroom', name: 'ESP32-WROOM', capabilities: { modbusTcpMaster: true, mqttClient: true, mqtt } },
    ],
  })

  it.each(BOUNDS)('accepts %s at %s and at %s', (key, min, max) => {
    expect(PackageManifestSchema.safeParse(withMqtt({ [key]: min })).success).toBe(true)
    expect(PackageManifestSchema.safeParse(withMqtt({ [key]: max })).success).toBe(true)
  })

  it('takes tls with 1 or 2 TLS connections up to maxConnections (1 when absent), and refuses one without the other', () => {
    const outcome = (mqtt: Record<string, unknown>): string => {
      const result = PackageManifestSchema.safeParse(withMqtt(mqtt))
      return result.success ? 'accepted' : `refused at ${result.error.issues[0].path.slice(3).join('.')}`
    }

    expect({
      twoOfTwo: outcome({ maxConnections: 2, tls: true, maxTlsConnections: 2 }),
      oneOfDefault: outcome({ tls: true, maxTlsConnections: 1 }),
      tlsAsText: outcome({ tls: 'true', maxTlsConnections: 1 }),
      threeOfThree: outcome({ maxConnections: 3, tls: true, maxTlsConnections: 3 }),
      twoOfDefault: outcome({ tls: true, maxTlsConnections: 2 }),
      tlsAlone: outcome({ tls: true }).startsWith('refused'),
      countAlone: outcome({ maxConnections: 2, maxTlsConnections: 1 }).startsWith('refused'),
    }).toEqual({
      twoOfTwo: 'accepted',
      oneOfDefault: 'accepted',
      tlsAsText: 'refused at mqtt.tls',
      threeOfThree: 'refused at mqtt.maxTlsConnections',
      twoOfDefault: 'refused at mqtt.maxTlsConnections',
      tlsAlone: true,
      countAlone: true,
    })
  })

  it.each(
    BOUNDS.flatMap(
      ([key, min, max]): Array<[string, string, unknown]> => [
        [key, 'below its minimum', min - 1],
        [key, 'above its maximum', max + 1],
        [key, 'as a fraction', min + 0.5],
        [key, 'as a string', String(min)],
      ],
    ),
  )('refuses %s %s, naming the field', (key, _case, value) => {
    const result = PackageManifestSchema.safeParse(withMqtt({ [key]: value }))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0].path).toEqual(['devices', 0, 'capabilities', 'mqtt', key])
  })

  it('accepts the retired payloadLength of a package built before its retirement and drops it from the block', () => {
    const result = PackageManifestSchema.safeParse(withMqtt({ maxPayloadBytes: 512, payloadLength: 513 }))

    expect(result.success ? result.data.devices[0].capabilities?.mqtt : result.error.issues).toEqual({
      maxPayloadBytes: 512,
    })
  })
})
