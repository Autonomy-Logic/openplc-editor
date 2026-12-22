import type { AcceleratorPort } from '../ports/accelerator-port'
import type { AgentHistoryPort } from '../ports/agent-history'
import type { AgentSessionTransport } from '../ports/agent-session-transport'
import type { AIPort } from '../ports/ai-port'
import type { AppUpdatePort } from '../ports/app-update-port'
import type { CompilerPort } from '../ports/compiler-port'
import type { DebuggerPort } from '../ports/debugger-port'
import type { DevicePort } from '../ports/device-port'
import type { EdgeAccountPort } from '../ports/edge-account-port'
import type { EditSessionPort } from '../ports/edit-session-port'
import type { EsiPort } from '../ports/esi-port'
import type { EtherCATDiagnosticsPort } from '../ports/ethercat-diagnostics-port'
import type { EtherCATScanPort } from '../ports/ethercat-scan-port'
import type { HmiPreviewPort } from '../ports/hmi-preview-port'
import type { LibraryPort } from '../ports/library-port'
import type { NavigationPort } from '../ports/navigation-port'
import type { OrchestratorPort } from '../ports/orchestrator-port'
import type { PackagePort } from '../ports/package-port'
import type { PlatformCapabilities } from '../ports/platform-capabilities'
import type { ProjectPort } from '../ports/project-port'
import type { RuntimePort } from '../ports/runtime-port'
import type { RuntimeProvisioningPort } from '../ports/runtime-provisioning-port'
import type { SimulatorPort } from '../ports/simulator-port'
import type { StlibSourcePort } from '../ports/stlib-source-port'
import type { SystemPort } from '../ports/system-port'
import type { ThemePort } from '../ports/theme-port'
import type { VersionControlPort } from '../ports/version-control-port'
import type { WindowPort } from '../ports/window-port'

export interface PlatformPorts {
  compiler: CompilerPort
  runtime: RuntimePort
  debugger: DebuggerPort
  simulator: SimulatorPort
  project: ProjectPort
  device: DevicePort
  orchestrator: OrchestratorPort
  system: SystemPort
  window: WindowPort
  accelerator: AcceleratorPort
  theme: ThemePort
  versionControl: VersionControlPort
  navigation: NavigationPort
  library: LibraryPort
  capabilities: PlatformCapabilities
  packages?: PackagePort
  esi?: EsiPort
  /** Builds and runs HMI screen and widget-block previews. */
  hmiPreview?: HmiPreviewPort
  /** Scan modules on a modular coupler via EtherDOG's 0xF050 path. */
  ethercatScan?: EtherCATScanPort
  /** Poll modular-coupler diagnostics (status word + per-module status byte). */
  ethercatDiagnostics?: EtherCATDiagnosticsPort
  ai?: AIPort
  /** Ticket and socket of the agent session with Autonomy Edge; absent where the agent is not offered. */
  agentTransport?: AgentSessionTransport
  /** Where the agent conversations are kept: Edge for an Edge project, the editor itself otherwise. */
  agentHistory?: AgentHistoryPort
  // Gate on `capabilities.hasEdgeAccount`, not on presence: autonomy-node has no Edge account API.
  edgeAccount?: EdgeAccountPort
  editSession?: EditSessionPort
  // Desktop only: the notice that a newer editor is out. Absent on web.
  appUpdate?: AppUpdatePort
  runtimeProvisioning?: RuntimeProvisioningPort
  // Required when `capabilities.hasStLSP` is true.
  stlibSource?: StlibSourcePort
}
