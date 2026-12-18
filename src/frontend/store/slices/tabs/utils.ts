import type { EditorModel } from '../editor/types'
import type { TabsProps } from './types'

const CreatePLCTextualObject = (
  name: string,
  language: 'il' | 'st' | 'python' | 'cpp',
  pouType: 'program' | 'function' | 'function-block',
): EditorModel => ({
  type: 'plc-textual',
  meta: {
    name,
    language,
    path: `/data/pous/${pouType}/${language}/${name}`,
    pouType,
  },
  variable: {
    display: 'table',
    description: '',
    classFilter: 'All',
    selectedRow: '-1',
  },
})

const CreatePLCGraphicalObject = (
  name: string,
  language: 'ld' | 'sfc' | 'fbd',
  pouType: 'program' | 'function' | 'function-block',
): EditorModel => ({
  type: 'plc-graphical',
  meta: {
    name,
    language,
    path: `/data/pous/${pouType}/${language}/${name}`,
    pouType,
  },
  variable: {
    display: 'table',
    description: '',
    classFilter: 'All',
    selectedRow: '-1',
  },
  graphical:
    language === 'ld'
      ? { language, openedRungs: [] }
      : language === 'fbd'
        ? { language, hoveringElement: { elementId: null, hovering: false }, canEditorZoom: true, canEditorPan: true }
        : { language },
})

const CreateEditorModelObject = (
  name: string,
  language: 'il' | 'st' | 'ld' | 'sfc' | 'fbd' | 'python' | 'cpp' | null,
  pouType: 'program' | 'function' | 'function-block' | null,
  derivation?: 'enumerated' | 'structure' | 'array',
): EditorModel => {
  if (derivation) {
    return {
      type: 'plc-datatype',
      meta: { name, derivation },
      structure: { display: 'table', selectedRow: '-1', description: '' },
    }
  }

  if (!language || !pouType) {
    throw new Error('Language and pouType must be defined')
  }

  if (['ld', 'sfc', 'fbd'].includes(language)) {
    return CreatePLCGraphicalObject(name, language as 'ld' | 'sfc' | 'fbd', pouType)
  }

  return CreatePLCTextualObject(name, language as 'il' | 'st' | 'python' | 'cpp', pouType)
}

const CreateResourceEditor = (name = 'Resource'): EditorModel => ({
  type: 'plc-resource',
  meta: { name, path: `/data/configuration/resource` },
  variable: { display: 'table', description: '', selectedRow: '-1' },
  task: { display: 'table', selectedRow: '-1' },
  instance: { display: 'table', selectedRow: '-1' },
})

const CreateDeviceEditor = (
  name = 'device',
  derivation: 'configuration' | 'pin-mapping' | 'orchestrators' | 'runtime-status',
): EditorModel => {
  if (!derivation) throw new Error('Invalid derivation value')
  return {
    type: 'plc-device',
    meta: { name, derivation },
  }
}

const CreateRemoteDeviceEditor = (
  name: string,
  protocol: 'modbus-tcp' | 'ethernet-ip' | 'ethercat' | 'profinet',
): EditorModel => ({
  type: 'plc-remote-device',
  meta: { name, protocol },
})

const CreateEtherCATDeviceEditor = (name: string, busName: string, deviceId: string): EditorModel => ({
  type: 'plc-ethercat-device',
  meta: { name, busName, deviceId },
})

const CreateEtherCATModuleEditor = (
  name: string,
  busName: string,
  deviceId: string,
  moduleId: string,
): EditorModel => ({
  type: 'plc-ethercat-module',
  meta: { name, busName, deviceId, moduleId },
})

const CreateServerEditor = (
  name: string,
  protocol: 'modbus-tcp' | 's7comm' | 'ethernet-ip' | 'opcua',
): EditorModel => ({
  type: 'plc-server',
  meta: { name, protocol },
})

const CreateVendorScreenEditor = (name: string, screenName: string): EditorModel => ({
  type: 'plc-vendor-screen',
  meta: { name, screenName },
})

const CreateDiagnosticsEditor = (name = 'I/O Image Diagnostics'): EditorModel => ({
  type: 'plc-diagnostics',
  meta: { name },
})

const CreatePackageManagerEditor = (name = 'Package Manager'): EditorModel => ({
  type: 'plc-package-manager',
  meta: { name },
})

const CreateLibraryManagerEditor = (name = 'Library Manager'): EditorModel => ({
  type: 'plc-library-manager',
  meta: { name },
})

const CreateUserManagementEditor = (name = 'User Management'): EditorModel => ({
  type: 'plc-user-management',
  meta: { name },
})

const CreatePersistentStorageEditor = (name = 'Persistent Storage'): EditorModel => ({
  type: 'plc-persistent-storage',
  meta: { name },
})

/** Tab and editor name of the project certificate list. */
const CERTIFICATES_TAB_NAME = 'Certificates'

const CreateCertificatesEditor = (name = CERTIFICATES_TAB_NAME): EditorModel => ({
  type: 'plc-certificates',
  meta: { name },
})

const CreateMonitoringEditor = (name = 'Monitoring'): EditorModel => ({
  type: 'plc-monitoring',
  meta: { name },
})

/** Canonical tab name + factory for the Library Project's manifest
 *  editor.  Display label (also the file-slice key the dirty
 *  tracker + save flow look up under); intentionally NOT the on-
 *  disk filename — the file is `library.json` and the save flow
 *  joins it against `project.meta.path` independently. */
