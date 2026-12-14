import fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import nodePath from 'node:path'

const TIMEOUT_MS = 5000

type TabRequest = <T>(method: string, params: Record<string, string>) => Promise<T>

// The CLI has no command for opening an existing chat. Use the runtime client
// shipped alongside that CLI, so it selects the same Orca profile and host.
async function tabRequests(binary: string, environment: string, signal: AbortSignal): Promise<TabRequest> {
  const resources = nodePath.resolve(await fsPromises.realpath(binary), '..', '..')
  const load = createRequire(nodePath.join(resources, 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js'))
  if (environment === 'local') {
    const { RuntimeClient } = load('./client.js')
    const client = new RuntimeClient(undefined, TIMEOUT_MS, null, null)
    return async (method, params) => (await client.call(method, params, { signal })).result
  }

  // On paired hosts the CLI only advertises chat support for read/send/wait.
  // Use Orca's paired transport with the same chat capabilities for tab RPCs.
  const { getDefaultUserDataPath } = load('./profile/metadata.js')
  const { resolveRemoteConnection } = load('./pairing/runtime-remote-pairing.js')
  const { sendRemoteRuntimeRequestOnSocket } = load('../../shared/remote-runtime/requests/remote-runtime-request-socket.js')
  const { CLI_CLIENT_CAPABILITIES } = load('./connection/websocket-transport.js')
  const connection = await resolveRemoteConnection(getDefaultUserDataPath(), null, environment)
  if (!connection) throw new Error('Orca environment unavailable.')
  const capabilities = [
    ...CLI_CLIENT_CAPABILITIES,
    'agent-session.structured.v1',
    'agent-session.structured.claude.v1',
    'agent-session.structured.registered-agents.v1',
    'agent-session.structured.pi-dialogs.v1'
  ]
  return async (method, params) => {
    const response = await sendRemoteRuntimeRequestOnSocket(
      connection, method, params, TIMEOUT_MS, undefined, undefined, signal, capabilities
    )
    if (!response.ok) throw new Error(response.error?.message || 'Orca tab request failed.')
    return response.result
  }
}

export async function reopenMissingChatTab(
  binary: string, environment: string, address: string, workspaceId: string | undefined, signal: AbortSignal
): Promise<'already-open' | 'reopened' | 'unsupported'> {
  signal.throwIfAborted()
  const request = await tabRequests(binary, environment, signal).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'MODULE_NOT_FOUND') return null
    throw error
  })
  if (!request) return 'unsupported'
  // The binding keeps the original address across /clear. Reveal its current
  // session, which can have a different id, in the owning workspace only.
  const { location } = await request<{
    location: { kind: string; sessionId?: string; worktreeId?: string } | null
  }>('orchestration.partyLocation', { address })
  if (location?.kind !== 'chat' || !location.sessionId || !location.worktreeId ||
      (workspaceId && location.worktreeId !== workspaceId.replace(/^id:/, ''))) {
    throw new Error('Could not locate the bound Orca chat in this workspace.')
  }
  const { sessionId, worktreeId } = location
  // A chat can run without a tab, and an open tab can lack agent status.
  const { tabs } = await request<{ tabs: { type: string; sessionId?: string }[] }>(
    'session.tabs.list', { worktree: `id:${worktreeId}` }
  )
  if (tabs.some(tab => tab.type === 'agent-session' && tab.sessionId === sessionId)) return 'already-open'

  signal.throwIfAborted()
  // A plain local publication has no desktop focus/follow intent. On paired
  // hosts scope navigation to the calling client, leaving the host alone.
  const opened = await request<{ ok: boolean; sessionId?: string; workspaceId?: string; readable?: boolean }>(
    'agentSession.reveal', environment === 'local' ? { sessionId } : { sessionId, navigation: 'caller' }
  )
  if (!opened.ok || opened.sessionId !== sessionId || opened.workspaceId !== worktreeId || !opened.readable) {
    throw new Error('Orca could not reopen the bound chat. Open it manually and retry.')
  }
  return 'reopened'
}
