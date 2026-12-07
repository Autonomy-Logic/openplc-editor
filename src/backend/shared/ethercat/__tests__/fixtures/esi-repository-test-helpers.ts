import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { decodeXmlBytes } from '@root/middleware/shared/utils/ethercat/esi-zip-import'

/** Returns the decoded text of the real vendor ESI `esi-real/<name>` under this fixture folder. */
export function readEsiFixture(name: string): string {
  return decodeXmlBytes(new Uint8Array(readFileSync(join(__dirname, 'esi-real', name))))
}
