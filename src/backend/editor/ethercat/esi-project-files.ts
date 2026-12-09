import { basename, dirname, join } from 'path'

import { DescriptionFiles } from '../device-description'
import { resolveProjectDataDir } from '../project/cloud-project-data'

/**
 * File I/O in a project's `devices/esi` folder: the desktop's `EsiFileStore`
 * mechanism. The shared ESI store (`backend/shared/ethercat/esi-file-store.ts`)
 * decides what the files contain.
 */
class EsiProjectFiles {
  private readonly files = new DescriptionFiles('ESI')

  private dir(projectPath: string): string {
    const basePath = basename(projectPath) === 'project.json' ? dirname(projectPath) : projectPath
    // A cloud project is an Edge id, not a directory; its ESI files live in its local data folder.
    return join(resolveProjectDataDir(basePath), 'devices', 'esi')
  }

  read(projectPath: string, name: string): Promise<string | null> {
    return this.files.read(this.dir(projectPath), name)
  }

  write(projectPath: string, name: string, text: string): Promise<void> {
    return this.files.write(this.dir(projectPath), name, text)
  }

  remove(projectPath: string, name: string): Promise<void> {
    return this.files.remove(this.dir(projectPath), name)
  }

  list(projectPath: string): Promise<string[]> {
    return this.files.list(this.dir(projectPath))
  }
}

export { EsiProjectFiles }
