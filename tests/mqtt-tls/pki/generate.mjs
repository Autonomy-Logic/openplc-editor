import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const USAGE = 'usage: node tests/mqtt-tls/pki/generate.mjs <output-dir> [broker-ipv4] [broker-host-name]'
const DEFAULT_BROKER_IP = '127.0.0.1'
const DEFAULT_BROKER_HOST = 'broker.plant.local'
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i

const CA_FROM = '2026-01-01T00:00:00Z'
const CA_UNTIL = laterOf('2027-12-31T23:59:59Z', oneYearFromNow())
const INTERMEDIATE_UNTIL = '2026-06-30T23:59:59Z'
const EXPIRED_FROM = '2025-01-01T00:00:00Z'
const EXPIRED_UNTIL = '2026-01-01T23:59:59Z'
const UNTIL_MAY = '2026-05-31T23:59:59Z'
const UNTIL_JUNE = '2026-06-30T23:59:59Z'
const FROM_JULY = '2026-07-01T00:00:00Z'

const CA_EXTENSIONS = [
  'basicConstraints = critical, CA:TRUE',
  'keyUsage = critical, keyCertSign, cRLSign',
  'subjectKeyIdentifier = hash',
]
const INTERMEDIATE_EXTENSIONS = [
  'basicConstraints = critical, CA:TRUE, pathlen:0',
  'keyUsage = critical, keyCertSign, cRLSign',
  'subjectKeyIdentifier = hash',
  'authorityKeyIdentifier = keyid',
]

/**
 * The later of two ISO 8601 UTC instants.
 * @param {string} a an instant
 * @param {string} b another instant
 * @returns {string} the later one
 */
function laterOf(a, b) {
  return Date.parse(a) >= Date.parse(b) ? a : b
}

/**
 * One year after the run, to the second.
 * @returns {string} the instant, ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SSZ`)
 */
function oneYearFromNow() {
  const instant = new Date()
  instant.setUTCFullYear(instant.getUTCFullYear() + 1)
  return instant.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Prints the usage and an error, then exits with code 2.
 * @param {string} message what is wrong with the command line
 * @returns {never}
 */
function fail(message) {
  console.error(`generate.mjs: ${message}`)
  console.error(USAGE)
  process.exit(2)
}

/**
 * Converts an ISO 8601 UTC instant (`YYYY-MM-DDTHH:MM:SSZ`) to the `YYMMDDHHMMSSZ` UTCTime form `openssl ca` takes.
 * @param {string} iso the instant
 * @returns {string} the UTCTime string
 */
function utcTime(iso) {
  const match = /^20(\d\d)-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)Z$/.exec(iso)
  if (match === null) throw new Error(`not a UTC instant in 2000-2049: ${iso}`)
  return `${match.slice(1).join('')}Z`
}

/**
 * Runs the OpenSSL CLI with the given arguments, without a shell, and stops the script with its stderr on failure.
 * @param {string[]} args the command line after `openssl`
 */
function openssl(args) {
  try {
    execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : String(error)
    console.error(`generate.mjs: openssl ${args[0]} failed:\n${stderr}`)
    process.exit(1)
  }
}

/**
 * Writes a new private key: ECDSA P-256 with a named curve, or RSA-2048.
 * @param {string} path the PEM file to write
 * @param {'ec' | 'rsa'} algorithm the key algorithm
 */
function newKey(path, algorithm) {
  const options =
    algorithm === 'rsa'
      ? ['-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048']
      : ['-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-pkeyopt', 'ec_param_enc:named_curve']
  openssl(['genpkey', ...options, '-out', path])
  chmodSync(path, 0o600)
}

/**
 * Builds the extensions of a leaf certificate.
 * @param {'serverAuth' | 'clientAuth'} usage the extended key usage
 * @param {'ec' | 'rsa'} algorithm the key algorithm, which decides the key usage
 * @param {string[]} san the subjectAltName entries (`IP:...`, `DNS:...`); none leaves the extension out
 * @param {boolean} withAuthorityKeyId whether the certificate names its issuer's key identifier
 * @returns {string[]} the extension lines
 */
function leafExtensions(usage, algorithm, san, withAuthorityKeyId) {
  const lines = [
    'basicConstraints = critical, CA:FALSE',
    `keyUsage = critical, ${algorithm === 'rsa' ? 'digitalSignature, keyEncipherment' : 'digitalSignature'}`,
    `extendedKeyUsage = ${usage}`,
    'subjectKeyIdentifier = hash',
  ]
  if (withAuthorityKeyId) lines.push('authorityKeyIdentifier = keyid')
  if (san.length > 0) lines.push(`subjectAltName = ${san.join(', ')}`)
  return lines
}

