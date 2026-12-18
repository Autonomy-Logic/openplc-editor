import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FIRMWARE_SOURCES } from '../../../../backend/shared/simulator/__tests__/fixtures/firmware-skeleton'

/** Self-signed EC P-256 CA "Plant CA 2026" (O=Plant Automation, OU=Operations Technology), 721 bytes. Public certificate only. */
export const PLANT_CA_2026 = `-----BEGIN CERTIFICATE-----
MIIB6DCCAY+gAwIBAgICICYwCgYIKoZIzj0EAwIwUzEZMBcGA1UECgwQUGxhbnQg
QXV0b21hdGlvbjEeMBwGA1UECwwVT3BlcmF0aW9ucyBUZWNobm9sb2d5MRYwFAYD
VQQDDA1QbGFudCBDQSAyMDI2MB4XDTI2MTIwOTE1MDE0OFoXDTM2MTIwNjE1MDE0
OFowUzEZMBcGA1UECgwQUGxhbnQgQXV0b21hdGlvbjEeMBwGA1UECwwVT3BlcmF0
aW9ucyBUZWNobm9sb2d5MRYwFAYDVQQDDA1QbGFudCBDQSAyMDI2MFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEnaoeI6XWY2ACRJjV14cJLT1A6fPQBDwhBX6hlUly
MxOYSGG+DuUChi73xBHXlWYJLn2V+sqKFyxAvh2ZSZ1TrKNTMFEwHQYDVR0OBBYE
FEbj5YewNsC02C7fEZfMiembZ1uwMB8GA1UdIwQYMBaAFEbj5YewNsC02C7fEZfM
iembZ1uwMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgbouQ21tM
I+ORkPcepoj06/H0PTvF1Dc30BoQVfiS9o4CIB2szI6bnb6+NM6xXGX400RjaMXa
G90vidHQvC1+gdgI
-----END CERTIFICATE-----
`

/** Self-signed EC P-256 CA "Plant CA 2025", the certificate "plant-ca" held before the 2026 rollover, 725 bytes. */
export const PLANT_CA_2025 = `-----BEGIN CERTIFICATE-----
MIIB6jCCAY+gAwIBAgICICUwCgYIKoZIzj0EAwIwUzEZMBcGA1UECgwQUGxhbnQg
QXV0b21hdGlvbjEeMBwGA1UECwwVT3BlcmF0aW9ucyBUZWNobm9sb2d5MRYwFAYD
VQQDDA1QbGFudCBDQSAyMDI1MB4XDTI2MTIwOTE1MDE0N1oXDTM2MTIwNjE1MDE0
N1owUzEZMBcGA1UECgwQUGxhbnQgQXV0b21hdGlvbjEeMBwGA1UECwwVT3BlcmF0
aW9ucyBUZWNobm9sb2d5MRYwFAYDVQQDDA1QbGFudCBDQSAyMDI1MFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAEcEyXjpaBpnw6WUJsOZBd/r+frHVTneRJAAqVKG2j
k0jl2on58+3DufsnHS9MNfBC/jjYDt2ABx9EntjDNZMlzKNTMFEwHQYDVR0OBBYE
FFWei8/hb+8VHYQbAf96C5f52jyfMB8GA1UdIwQYMBaAFFWei8/hb+8VHYQbAf96
C5f52jyfMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIhAK0i9w/u
pijr0t3YoKMw+f/qq66Eb7Cy7MFp2NBK6sf0AiEAsftxvM/pSFyxt3+JBRY4j3oj
y3rElxOJbWS+aop5J+4=
-----END CERTIFICATE-----
`

/** SHA-256 of the DER of Plant CA 2026, as `openssl x509 -noout -fingerprint -sha256` prints it. */
export const PLANT_CA_2026_SHA256 =
  '08:A5:5F:42:21:58:1A:71:A6:BD:2E:39:5E:CB:81:23:1C:F6:6D:D8:6E:36:4F:0A:28:98:5D:94:F1:34:7D:40'

/** Plant CA 2026 followed by a line with a double quote, `};` and a comment marker: a PEM crafted to close a C++ literal. */
export const craftedPem = (marker: string): string => `${PLANT_CA_2026}"};/*${marker}*/\n`

/** A PEM block of the given label whose body is fake base64; the label is joined at run time so no key header sits in the source. */
export function fakePemBlock(label: string): string {
  const begin = ['-----BEGIN', label].join(' ')
  const end = ['-----END', label].join(' ')
  return `${begin}-----\nMHcCAQEEIBX2Qe6VjgaNuo4Rx0qvdXXP8cDQ3n2Yw3sPyl8M0bQ7oAoGCCqGSM49\n${end}-----\n`
}

/**
 * One CERTIFICATE block of exactly `bodyBytes` DER bytes, all set to `fill`, wrapped at 64 base64 characters. With
 * `bodyBytes` 11988 the block is 16288 bytes of PEM text.
 */
export function syntheticCertificate(bodyBytes: number, fill: number): string {
  const body = Buffer.alloc(bodyBytes, fill).toString('base64')
  const lines = body.match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`
}

/** One entry of a compiled certificate table: the bytes behind `name`/`name_len` and `pem`/`pem_len`, as UTF-8. */
export interface CompiledCertEntry {
  name: string
  pem: string
}

/** Prints every entry of `openplc_project_certs`, up to `openplc_project_certs_count`, as hex name and hex PEM. */
const TABLE_READER = `#include <cstdio>
#include "openplc_mqtt.h"

static void hex(const char *bytes, size_t length) {
  for (size_t i = 0; i < length; i++) printf("%02x", static_cast<unsigned char>(bytes[i]));
}

int main() {
  for (size_t i = 0; i < openplc_project_certs_count; i++) {
    hex(openplc_project_certs[i].name, openplc_project_certs[i].name_len);
    printf(" ");
    hex(openplc_project_certs[i].pem, openplc_project_certs[i].pem_len);
    printf("\\n");
  }
  return 0;
}
`

/** Runs a command in `cwd`, and throws with its standard error when it exits non-zero. */
function run(command: string, args: string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf-8', env: { ...process.env, LC_ALL: 'C' } })
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stderr}`)
  return result.stdout
}

/**
 * Links `source`, as `openplc_project_certs.cpp`, after the weak empty table of `openplc_mqtt_certs_weak.cpp` and with
 * a reader, using host g++, and returns the entries the program sees. A weak, static or C++-linkage table reads empty.
 */
export function readCompiledCertTable(source: string): CompiledCertEntry[] {
  const dir = mkdtempSync(join(tmpdir(), 'project-certs-'))
  try {
    const baremetal = join(FIRMWARE_SOURCES, 'Baremetal')
    writeFileSync(join(dir, 'openplc_project_certs.cpp'), source)
    writeFileSync(join(dir, 'reader.cpp'), TABLE_READER)
    run(
      'g++',
      [
        '-std=gnu++17',
        '-w',
        `-I${baremetal}`,
        join(baremetal, 'openplc_mqtt_certs_weak.cpp'),
        'openplc_project_certs.cpp',
        'reader.cpp',
        '-o',
        'reader',
      ],
      dir,
    )
    return run(join(dir, 'reader'), [], dir)
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => {
        const [name, pem] = line.split(' ')
        return {
          name: Buffer.from(name, 'hex').toString('utf-8'),
          pem: Buffer.from(pem ?? '', 'hex').toString('utf-8'),
        }
      })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