const LIBRARY_MANIFEST_TAB_NAME = 'Manifest'

const CreateLibraryManifestEditor = (name = LIBRARY_MANIFEST_TAB_NAME): EditorModel => ({
  type: 'plc-library-manifest',
  meta: { name },
})

/** Read-only source-control diff tab. The tab `name` doubles as the unique
 *  editor key, so it must not collide with the editable POU tab of the same
 *  POU — callers pass a `Diff: <filePath>` style name. `filePath` is the
 *  project-relative path the diff view resolves its before/after content from. */
const CreateDiffViewerEditor = (name: string, filePath: string): EditorModel => ({
  type: 'diff-viewer',
  meta: { name, filePath },
})

/**
 * A Global Variable List opens on its members, as a table — the same view a POU's
 * variables and the resource globals open on, and the one most edits want.
 *
 * The declaration view is the other half, and it is where `structure.code` becomes the
 * list's draft buffer so a save landing mid-edit can fold it in
 * (`reconcileGlobalVariableListText`). That buffer is undefined in table mode, which is
 * correct rather than a gap: a table edit commits to the project as it happens, so there
 * is no unsaved text for a save to fold, and both `reconcileGlobalVariableListText` and
 * `regenerateGlobalVariableListText` return early unless the display is `'code'`. The
 * editor moves the model to `'code'` itself when a list arrives with a declaration that
 * could not be parsed, so that buffer exists whenever there is text only it can hold.
 */
const CreateGlobalVariableListEditor = (name: string): EditorModel => ({
  type: 'plc-global-variable-list',
  meta: { name },
  structure: { display: 'table', selectedRow: '-1', description: '' },
})

/** Tab and file-registry name of HMI Settings; not an identifier, so no screen or POU can take it. */
const HMI_SETTINGS_TAB_NAME = 'HMI Settings'

const CreateHmiEditor = (name: string, kind: 'screen' | 'widget'): EditorModel => ({
  type: 'plc-hmi',
  meta: { name, kind },
})

const CreateHmiSettingsEditor = (name = HMI_SETTINGS_TAB_NAME): EditorModel => ({
  type: 'plc-hmi-settings',
  meta: { name },
})

const CreateEditorObjectFromTab = (tab: TabsProps): EditorModel => {
  const { elementType, name } = tab
  switch (elementType.type) {
    case 'program':
      return CreateEditorModelObject(name, elementType.language, 'program')
    case 'function':
      return CreateEditorModelObject(name, elementType.language, 'function')
    case 'function-block':
      return CreateEditorModelObject(name, elementType.language, 'function-block')
    case 'data-type':
      return CreateEditorModelObject(name, null, null, elementType.derivation)
    case 'global-variable-list':
      return CreateGlobalVariableListEditor(name)
    case 'resource':
      return CreateResourceEditor(name)
    case 'device':
      return CreateDeviceEditor(name, elementType.derivation)
    case 'remote-device':
      return CreateRemoteDeviceEditor(name, elementType.protocol)
    case 'ethercat-device':
      return CreateEtherCATDeviceEditor(name, elementType.busName, elementType.deviceId)
    case 'ethercat-module':
      return CreateEtherCATModuleEditor(name, elementType.busName, elementType.deviceId, elementType.moduleId)
    case 'server':
      return CreateServerEditor(name, elementType.protocol)
    case 'vendor-screen':
      return CreateVendorScreenEditor(name, elementType.screenName)
    case 'diagnostics':
      return CreateDiagnosticsEditor(name)
    case 'package-manager':
      return CreatePackageManagerEditor(name)
    case 'library-manager':
      return CreateLibraryManagerEditor(name)
    case 'library-manifest':
      return CreateLibraryManifestEditor(name)
    case 'user-management':
      return CreateUserManagementEditor(name)
    case 'persistent-storage':
      return CreatePersistentStorageEditor(name)
    case 'certificates':
      return CreateCertificatesEditor(name)
    case 'monitoring':
      return CreateMonitoringEditor(name)
    case 'diff-viewer':
      return CreateDiffViewerEditor(name, elementType.filePath)
    case 'hmi-screen':
      return CreateHmiEditor(name, 'screen')
    case 'hmi-widget':
      return CreateHmiEditor(name, 'widget')
    case 'hmi-settings':
      return CreateHmiSettingsEditor(name)
  }
}

export {
  CERTIFICATES_TAB_NAME,
  CreateCertificatesEditor,
  CreateDeviceEditor,
  CreateDiagnosticsEditor,
  CreateDiffViewerEditor,
  CreateEditorModelObject,
  CreateEditorObjectFromTab,
  CreateEtherCATDeviceEditor,
  CreateEtherCATModuleEditor,
  CreateGlobalVariableListEditor,
  CreateHmiEditor,
  CreateHmiSettingsEditor,
  CreateLibraryManagerEditor,
  CreateLibraryManifestEditor,
  CreateMonitoringEditor,
  CreatePackageManagerEditor,
  CreatePersistentStorageEditor,
  CreatePLCGraphicalObject,
  CreatePLCTextualObject,
  CreateRemoteDeviceEditor,
  CreateResourceEditor,
  CreateServerEditor,
  CreateUserManagementEditor,
  CreateVendorScreenEditor,
  HMI_SETTINGS_TAB_NAME,
  LIBRARY_MANIFEST_TAB_NAME,
}