/**
 * Issues one certificate with `openssl ca`, which takes explicit start and end dates. A certificate with no issuer
 * is self-signed with its own key.
 * @param {object} cert the certificate to issue
 * @param {string} cert.work the scratch directory holding the CA database
 * @param {string} cert.name the base name of the request, extension and certificate files in `work`
 * @param {string} cert.subject the subject distinguished name, in the `/CN=...` form
 * @param {string} cert.keyPath the subject's private key
 * @param {{ cert: string, key: string } | null} cert.issuer the issuing CA's certificate and key, or null
 * @param {string} cert.from the notBefore instant, ISO 8601 UTC
 * @param {string} cert.until the notAfter instant, ISO 8601 UTC
 * @param {string[]} cert.extensions the extension lines
 * @returns {string} the path of the issued certificate in `work`
 */
function issue({ work, name, subject, keyPath, issuer, from, until, extensions }) {
  const request = join(work, `${name}.csr`)
  const extFile = join(work, `${name}.ext`)
  const certPath = join(work, `${name}.crt`)
  openssl(['req', '-new', '-key', keyPath, '-subj', subject, '-out', request])
  writeFileSync(extFile, `[ext]\n${extensions.join('\n')}\n`)
  const signer = issuer === null ? ['-selfsign', '-keyfile', keyPath] : ['-cert', issuer.cert, '-keyfile', issuer.key]
  openssl([
    'ca',
    '-batch',
    '-config',
    join(work, 'ca.cnf'),
    '-notext',
    '-rand_serial',
    '-md',
    'sha256',
    '-startdate',
    utcTime(from),
    '-enddate',
    utcTime(until),
    '-extfile',
    extFile,
    '-extensions',
    'ext',
    ...signer,
    '-in',
    request,
    '-out',
    certPath,
  ])
  return certPath
}

/**
 * Prepares the scratch `openssl ca` database: one index shared by every issuer, no unique subject rule, the common
 * name as the only subject field. Serials are random (`-rand_serial`); the serial file only satisfies the lookup.
 * @param {string} work the scratch directory
 */
function prepareCaDatabase(work) {
  mkdirSync(join(work, 'newcerts'))
  writeFileSync(join(work, 'index.txt'), '')
  writeFileSync(join(work, 'index.txt.attr'), 'unique_subject = no\n')
  writeFileSync(join(work, 'serial'), '01\n')
  writeFileSync(
    join(work, 'ca.cnf'),
    [
      '[ca]',
      'default_ca = bench_ca',
      '[bench_ca]',
      `database = ${join(work, 'index.txt')}`,
      `new_certs_dir = ${join(work, 'newcerts')}`,
      `serial = ${join(work, 'serial')}`,
      'default_md = sha256',
      'policy = bench_policy',
      'unique_subject = no',
      'copy_extensions = none',
      'email_in_dn = no',
      '[bench_policy]',
      'commonName = supplied',
      '',
    ].join('\n'),
  )
}

/**
 * Generates the bench PKI into `outDir`: the CAs, the server profiles and the client profiles, each as
 * `<profile>.crt` and `<profile>.key`.
 * @param {string} outDir the output directory, created when missing
 * @param {string} brokerIp the broker IPv4 address
 * @param {string} brokerHost the broker host name
 * @returns {string[]} the names of the files written
 */
