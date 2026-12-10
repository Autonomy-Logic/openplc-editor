/**
 * Editor GsdmlPort adapter: the shared GSDML repository port on the desktop's
 * mechanisms. The parser runs in the main process and files are read and
 * written in the user-level GSDML folder, both over the Electron bridge.
 */

import { createFileGsdmlRowStore } from '../../../backend/shared/profinet/gsdml-file-store'
import { createGsdmlRepositoryPort } from '../../../backend/shared/profinet/gsdml-repository-port'
import type { DescriptionFileStore } from '../../shared/ports/device-description-repository'
import type { GsdmlPort } from '../../shared/ports/gsdml-port'
import type { GsdmlParserMechanism } from '../../shared/ports/gsdml-repository-mechanisms'

type Outcome<T> = { ok: true; value: T } | { ok: false; error: string }

function unwrap<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw new Error(outcome.error)
  return outcome.value
}

export function createEditorGsdmlAdapter(): GsdmlPort {
  const parser: GsdmlParserMechanism = {
    run: (request) => window.bridge.gsdmlParse(request),
  }

  const files: DescriptionFileStore = {
    read: async (name) => unwrap(await window.bridge.gsdmlFileRead(name)),
    write: async (name, text) => unwrap(await window.bridge.gsdmlFileWrite(name, text)),
    remove: async (name) => unwrap(await window.bridge.gsdmlFileRemove(name)),
    list: async () => unwrap(await window.bridge.gsdmlFileList()),
  }

  return createGsdmlRepositoryPort({ parser, store: createFileGsdmlRowStore(files) })
}
