import fsPromises from 'node:fs/promises'
import { createRequire } from 'node:module'
import nodePath from 'node:path'

const TIMEOUT_MS = 5_000
type TabRequest = <T>(method: string, params: Record<string, string>) => Promise<T>

async function cliResources(binary: string): Promise<string> {
  let launcher = await fsPromises.realpath(binary)
  // Orca sets ORCA_CLI_COMMAND to a wrapper on Linux. Read only the literal
  // launcher path from that shim; never evaluate shell code or search other installs.
  if (nodePath.basename(nodePath.dirname(launcher)) === 'linux-orca-cli-shim') {
    const shim = await fsPromises.readFile(launcher, 'utf8')
    const target = /^exec '([^'\r\n]+)' "\$@"$/m.exec(shim)?.[1]
    if (!target || !nodePath.isAbsolute(target)) throw new Error('Unrecognized Orca CLI shim')
    launcher = await fsPromises.realpath(target)
  }
  const bin = nodePath.dirname(launcher)
  if (nodePath.basename(bin) !== 'bin') throw new Error('Orca CLI resources unavailable')
  return nodePath.dirname(bin)
}

// The public CLI can send a turn to a closed chat but cannot restore its tab.
// Load the matching Orca client lazily, only for a verified idle chat with no place.
async function tabRequests(binary: string, environment: string, signal: AbortSignal): Promise<TabRequest> {
  const resources = await cliResources(binary)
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
    signal.throwIfAborted()
    const response = await sendRemoteRuntimeRequestOnSocket(
      connection, method, params, TIMEOUT_MS, undefined, undefined, signal, capabilities
    )
    if (!response.ok) throw new Error('Orca tab request failed.')
    return response.result
  }
}

export async function reopenMissingChatTab(
  binary: string, environment: string, address: string, workspaceId: string, signal: AbortSignal
): Promise<boolean> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  deadline.throwIfAborted()
  const request = await tabRequests(binary, environment, deadline)
  // /clear keeps the original address, but the tab belongs to the current session.
  const { location } = await request<{
    location: { kind: string; sessionId?: string; worktreeId?: string } | null
  }>('orchestration.partyLocation', { address })
  if (location?.kind !== 'chat' || !location.sessionId ||
      location.worktreeId !== workspaceId.replace(/^id:/, '')) return false
  const { sessionId, worktreeId } = location
  // A tab may already be present even when agent show has no status row.
  const { tabs } = await request<{ tabs: { type: string; sessionId?: string }[] }>(
    'session.tabs.list', { worktree: `id:${worktreeId}` }
  )
  if (tabs.some(tab => tab.type === 'agent-session' && tab.sessionId === sessionId)) return true

  deadline.throwIfAborted()
  const opened = await request<{ ok: boolean; sessionId?: string; workspaceId?: string; readable?: boolean }>(
    'agentSession.reveal', environment === 'local' ? { sessionId } : { sessionId, navigation: 'caller' }
  )
  return opened.ok === true && opened.readable === true &&
    opened.sessionId === sessionId && opened.workspaceId === worktreeId
}