function generate(outDir, brokerIp, brokerHost) {
  const work = mkdtempSync(join(tmpdir(), 'mqtt-pki-work-'))
  const written = []
  try {
    prepareCaDatabase(work)
    const key = (name, algorithm = 'ec') => {
      const path = join(work, `${name}.key`)
      newKey(path, algorithm)
      return path
    }
    const keep = (sourcePath, fileName) => {
      const target = join(outDir, fileName)
      copyFileSync(sourcePath, target)
      if (fileName.endsWith('.key')) chmodSync(target, 0o600)
      written.push(fileName)
    }
    const otherIp = brokerIp === '10.0.0.5' ? '10.0.0.6' : '10.0.0.5'
    const brokerSan = [`IP:${brokerIp}`]

    const plantKey = key('plant-ca')
    const plant = {
      cert: issue({
        work,
        name: 'plant-ca',
        subject: '/CN=Plant CA 2026',
        keyPath: plantKey,
        issuer: null,
        from: CA_FROM,
        until: CA_UNTIL,
        extensions: CA_EXTENSIONS,
      }),
      key: plantKey,
    }
    const lineKey = key('line-ca')
    const line = {
      cert: issue({
        work,
        name: 'line-ca',
        subject: '/CN=Line CA 2026',
        keyPath: lineKey,
        issuer: null,
        from: CA_FROM,
        until: CA_UNTIL,
        extensions: CA_EXTENSIONS,
      }),
      key: lineKey,
    }
    const intermediateKey = key('intermediate-ca')
    const intermediate = {
      cert: issue({
        work,
        name: 'intermediate-ca',
        subject: '/CN=Plant Intermediate CA 2026',
        keyPath: intermediateKey,
        issuer: plant,
        from: CA_FROM,
        until: INTERMEDIATE_UNTIL,
        extensions: INTERMEDIATE_EXTENSIONS,
      }),
      key: intermediateKey,
    }
    for (const [name, ca] of [
      ['plant-ca', plant],
      ['line-ca', line],
      ['intermediate-ca', intermediate],
    ]) {
      keep(ca.cert, `${name}.crt`)
      keep(ca.key, `${name}.key`)
    }

    const servers = [
      { name: 'server-ok', issuer: plant, san: [...brokerSan, `DNS:${brokerHost}`] },
      { name: 'server-other-ip', issuer: plant, san: [`IP:${otherIp}`, 'DNS:other.plant.local'] },
      { name: 'server-line-ca', issuer: line, san: brokerSan },
      { name: 'server-self-signed', issuer: null, subject: '/CN=Plant CA 2026', san: brokerSan },
      { name: 'server-cn-only', issuer: plant, subject: `/CN=${brokerIp}`, san: [] },
      { name: 'server-intermediate', issuer: intermediate, san: brokerSan },
      { name: 'server-expired', issuer: plant, san: brokerSan, from: EXPIRED_FROM, until: EXPIRED_UNTIL },
      { name: 'server-until-2026-05-31', issuer: plant, san: brokerSan, until: UNTIL_MAY },
      { name: 'server-until-2026-06-30', issuer: plant, san: brokerSan, until: UNTIL_JUNE },
      { name: 'server-from-2026-07-01', issuer: plant, san: brokerSan, from: FROM_JULY },
    ]
    for (const server of servers) {
      const serverKey = key(server.name)
      const cert = issue({
        work,
        name: server.name,
        subject: server.subject ?? `/CN=${server.name}`,
        keyPath: serverKey,
        issuer: server.issuer,
        from: server.from ?? CA_FROM,
        until: server.until ?? CA_UNTIL,
        extensions: leafExtensions('serverAuth', 'ec', server.san, server.issuer !== null),
      })
      keep(cert, `${server.name}.crt`)
      keep(serverKey, `${server.name}.key`)
    }
    writeFileSync(
      join(outDir, 'server-intermediate-chain.crt'),
      readFileSync(join(work, 'server-intermediate.crt'), 'utf8') + readFileSync(intermediate.cert, 'utf8'),
    )
    written.push('server-intermediate-chain.crt')

    const clients = [
      { name: 'client-plc01', algorithm: 'ec' },
      { name: 'client-plc01-rsa', algorithm: 'rsa' },
    ]
    for (const client of clients) {
      const clientKey = key(client.name, client.algorithm)
      const cert = issue({
        work,
        name: client.name,
        subject: '/CN=plc01',
        keyPath: clientKey,
        issuer: plant,
        from: CA_FROM,
        until: CA_UNTIL,
        extensions: leafExtensions('clientAuth', client.algorithm, [], true),
      })
      keep(cert, `${client.name}.crt`)
      keep(clientKey, `${client.name}.key`)
    }
    keep(key('client-plc01-mismatch'), 'client-plc01-mismatch.key')
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return written
}

const [outArg, brokerIp = DEFAULT_BROKER_IP, brokerHost = DEFAULT_BROKER_HOST, ...extra] = process.argv.slice(2)
if (outArg === undefined || outArg === '') fail('the output directory is missing')
if (extra.length > 0) fail('too many arguments')
if (!isIPv4(brokerIp)) fail(`not an IPv4 address: ${brokerIp}`)
if (!HOST_NAME.test(brokerHost)) fail(`not a host name: ${brokerHost}`)

const outDir = resolve(outArg)
mkdirSync(outDir, { recursive: true, mode: 0o700 })
const files = generate(outDir, brokerIp, brokerHost)
console.log(`Bench PKI for broker ${brokerIp} (${brokerHost}) written to ${outDir}:`)
for (const file of files) console.log(`  ${file}`)
