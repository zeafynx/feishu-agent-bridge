import type { AgentCapabilities, AgentInfo } from '../../shared/types'
import { probeVersion } from './cliRunner'
import {
  listOrcaInstalledAgents,
  resolveOrcaBinary,
  runViaOrcaWorkspaceSession,
  type OrcaSessionBinding
} from './orcaSessionRunner'
import type {
  AgentAdapter,
  AgentDetectResult,
  AgentRunResult,
  AgentRunTask,
  AgentStreamUpdate
} from './types'

export interface OrcaRunContext {
  sessionTitle?: string | (() => Promise<string>)
  existingBinding?: OrcaSessionBinding
  onBinding: (binding: OrcaSessionBinding) => Promise<void>
}

export class OrcaAgentAdapter implements AgentAdapter {
  readonly id: string
  readonly displayName: string
  private readonly getFallbackDefault: () => string
  readonly capabilities: AgentCapabilities = {
    supportsStreaming: true,
    supportsReadOnly: false,
    supportsToolApproval: false,
    limitationNote:
      'Executes directly inside the selected Orca Workspace, inheriting its configured Agent Harness, model, account, and MCP settings.'
  }

  constructor(id: string, displayName: string, getFallbackDefault: () => string) {
    this.id = id
    this.displayName = displayName
    this.getFallbackDefault = getFallbackDefault
  }

  async detect(): Promise<AgentDetectResult> {
    const orcaBin = await resolveOrcaBinary()
    if (!orcaBin) {
      return { available: false, reason: 'Orca CLI not found on host' }
    }
    if (!this.id) {
      return { available: true, binaryPath: orcaBin }
    }
    const installed = await listOrcaInstalledAgents()
    const match = installed?.find((a) => a.id === this.id)
    if (!match) {
      return { available: false, reason: 'Not enabled in Orca Settings → Agents' }
    }
    return { available: true, binaryPath: orcaBin }
  }

  async run(
    task: AgentRunTask & { orcaContext?: OrcaRunContext },
    onChunk?: (text: string, update?: AgentStreamUpdate) => void
  ): Promise<AgentRunResult> {
    const res = await runViaOrcaWorkspaceSession({
      agentId: this.id,
      fallbackDefaultAgentId: this.getFallbackDefault(),
      sessionTitle: task.orcaContext?.sessionTitle,
      environment: task.environment,
      workspaceId: task.workspaceId,
      workspaceSelector: task.workspaceSelector,
      workspaceName: task.workspaceName,
      workspacePath: task.workspacePath,
      cwd: task.cwd,
      userPrompt: task.prompt,
      systemPrompt: task.systemPrompt,
      injectSystemPrompt: task.injectSystemPrompt,
      model: task.model,
      safetyMode: task.safetyMode,
      existingBinding: task.orcaContext?.existingBinding,
      signal: task.signal,
      onBinding: task.orcaContext?.onBinding ?? (async () => undefined),
      onChunk
    })

    if (!res.handledByOrca || !res.result) {
      return {
        ok: false,
        text: '',
        error:
          'Selected Orca workspace was not found or is closed. Please re-select an active Orca workspace in "Agent & Triggers".'
      }
    }
    return {
      ...res.result,
      resolvedAgentId: res.resolvedAgentId,
      resolvedCwd: res.resolvedCwd
    }
  }
}

export class AgentRegistry {
  private readonly adapters = new Map<string, OrcaAgentAdapter>()
  private readonly autoAdapter: OrcaAgentAdapter
  private cachedInfo: AgentInfo[] = []
  private defaultAgentId = ''

  constructor() {
    this.autoAdapter = new OrcaAgentAdapter('', 'Workspace Agent', () =>
      this.getDefaultAvailableId()
    )
  }

  async detectAll(): Promise<AgentInfo[]> {
    const orcaBin = await resolveOrcaBinary()
    if (!orcaBin) {
      this.cachedInfo = []
      return []
    }

    const orcaVersion = await probeVersion(orcaBin)
    const installed = await listOrcaInstalledAgents()
    if (!installed || installed.length === 0) {
      this.cachedInfo = []
      return []
    }

    this.adapters.clear()
    this.defaultAgentId = ''
    const results: AgentInfo[] = []

    for (const item of installed) {
      if (item.default) {
        this.defaultAgentId = item.id
      }
      const adapter = new OrcaAgentAdapter(item.id, item.name, () =>
        this.getDefaultAvailableId()
      )
      this.adapters.set(item.id, adapter)
      results.push({
        id: item.id,
        displayName: item.name,
        available: true,
        ...(orcaVersion ? { version: `Orca · ${orcaVersion}` } : {}),
        binaryPath: orcaBin,
        capabilities: adapter.capabilities
      })
    }

    if (!this.defaultAgentId && results[0]) {
      this.defaultAgentId = results[0].id
    }

    this.cachedInfo = results
    return results
  }

  listCached(): AgentInfo[] {
    return [...this.cachedInfo]
  }

  /** Pass `''` to get the workspace-inheriting auto adapter. */
  getAdapter(id: string): OrcaAgentAdapter | undefined {
    if (!id) {
      return this.cachedInfo.length > 0 ? this.autoAdapter : undefined
    }
    return this.adapters.get(id)
  }

  displayNameOf(id: string | undefined): string {
    if (!id) return 'Workspace Default'
    return this.adapters.get(id)?.displayName ?? id
  }

  getDefaultAvailableId(): string {
    if (this.defaultAgentId && this.adapters.has(this.defaultAgentId)) {
      return this.defaultAgentId
    }
    return this.cachedInfo[0]?.id ?? ''
  }
}
