import { createHash, randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { deliverChatMail } from './orcaChatRelay'
import { reopenMissingChatTab } from './orcaChatTab'
import { FeishuTurnStop, feishuRunHeader, ownsFeishuPrompt } from './feishuTurn'
import type { OrcaEnvironmentOption, SafetyMode, WorkspaceOption } from '../../shared/types'
import { findBinary, spawnCli } from './cliRunner'
import type { AgentProcessStep, AgentRunResult, AgentStreamUpdate } from './types'

export interface OrcaInstalledAgent {
  id: string
  name: string
  default: boolean
}

export interface OrcaModelEffort {
  value: string
  label?: string
  description?: string
}

export interface OrcaAgentModel {
  id: string
  label?: string
  name?: string
  description?: string
  default?: boolean
  isDefault?: boolean
  efforts?: Array<string | OrcaModelEffort>
  defaultEffort?: string
}

export interface OrcaSessionBinding {
  orcaSessionId: string
  orcaHandle: string
  orcaSurface: 'chat' | 'terminal'
}

interface OrcaCliEnvelope<T = unknown> {
  ok?: boolean
  result?: T
  error?: { code?: string; message?: string; data?: Record<string, unknown> }
}

interface OrcaReadEntry {
  kind?: 'message' | 'error' | 'tool' | string
  role?: 'user' | 'assistant' | string
  name?: string
  state?: string
  text?: string
}

interface OrcaReadResult {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  agent?: string
  entries?: OrcaReadEntry[]
  state?: 'working' | 'blocked' | 'waiting' | 'done' | string
}

interface OrcaShowPlace {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  agent?: string
  state?: 'working' | 'blocked' | 'waiting' | 'done' | string
  paneKey?: string
  title?: string
  worktreeId?: string
  lastAssistantMessage?: string
  updatedAt?: number
}

interface OrcaShowResult {
  orcaSessionId?: string
  kind?: 'chat' | 'terminal'
  places?: OrcaShowPlace[]
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Normalizes a workspace path for comparison: unified separators, no trailing slash, case-insensitive on Windows. */
function normalizeWorkspacePath(raw: string): string {
  const unified = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/**
 * On Linux, Orca's install root contains both the Electron GUI binary (`<root>/orca-ide`)
 * and the actual CLI launcher script (`<root>/resources/bin/orca-ide`).
 * Given a candidate executable (or symlink to it), returns the sibling CLI launcher if present.
 */
async function findSiblingLinuxOrcaCli(binaryPath: string): Promise<string | null> {
  const resolved = await realpath(binaryPath).catch(() => binaryPath)
  const siblingCli = join(dirname(resolved), 'resources', 'bin', 'orca-ide')
  return findBinary(siblingCli)
}

/**
 * Redirects a Linux Electron GUI binary (or symlink to it) to its sibling CLI launcher
 * (`<appDir>/resources/bin/orca-ide`), while leaving standalone wrapper scripts unchanged.
 */
export async function resolveLinuxOrcaCliPath(binaryPath: string): Promise<string> {
  return (await findSiblingLinuxOrcaCli(binaryPath)) ?? binaryPath
}

/**
 * On Windows, the Orca install root contains the Electron GUI (`Orca.exe`) and
 * the actual CLI launcher under `resources\bin\orca.exe` (or a `.cmd` shim).
 * `which('orca')` searches the current directory first, so the plugin host can
 * resolve `%LOCALAPPDATA%\Programs\orca\Orca.exe` instead of the CLI. Walk the
 * candidate (and a few ancestors for helper executables) to find the sibling
 * CLI launcher.
 */
async function findSiblingWindowsOrcaCli(binaryPath: string): Promise<string | null> {
  let dir = dirname(await realpath(binaryPath).catch(() => binaryPath))
  for (let depth = 0; depth < 5; depth += 1) {
    for (const name of ['orca.exe', 'orca.cmd', 'orca']) {
      const found = await findBinary(join(dir, 'resources', 'bin', name))
      if (found) return found
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

export async function resolveWindowsOrcaCliPath(binaryPath: string): Promise<string> {
  return (await findSiblingWindowsOrcaCli(binaryPath)) ?? binaryPath
}

export async function resolveOrcaBinary(): Promise<string | null> {
  const fromEnv = process.env.ORCA_CLI_COMMAND?.trim()
  if (fromEnv) {
    const found = await findBinary(fromEnv)
    if (found) {
      if (process.platform === 'linux') return resolveLinuxOrcaCliPath(found)
      if (process.platform === 'win32') return resolveWindowsOrcaCliPath(found)
      return found
    }
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const programFiles = process.env.ProgramFiles
    const candidates = [
      process.execPath,
      ...(localAppData
        ? [
            join(localAppData, 'Programs', 'orca', 'Orca.exe'),
            join(localAppData, 'Programs', 'orca', 'Orca Agents.exe')
          ]
        : []),
      ...(programFiles ? [join(programFiles, 'Orca', 'Orca.exe')] : [])
    ]
    for (const candidate of candidates) {
      const sibling = await findSiblingWindowsOrcaCli(candidate)
      if (sibling) return sibling
    }
    const found = await findBinary('orca')
    return found ? resolveWindowsOrcaCliPath(found) : null
  }
  if (process.platform === 'linux') {
    const configHome = process.env.XDG_CONFIG_HOME
    const configDir = configHome && isAbsolute(configHome)
      ? configHome
      : join(homedir(), '.config')
    // Bare `orca` on Linux can launch GNOME's screen reader instead of Orca IDE.
    // Also, the plugin host's PATH can include Orca's install root (e.g. `/opt/stably-orca`),
    // causing `findBinary('orca-ide')` to match the Electron GUI binary instead of `resources/bin/orca-ide`.
    const found = (await findBinary('orca-ide'))
      ?? (await findBinary('/opt/stably-orca/resources/bin/orca-ide'))
      ?? (await findBinary(join(configDir, 'orca', 'linux-orca-cli-shim', 'orca')))
      ?? (await findSiblingLinuxOrcaCli(process.execPath))
    return found ? resolveLinuxOrcaCliPath(found) : null
  }
  return findBinary('orca')
}

async function runOrcaJson<T>(
  orcaBin: string,
  args: string[],
  signal: AbortSignal,
  cwd?: string
): Promise<OrcaCliEnvelope<T>> {
  const res = await spawnCli({
    binaryPath: orcaBin,
    args: [...args, '--json'],
    cwd,
    signal
  })
  const raw = res.stdout.trim()
  if (!raw) {
    return {
      ok: false,
      error: { message: res.stderr.trim() || `orca ${args[0]} exited with ${res.exitCode}` }
    }
  }
  try {
    return JSON.parse(raw) as OrcaCliEnvelope<T>
  } catch {
    return {
      ok: false,
      error: { message: res.stderr.trim() || raw.slice(0, 300) }
    }
  }
}

export async function listOrcaAgentModels(
  agentId: string,
  options?: { worktree?: string; environment?: string; signal?: AbortSignal }
): Promise<OrcaAgentModel[] | null> {
  const trimmedAgent = agentId.trim()
  if (!trimmedAgent) return null
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return null
  const envName = options?.environment?.trim() || 'local'
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 15000)
  const signal = options?.signal ? AbortSignal.any([options.signal, ctrl.signal]) : ctrl.signal
  try {
    const args = ['agent', 'models', '--agent', trimmedAgent, '--environment', envName]
    if (options?.worktree?.trim()) {
      args.push('--worktree', options.worktree.trim())
    }
    const env = await runOrcaJson<{ models?: OrcaAgentModel[] }>(orcaBin, args, signal)
    const fromResult = env.result?.models
    const fromError = (env.error?.data as { models?: unknown } | undefined)?.models
    const models = Array.isArray(fromResult)
      ? fromResult
      : Array.isArray(fromError)
        ? (fromError as OrcaAgentModel[])
        : null
    if (!models) return null
    return models.filter(
      (model): model is OrcaAgentModel =>
        Boolean(model) && typeof model.id === 'string' && model.id.trim().length > 0
    )
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface OrcaSendResult {
  ok: boolean
  requestId?: string
  status?: string
  error?: string
}

interface OrcaWaitResult {
  ok: boolean
  status?: string
  outcome?: string
  turn?: string
  error?: string
  aborted?: boolean
}

async function sendOrcaChatMessage(
  orcaBin: string,
  sessionId: string,
  text: string,
  signal: AbortSignal,
  options?: { environment?: string }
): Promise<OrcaSendResult> {
  const envName = options?.environment?.trim() || 'local'
  const fullId = sessionId.startsWith('orca_session_id:')
    ? sessionId
    : `orca_session_id:${sessionId}`
  const env = await runOrcaJson<Record<string, unknown>>(
    orcaBin,
    ['agent', 'send', fullId, text, '--environment', envName],
    signal
  )
  if (!env.ok) {
    return { ok: false, error: env.error?.message || 'orca agent send failed' }
  }
  const result = env.result ?? {}
  const receipt = (result.receipt ?? {}) as Record<string, unknown>
  const requestId =
    typeof receipt.requestId === 'string'
      ? receipt.requestId
      : typeof result.requestId === 'string'
        ? result.requestId
        : typeof result.request_id === 'string'
          ? result.request_id
          : typeof result.id === 'string'
            ? result.id
            : undefined
  const status = typeof result.status === 'string' ? result.status : 'accepted'
  const receiptSession =
    typeof receipt.orcaSessionId === 'string' ? normalizeUuid(receipt.orcaSessionId) : undefined
  if (
    status !== 'accepted' ||
    !requestId ||
    (receiptSession && receiptSession !== normalizeUuid(sessionId))
  ) {
    return {
      ok: false,
      status,
      error: 'Orca did not confirm delivery to the bound chat.'
    }
  }
  return { ok: true, requestId, status }
}

async function waitOrcaSendRequest(
  orcaBin: string,
  requestId: string,
  signal: AbortSignal,
  options?: { environment?: string; timeoutSec?: number }
): Promise<OrcaWaitResult> {
  const envName = options?.environment?.trim() || 'local'
  const timeoutSec = Math.min(600, Math.max(5, Math.round(options?.timeoutSec ?? 300)))
  const res = await spawnCli({
    binaryPath: orcaBin,
    args: [
      'agent',
      'wait',
      requestId,
      '--timeout',
      String(timeoutSec),
      '--environment',
      envName,
      '--json'
    ],
    signal
  })
  if (res.aborted || signal.aborted) {
    return { ok: false, aborted: true, status: 'aborted', error: 'Cancelled while waiting for Orca turn.' }
  }
  const raw = res.stdout.trim()
  if (raw) {
    try {
      const env = JSON.parse(raw) as OrcaCliEnvelope<Record<string, unknown>>
      const result = env.result ?? {}
      const status = typeof result.status === 'string' ? result.status : undefined
      const outcome = typeof result.outcome === 'string' ? result.outcome : undefined
      const turn = typeof result.turn === 'string' ? result.turn : undefined
      if (status === 'timed_out') {
        return {
          ok: false,
          status,
          outcome,
          turn,
          error: env.error?.message || 'Orca agent wait timed out.'
        }
      }
      if (env.ok || status === 'done' || status === 'shared') {
        return {
          ok: status === 'done' || status === 'shared' || Boolean(env.ok),
          status,
          outcome,
          turn,
          ...(env.ok ? {} : { error: env.error?.message || `Orca turn ${status ?? 'failed'}.` })
        }
      }
      return {
        ok: false,
        status,
        outcome,
        turn,
        error: env.error?.message || res.stderr.trim() || `orca agent wait exited ${res.exitCode}`
      }
    } catch {
      // Fall through to exit-code handling
    }
  }
  if (res.exitCode === 0) return { ok: true, status: 'done' }
  if (res.exitCode === 2) return { ok: false, status: 'timed_out', error: 'Orca agent wait timed out.' }
  return {
    ok: false,
    error: res.stderr.trim() || `orca agent wait exited ${res.exitCode}`
  }
}

export async function listOrcaInstalledAgents(): Promise<OrcaInstalledAgent[] | null> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 6000)
  try {
    const env = await runOrcaJson<{ agents?: OrcaInstalledAgent[] }>(
      orcaBin,
      ['agent', 'installed', '--environment', 'local'],
      ctrl.signal
    )
    if (!env.ok || !Array.isArray(env.result?.agents)) return null
    return env.result.agents
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

interface OrcaEnvironmentListRow {
  id?: string
  name?: string
  connectionDependency?: string
  orcadDeployment?: { sshTargetId?: string }
}

interface OrcaHostListRow {
  kind?: string
  id?: string
  name?: string
  connected?: boolean
  connectionStatus?: string
}

export async function listOrcaEnvironments(): Promise<OrcaEnvironmentOption[]> {
  const localEnv: OrcaEnvironmentOption = {
    id: 'local',
    name: 'local',
    kind: 'local',
    connected: true
  }
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return [localEnv]
  const signal = AbortSignal.timeout(5000)
  try {
    const [envRes, hostRes] = await Promise.all([
      runOrcaJson<{ environments?: OrcaEnvironmentListRow[] }>(orcaBin, ['environment', 'list'], signal),
      runOrcaJson<{ hosts?: OrcaHostListRow[] }>(orcaBin, ['host', 'list'], signal)
    ])
    const sshStatusById = new Map<string, boolean>()
    for (const h of hostRes.result?.hosts ?? []) {
      if (h.kind === 'ssh' && h.id) {
        sshStatusById.set(h.id, h.connected === true || h.connectionStatus === 'connected')
      }
    }
    const out: OrcaEnvironmentOption[] = [localEnv]
    const seen = new Set<string>(['local'])
    for (const row of envRes.result?.environments ?? []) {
      const envId = (row.name || row.id || '').trim()
      if (!envId || seen.has(envId)) continue
      seen.add(envId)
      const isSsh = row.connectionDependency === 'ssh-tunnel' || Boolean(row.orcadDeployment?.sshTargetId)
      const sshId = row.orcadDeployment?.sshTargetId
      const connected = sshId ? (sshStatusById.get(sshId) ?? true) : true
      out.push({
        id: envId,
        name: row.name?.trim() || envId,
        kind: isSsh ? 'ssh' : 'remote',
        connected
      })
    }
    return out
  } catch {
    return [localEnv]
  }
}

interface OrcaWorktreePsRow {
  worktreeId?: string
  repo?: string
  bot?: string | null
  displayName?: string
  path?: string
  branch?: string
  hostId?: string
  workspaceKind?: string
  isArchived?: boolean
  isActive?: boolean
  agents?: Array<{ agentType?: string }>
  address?: { environment?: string; worktree?: string } | null
}

interface OrcaWorktreeListRow {
  id?: string
  displayName?: string
  path?: string
  branch?: string
  hostId?: string
  isArchived?: boolean
  createdWithAgent?: string
}

export interface ResolvedOrcaWorkspace {
  selector: string
  id?: string
  resolvedPath?: string
  displayName?: string
  defaultAgentId?: string
}

/**
 * Resolves a selector accepted by `orca ... --worktree` for one worktree row.
 * `address.worktree` is already a selector; otherwise `id:` / `path:` are valid forms.
 */
function worktreeSelector(row: OrcaWorktreePsRow): string | undefined {
  if (row.address?.worktree) return row.address.worktree
  if (row.worktreeId) return `id:${row.worktreeId}`
  if (row.path) return `path:${row.path}`
  return undefined
}

function createdAgentFor(
  createdAgentMap: Map<string, string>,
  worktreeId: string | undefined
): string | undefined {
  if (!worktreeId) return undefined
  const bare = worktreeId.replace(/^id:/, '')
  return (
    createdAgentMap.get(worktreeId) ??
    createdAgentMap.get(bare) ??
    createdAgentMap.get(`id:${bare}`)
  )
}

function toResolvedWorkspace(
  row: OrcaWorktreePsRow,
  createdAgentMap: Map<string, string>
): ResolvedOrcaWorkspace | null {
  const selector = worktreeSelector(row)
  if (!selector) return null
  const defaultAgentId =
    createdAgentFor(createdAgentMap, row.worktreeId) ||
    row.agents?.find((a) => typeof a.agentType === 'string' && a.agentType)?.agentType
  return {
    selector,
    ...(row.worktreeId ? { id: row.worktreeId } : {}),
    ...(row.path ? { resolvedPath: row.path } : {}),
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(defaultAgentId ? { defaultAgentId } : {})
  }
}

function toResolvedFromList(row: OrcaWorktreeListRow): ResolvedOrcaWorkspace | null {
  if (!row.id) return null
  return {
    selector: row.id.startsWith('folder:') ? row.id : `id:${row.id}`,
    id: row.id,
    ...(row.path ? { resolvedPath: row.path } : {}),
    ...(row.displayName ? { displayName: row.displayName } : {}),
    ...(row.createdWithAgent ? { defaultAgentId: row.createdWithAgent } : {})
  }
}

function rowMatchesWorkspaceId(row: OrcaWorktreePsRow, workspaceId: string): boolean {
  const bare = workspaceId.replace(/^id:/, '')
  const candidates = [row.worktreeId, row.address?.worktree, row.address?.worktree?.replace(/^id:/, '')]
  return candidates.some(
    (value) => value === workspaceId || value === bare || (value && `id:${value}` === workspaceId)
  )
}

export async function listOrcaWorkspaces(environment = 'local'): Promise<{
  defaultWorkspaceId: string
  defaultCwd: string
  workspaces: WorkspaceOption[]
} | null> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return null
  const envName = environment.trim() || 'local'
  const signal = AbortSignal.timeout(6000)

  const [psEnv, listEnv] = await Promise.all([
    runOrcaJson<{ worktrees?: OrcaWorktreePsRow[] }>(
      orcaBin,
      ['worktree', 'ps', '--environment', envName],
      signal
    ),
    runOrcaJson<{ worktrees?: OrcaWorktreeListRow[] }>(
      orcaBin,
      ['worktree', 'list', '--environment', envName],
      signal
    )
  ])

  const createdAgentMap = new Map<string, string>()
  for (const row of listEnv.result?.worktrees ?? []) {
    if (row.id && row.createdWithAgent) {
      createdAgentMap.set(row.id, row.createdWithAgent)
    }
  }

  const listRows = (listEnv.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && r.id && (!r.hostId || r.hostId === 'local')
  )
  const psRows = (psEnv.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && r.worktreeId && (!r.hostId || r.hostId === 'local')
  )

  const workspaces: WorkspaceOption[] = []
  const seen = new Set<string>()
  for (const r of psRows) {
    const resolved = toResolvedWorkspace(r, createdAgentMap)
    if (!resolved?.id) continue
    seen.add(resolved.id)
    workspaces.push({
      id: resolved.id,
      environment: envName,
      selector: resolved.selector,
      name: r.displayName || resolved.id,
      project: r.repo || null,
      ...(r.bot ? { bot: r.bot } : {}),
      path: r.path || '',
      branch: r.branch || null,
      kind: r.workspaceKind === 'folder-workspace' ? 'folder' : 'worktree',
      hostId: envName,
      ...(resolved.defaultAgentId ? { defaultAgentId: resolved.defaultAgentId } : {}),
      ...(r.isActive ? { isActive: true } : {})
    })
  }

  // `worktree ps` may omit idle workspaces; `worktree list` still knows them.
  for (const row of listRows) {
    if (!row.id || seen.has(row.id)) continue
    const resolved = toResolvedFromList(row)
    if (!resolved?.id) continue
    workspaces.push({
      id: resolved.id,
      environment: envName,
      selector: resolved.selector,
      name: row.displayName || resolved.id,
      project: null,
      path: row.path || '',
      branch: row.branch || null,
      kind: 'worktree',
      hostId: envName,
      ...(resolved.defaultAgentId ? { defaultAgentId: resolved.defaultAgentId } : {})
    })
  }

  if (workspaces.length === 0) return null
  workspaces.sort(
    (a, b) =>
      (a.project ?? '').localeCompare(b.project ?? '') ||
      a.name.localeCompare(b.name) ||
      a.path.localeCompare(b.path)
  )
  const active = workspaces.find((w) => w.isActive) ?? workspaces[0]
  return {
    defaultWorkspaceId: active?.id ?? '',
    defaultCwd: active?.path ?? '',
    workspaces
  }
}

export async function resolveOrcaWorktreeSelector(
  orcaBin: string,
  workspaceId: string | undefined,
  cwd: string | undefined,
  signal: AbortSignal,
  selectorHint?: string,
  displayNameHint?: string,
  environment = 'local'
): Promise<ResolvedOrcaWorkspace | null> {
  const envName = environment.trim() || 'local'
  const [ps, listEnv] = await Promise.all([
    runOrcaJson<{ worktrees?: OrcaWorktreePsRow[] }>(
      orcaBin,
      ['worktree', 'ps', '--environment', envName],
      signal
    ),
    runOrcaJson<{ worktrees?: OrcaWorktreeListRow[] }>(
      orcaBin,
      ['worktree', 'list', '--environment', envName],
      signal
    )
  ])

  const rows = (ps.result?.worktrees ?? []).filter(
    (r) => !r.isArchived && (!r.hostId || r.hostId === 'local')
  )

  const createdAgentMap = new Map<string, string>()
  for (const w of listEnv.result?.worktrees ?? []) {
    if (w.id && w.createdWithAgent) {
      createdAgentMap.set(w.id, w.createdWithAgent)
    }
  }

  const cleanWsId = workspaceId?.trim()
  const cleanCwd = cwd?.trim() ? normalizeWorkspacePath(cwd.trim()) : undefined

  // 1. Exact workspaceId match. This is the only reliable identity when several
  //    workspaces share the same directory.
  if (cleanWsId) {
    const byId = rows.find((r) => rowMatchesWorkspaceId(r, cleanWsId))
    const resolved = byId ? toResolvedWorkspace(byId, createdAgentMap) : null
    if (resolved) return resolved

    // Idle worktrees can be absent from `worktree ps` but present in `worktree list`.
    const bareId = cleanWsId.replace(/^id:/, '')
    const listMatch = (listEnv.result?.worktrees ?? []).find(
      (w) =>
        (!w.hostId || w.hostId === 'local') &&
        !w.isArchived &&
        (w.id === cleanWsId || w.id === bareId)
    )
    const fromList = listMatch ? toResolvedFromList(listMatch) : null
    if (fromList) return fromList

    // Folder workspaces (and host-only rows) are not always returned by
    // `worktree ps`; trust the explicit selector we obtained from workspace.list.
    if (selectorHint) {
      return {
        selector: selectorHint,
        id: cleanWsId,
        ...(cleanCwd ? { resolvedPath: cleanCwd } : {}),
        ...(displayNameHint ? { displayName: displayNameHint } : {})
      }
    }
    // Explicit workspaceId was configured, do not silently jump to an unrelated workspace.
    return null
  }

  // 2. Active focused workspace when no workspaceId & no explicit path override.
  if (rows.length === 0) return null
  if (!cleanCwd) {
    const active = rows.find((r) => r.isActive) ?? rows[0]
    return active ? toResolvedWorkspace(active, createdAgentMap) : null
  }

  // 3. Legacy fallback by path (prefer active workspace on that path if multiple share it).
  const exactMatches = rows.filter((r) => r.path && normalizeWorkspacePath(r.path) === cleanCwd)
  const exact = exactMatches.find((r) => r.isActive) ?? exactMatches[0]
  if (exact) {
    const resolved = toResolvedWorkspace(exact, createdAgentMap)
    if (resolved) return resolved
  }

  const enclosing = rows
    .filter((r) => r.path && cleanCwd.startsWith(`${normalizeWorkspacePath(r.path)}/`))
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))[0]
  if (enclosing) {
    return toResolvedWorkspace(enclosing, createdAgentMap)
  }

  return null
}

async function inspectSession(
  orcaBin: string,
  orcaSessionId: string,
  signal: AbortSignal,
  environment = 'local',
  phase: 'before-send' | 'poll' = 'poll',
  limit = 50
): Promise<{ show: OrcaShowResult | null; read: OrcaReadResult | null; missing: boolean }> {
  const envName = environment.trim() || 'local'
  const fullId = orcaSessionId.startsWith('orca_session_id:')
    ? orcaSessionId
    : `orca_session_id:${orcaSessionId}`

  const showRequest = runOrcaJson<OrcaShowResult>(
    orcaBin,
    ['agent', 'show', fullId, '--environment', envName],
    signal
  )
  // Before delivery, show alone decides whether the binding still exists.
  // Polling starts both requests in parallel and never triggers a new launch.
  if (phase === 'before-send') {
    const show = await showRequest
    if (!show.ok || !show.result) {
      const missing = show.ok === false && show.error?.code === 'agent_unknown'
      return { show: null, read: null, missing }
    }
  }
  const [showEnv, readEnv] = await Promise.all([
    showRequest,
    runOrcaJson<OrcaReadResult>(
      orcaBin,
      ['agent', 'read', fullId, '--limit', String(limit), '--environment', envName],
      signal
    )
  ])

  return {
    show: showEnv.ok ? (showEnv.result ?? null) : null,
    read: readEnv.ok ? (readEnv.result ?? null) : null,
    missing: false
  }
}

const ORCA_ENVELOPE_RE = /^──── From: (?:STRUCTWORKER_[\w-]+|DISPATCH:CTX_[\w-]+|ORCA:ITEMS) .* ────\r?\n/

function envelopeReply(entries: OrcaReadEntry[], start: number): { text: string; next: number } {
  let text = ''
  let i = start + 1
  while (i < entries.length) {
    const next = entries[i]!
    if (next.kind === 'message' && next.role === 'user') break
    if (next.kind === 'message' && next.role === 'assistant') text = next.text?.trim() ?? ''
    i++
  }
  return { text, next: i }
}

function replyId(source: string, text: string): string {
  return createHash('sha256').update(source).update('\0').update(text).digest('hex').slice(0, 32)
}

// A Feishu turn ends before its workers report back. Only the coordinating
// chat's final answer to each subsequent Orca envelope belongs to the topic.
export function topicReplies(entries: OrcaReadEntry[], cursor: string) {
  const replies: { id: string; text: string }[] = []
  // A truncated window can hide a local prompt as well as the Feishu cursor.
  // null = no proven owner; [] = owned turn, nothing new to deliver.
  let active = false
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.kind !== 'message' || entry.role !== 'user') continue
    const source = entry.text ?? ''
    if (ownsFeishuPrompt(source, cursor)) {
      active = true
      continue
    }
    if (!ORCA_ENVELOPE_RE.test(source)) {
      if (active) return replies.length ? replies : null // a different turn owns the rest
      continue
    }
    const { text, next } = envelopeReply(entries, i)
    i = next - 1
    if (!text || text === 'NO_REPLY') continue
    const id = replyId(source, text)
    if (id === cursor) active = true
    else if (active) replies.push({ id, text })
  }
  return active ? replies : null
}

export async function readTopicReplies(sessionId: string, cursor: string, environment = 'local') {
  const bin = await resolveOrcaBinary()
  if (!bin) throw new Error('Orca CLI unavailable')
  const normalizedId = normalizeUuid(sessionId)
  const read = () => runOrcaJson<OrcaReadResult>(bin, [
    'agent', 'read', 'orca_session_id:' + normalizedId, '--limit', '100', '--environment', environment
  ], AbortSignal.timeout(10_000))
  let result: OrcaReadResult | undefined
  let ok = false
  // The status event can precede the final transcript write. Retry briefly
  // while Orca still reports the turn as working.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await sleep(500)
    const res = await read()
    result = res.result
    ok = res.ok === true
    if (!ok || result?.state !== 'working') break
  }
  if (!ok) throw new Error('Could not read bound Orca Chat')
  const returnedId = result?.orcaSessionId ? normalizeUuid(result.orcaSessionId) : ''
  if (returnedId !== normalizedId || result?.kind !== 'chat' || result?.state !== 'done') return []
  const entries = result.entries ?? []
  return topicReplies(entries, cursor)
}

export function normalizeUuid(raw: string): string {
  let out = raw.trim()
  if (out.startsWith('orca_session_id:')) {
    out = out.slice('orca_session_id:'.length)
  }
  if (out.startsWith('structured-agent-session-')) {
    out = out.slice('structured-agent-session-'.length)
  }
  const colonIdx = out.indexOf(':')
  if (colonIdx > 0) {
    out = out.slice(0, colonIdx)
  }
  return out
}

function extractLaunchHandles(rawResult: Record<string, unknown>): {
  orcaSessionId?: string
  handle?: string
  surface: 'chat' | 'terminal'
  paneKey?: string
} {
  const launch = (rawResult.launch ?? rawResult) as Record<string, unknown>
  const outcome = (launch.outcome ?? {}) as Record<string, unknown>
  const kind = outcome.kind === 'terminal' ? 'terminal' : 'chat'
  const handle =
    typeof outcome.handle === 'string'
      ? outcome.handle
      : typeof rawResult.agentTerminalHandle === 'string'
        ? rawResult.agentTerminalHandle
        : undefined

  let sessionId: string | undefined
  if (typeof outcome.sessionId === 'string' && outcome.sessionId) {
    sessionId = normalizeUuid(outcome.sessionId)
  } else if (handle?.startsWith('orca_session_id:')) {
    sessionId = normalizeUuid(handle)
  } else if (typeof launch.sessionId === 'string' && launch.sessionId) {
    sessionId = normalizeUuid(launch.sessionId)
  } else if (typeof launch.orcaSessionId === 'string' && launch.orcaSessionId) {
    sessionId = normalizeUuid(launch.orcaSessionId)
  } else if (typeof rawResult.sessionId === 'string' && rawResult.sessionId) {
    sessionId = normalizeUuid(rawResult.sessionId)
  } else if (kind === 'chat' && handle && !handle.startsWith('term_')) {
    sessionId = normalizeUuid(handle)
  }

  return {
    orcaSessionId: sessionId,
    handle: handle ?? (sessionId ? `orca_session_id:${sessionId}` : undefined),
    paneKey: typeof outcome.paneKey === 'string' ? outcome.paneKey : undefined,
    surface: kind
  }
}

async function discoverNewSessionId(
  orcaBin: string,
  worktreeSelector: string,
  agentId: string,
  paneKey: string,
  signal: AbortSignal,
  environment = 'local'
): Promise<string | undefined> {
  const envName = environment.trim() || 'local'
  for (let i = 0; i < 12 && !signal.aborted; i++) {
    const env = await runOrcaJson<{ agents?: OrcaShowPlace[] }>(orcaBin,
      ['agent', 'list', '--environment', envName, '--worktree', worktreeSelector], signal)
    const row = env.result?.agents?.find(a => a.agent === agentId && a.paneKey === paneKey)
    if (row?.orcaSessionId) return normalizeUuid(row.orcaSessionId)
    await sleep(600, signal)
  }
  return undefined
}

export async function listSelectableChats(
  workspaceId: string | undefined,
  cwd: string,
  agentId?: string,
  selectorHint?: string,
  environment = 'local'
) {
  const envName = environment.trim() || 'local'
  const signal = AbortSignal.timeout(8000)
  const bin = await resolveOrcaBinary()
  if (!bin) throw new Error('Orca CLI not found.')
  const wt = await resolveOrcaWorktreeSelector(bin, workspaceId, cwd, signal, selectorHint, undefined, envName)
  if (!wt) throw new Error(`No matching Orca workspace in environment "${envName}".`)
  const effectiveAgent = agentId || wt.defaultAgentId
  const env = await runOrcaJson<{ agents?: OrcaShowPlace[] }>(
    bin,
    ['agent', 'list', '--environment', envName, '--worktree', wt.selector, '--state', 'done'],
    signal
  )
  if (!env.ok) throw new Error(env.error?.message || 'Could not list Orca sessions.')
  return (env.result?.agents ?? [])
    .filter((a) => {
      if (a.kind !== 'chat' || !a.orcaSessionId) return false
      if (effectiveAgent && a.agent !== effectiveAgent) return false
      // `--worktree` already scoped the list. Only reject when both ids are known
      // and differ (folder workspaces may not report worktreeId).
      if (a.worktreeId && wt.id && a.worktreeId !== wt.id) return false
      return true
    })
    .map((a) => ({
      id: a.orcaSessionId!,
      title: `${a.title || a.agent || 'Chat'}${a.agent ? ` [${a.agent}]` : ''}`
    }))
}

// Keep this extremely short: it is re-injected on every relayed turn.
const FEISHU_RULES =
  '[FEISHU_BRIDGE] Answer here; ignore Orca botRequest/handoff JSON; no orchestration reply. Quick replies: only when 2–3 topic-specific next steps fit, end with `<followups>a|b|c</followups>` (≤12 chars each); else omit. [/FEISHU_BRIDGE]'

function markFeishuTurn(prompt: string, taskId?: string): string {
  return taskId ? `${feishuRunHeader(taskId)}\n\n${prompt}` : prompt
}

function ownedTurnEntries(read: OrcaReadResult | null, taskId: string): OrcaReadEntry[] | undefined {
  const entries = read?.entries ?? []
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind !== 'message' || entry.role !== 'user') continue
    if (ownsFeishuPrompt(entry.text ?? '', taskId)) return entries.slice(i + 1)
    break
  }
  return undefined
}

export type OrcaResumeOutcome =
  | { kind: 'result'; result: AgentRunResult }
  | { kind: 'lost'; reason: string }

export async function resumeOrcaTurn(params: {
  binding: OrcaSessionBinding
  environment?: string
  /** Journal task id carried in the Feishu run header of the user entry. */
  promptMarker: string
  signal: AbortSignal
  pollMs?: number
  maxMissingPolls?: number
  onChunk?: (text: string, update?: AgentStreamUpdate) => void
}): Promise<OrcaResumeOutcome> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return { kind: 'lost', reason: '本机找不到 Orca CLI。' }
  const envName = params.environment?.trim() || 'local'
  const sessionId = normalizeUuid(params.binding.orcaSessionId)
  if (!sessionId) return { kind: 'lost', reason: '没有记录到对应的 Orca 会话。' }
  const pollMs = params.pollMs ?? 1500
  const maxMissing = params.maxMissingPolls ?? 30
  let missing = 0
  let lastSettledOwned: boolean | undefined
  let lastStreamKey = ''
  let lastText = ''
  let steps: AgentProcessStep[] = []
  let notes: string[] = []

  while (!params.signal.aborted) {
    const { show, read } = await inspectSession(orcaBin, sessionId, params.signal, envName)
    if (params.signal.aborted) break
    const place = show?.places?.find(
      (p) => p.orcaSessionId && normalizeUuid(p.orcaSessionId) === sessionId
    )
    if (!place && !read) {
      lastSettledOwned = undefined
      missing += 1
      if (missing >= maxMissing) return { kind: 'lost', reason: 'Orca 中找不到对应的会话。' }
      await sleep(pollMs, params.signal)
      continue
    }
    missing = 0

    const readState = read?.state
    // show may no longer list a closed tab; the transcript state still settles.
    const placeState = place?.state ?? readState
    const owned = ownedTurnEntries(read, params.promptMarker)
    const turnEntries = owned ?? []

    steps = turnEntries
      .filter((e) => e.kind === 'tool' && typeof e.name === 'string')
      .map((e) => ({ name: e.name!, state: typeof e.state === 'string' ? e.state : 'running' }))
    const assistantTexts = turnEntries
      .filter((e) => e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string')
      .map((e) => e.text!.trim())
      .filter(Boolean)
    lastText = assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1]! : ''
    notes = assistantTexts.slice(0, -1)

    const isWaiting = placeState === 'blocked' || placeState === 'waiting'
    const working = placeState === 'working' || readState === 'working'
    const streamKey =
      lastText + '::' + notes.join('\u001f') + '::' + (isWaiting ? 'wait' : 'run') +
      '::' + steps.map((s) => s.name + ':' + s.state).join(',')
    if (owned && streamKey !== lastStreamKey) {
      lastStreamKey = streamKey
      params.onChunk?.(lastText, { text: lastText, steps, notes, waitingForInput: isWaiting })
    }

    if (working || isWaiting || placeState !== 'done') {
      lastSettledOwned = undefined
      await sleep(pollMs, params.signal)
      continue
    }
    // Require two settled polls so a turn Orca has queued but not yet flipped to
    // working is not read as finished.
    if (lastSettledOwned !== Boolean(owned)) {
      lastSettledOwned = Boolean(owned)
      await sleep(pollMs, params.signal)
      continue
    }

    if (owned) {
      const errEntry = turnEntries.find((e) => e.kind === 'error' && typeof e.text === 'string')
      if (errEntry) {
        return {
          kind: 'result',
          result: { ok: false, text: lastText, steps, processNotes: notes, error: errEntry.text }
        }
      }
      if (lastText) {
        return { kind: 'result', result: { ok: true, text: lastText, steps, processNotes: notes } }
      }
      return { kind: 'lost', reason: 'Orca 会话已结束，但没有读到本轮答复。' }
    }
    return { kind: 'lost', reason: 'Orca 会话中未能确认本轮任务 ID。' }
  }

  return {
    kind: 'result',
    result: {
      ok: false,
      aborted: true,
      text: lastText,
      steps,
      processNotes: notes,
      error: 'Task cancelled.'
    }
  }
}

export async function interruptFeishuTurn(
  bin: string,
  env: string,
  binding: OrcaSessionBinding,
  taskId: string
): Promise<string> {
  if (binding.orcaSurface === 'chat') {
    return '飞书任务已取消。如本轮仍在运行，请在对应的 Orca Chat 中手动停止。'
  }
  if (binding.orcaSessionId && binding.orcaHandle.startsWith('term_')) {
    const signal = AbortSignal.timeout(5_000)
    const { read, show } = await inspectSession(bin, binding.orcaSessionId, signal, env)
    const place = show?.places?.find(
      (p) => p.kind === 'terminal' && p.orcaSessionId &&
        normalizeUuid(p.orcaSessionId) === normalizeUuid(binding.orcaSessionId)
    )
    if (place && ownedTurnEntries(read, taskId)) {
      if (place.state === 'done') return '对应 Orca 轮次已结束。'
      if (place.state === 'working') {
        const result = await runOrcaJson<{ send?: { accepted?: boolean } }>(bin, [
          'terminal', 'send', '--environment', env, '--terminal', binding.orcaHandle, '--text', '\x1b'
        ], signal)
        if (result.ok && result.result?.send?.accepted) return '已向对应 Orca 终端发送停止键，未确认本轮已结束。'
      }
    }
  }
  return '未能确认 Orca 已停止，请检查对应会话。'
}

export async function runViaOrcaWorkspaceSession(params: {
  /** Explicit agentId override, or empty ('') to inherit the workspace's default agent. */
  agentId: string
  fallbackDefaultAgentId: string
  sessionTitle?: string | (() => Promise<string>)
  environment?: string
  workspaceId?: string
  /** `--worktree` selector for the exact workspace (folder workspaces included). */
  workspaceSelector?: string
  workspaceName?: string
  workspacePath?: string
  cwd?: string
  userPrompt: string
  systemPrompt?: string
  /** Inject the role/context block once into an already bound session. */
  injectSystemPrompt?: boolean
  model?: string
  safetyMode: SafetyMode
  existingBinding?: OrcaSessionBinding
  feishuTaskId?: string
  signal: AbortSignal
  onBinding: (binding: OrcaSessionBinding) => Promise<void>
  onChunk?: (text: string, update?: AgentStreamUpdate) => void
}): Promise<{ handledByOrca: boolean; resolvedAgentId?: string; resolvedCwd?: string; result?: AgentRunResult }> {
  const orcaBin = await resolveOrcaBinary()
  if (!orcaBin) return { handledByOrca: false }
  const envName = params.environment?.trim() || 'local'

  const wt = await resolveOrcaWorktreeSelector(
    orcaBin,
    params.workspaceId,
    params.workspacePath || params.cwd,
    params.signal,
    params.workspaceSelector,
    params.workspaceName,
    envName
  )
  if (!wt) {
    return { handledByOrca: false }
  }

  const effectiveAgentId =
    params.agentId.trim() || wt.defaultAgentId || params.fallbackDefaultAgentId
  if (!effectiveAgentId) {
    return {
      handledByOrca: true,
      result: {
        ok: false,
        text: '',
        error: 'No agent harness configured on this workspace or enabled in Orca.'
      }
    }
  }

  const readOnlyPrefix =
    params.safetyMode === 'read-only'
      ? '[STRICT_READ_ONLY_MODE]\nOnly inspect/read files and explain; do NOT edit files or run mutating commands.\n[/STRICT_READ_ONLY_MODE]\n\n'
      : ''

  let dispatched: OrcaSessionBinding | undefined
  let waitCtrl: AbortController | undefined
  let interruption: Promise<void> | undefined
  const interruptStoppedTurn = () => {
    const stop = params.signal.reason
    if (!(stop instanceof FeishuTurnStop) || !dispatched || !params.feishuTaskId || interruption) return
    interruption = interruptFeishuTurn(orcaBin, envName, dispatched, params.feishuTaskId)
      .then((notice) => { stop.outcome = notice })
      .catch(() => { stop.outcome = '未能确认 Orca 已停止，请检查对应会话。' })
  }
  params.signal.addEventListener('abort', interruptStoppedTurn, { once: true })
  try {
  let activeBinding = params.existingBinding
    ? {
        ...params.existingBinding,
        orcaSessionId: normalizeUuid(params.existingBinding.orcaSessionId)
      }
    : undefined
  let resolvedAgentForPoll = effectiveAgentId
  let sendRequestId: string | undefined
  let waitOutcome: OrcaWaitResult | undefined
  let terminalBaseline: OrcaReadEntry[] = []
  let baselineUpdatedAt = 0
  let baselineLastMsg = ''

  const failedTurn = (error: string, text = '') => ({
    handledByOrca: true,
    resolvedAgentId: resolvedAgentForPoll,
    resolvedCwd: wt.resolvedPath,
    result: { ok: false, text, error, ...(params.signal.aborted ? { aborted: true } : {}) }
  })
  const check = activeBinding
    ? await inspectSession(orcaBin, activeBinding.orcaSessionId, params.signal, envName, 'before-send')
    : undefined
  // Only replace a deleted chat before delivery. Keep the stored binding until a
  // replacement launch succeeds and reports a usable session id.
  const replaceChat = activeBinding?.orcaSurface === 'chat' && check?.missing === true
  if (replaceChat) activeBinding = undefined
  if (activeBinding && check) {
    const places = check.show?.places ?? []
    const place =
      places.find(
        (p) => p.orcaSessionId && normalizeUuid(p.orcaSessionId) === activeBinding!.orcaSessionId
      ) ??
      places.find(
        (p) =>
          p.kind === activeBinding!.orcaSurface &&
          (!params.agentId.trim() || p.agent === params.agentId.trim()) &&
          (!p.worktreeId || !wt.id || p.worktreeId === wt.id)
      )
    // Never reopen a tab on a failed lookup, ambiguous binding or busy turn.
    const chatWithoutPlace =
      activeBinding.orcaSurface === 'chat' &&
      check.show?.kind === 'chat' &&
      check.show.places?.length === 0 &&
      check.read?.kind === 'chat' &&
      normalizeUuid(check.show.orcaSessionId ?? '') === activeBinding.orcaSessionId &&
      normalizeUuid(check.read.orcaSessionId ?? '') === activeBinding.orcaSessionId &&
      (!params.agentId || params.agentId === check.read.agent)
    if ((!place && !chatWithoutPlace) || (!check.read && place?.kind !== 'terminal')) {
      return failedTurn('Bound Orca session unavailable in this workspace. Select another session or send /new.')
    }
    if ((place ? place.state : check.read?.state) !== 'done' || check.read?.state === 'working') {
      return failedTurn('Orca session is busy or waiting for input.')
    }
    if (chatWithoutPlace) {
      const ready = wt.id && await reopenMissingChatTab(
        orcaBin, envName, `orca_session_id:${activeBinding.orcaSessionId}`, wt.id, params.signal
      ).catch(() => false)
      if (params.signal.aborted) return failedTurn('Task cancelled.')
      if (!ready) {
        return failedTurn('无法自动重开原 Orca Chat。请在对应的 Orca 中打开原会话，再重新发送消息。')
      }
    }
    resolvedAgentForPoll = place?.agent || check.read?.agent || effectiveAgentId
    terminalBaseline = check.read?.entries ?? []
    baselineUpdatedAt = place?.updatedAt ?? 0
    baselineLastMsg = place?.lastAssistantMessage?.trim() ?? ''
  }
  if (activeBinding) dispatched = activeBinding

  const isNewSession = !activeBinding
  const role =
    isNewSession || params.injectSystemPrompt ? params.systemPrompt?.trim() : undefined
  const innerPrompt = [role, FEISHU_RULES, `${readOnlyPrefix}${params.userPrompt}`]
    .filter(Boolean)
    .join('\n\n')
  const prompt = markFeishuTurn(innerPrompt, params.feishuTaskId)

  if (!activeBinding) {
    const tabTitle =
      typeof params.sessionTitle === 'function'
        ? await params.sessionTitle()
        : (params.sessionTitle ?? '飞书')
    const launchArgs = [
      'agent',
      'launch',
      '--environment',
      envName,
      '--agent',
      effectiveAgentId,
      '--worktree',
      wt.selector,
      '--prompt',
      prompt
    ]
    if (replaceChat) launchArgs.push('--surface', 'chat')
    if (params.model?.trim()) {
      launchArgs.push('--model', params.model.trim())
    }

    const launchEnv = await runOrcaJson<Record<string, unknown>>(
      orcaBin,
      launchArgs,
      params.signal,
      envName === 'local' ? (wt.resolvedPath || params.cwd) : undefined
    )

    if (!launchEnv.ok || !launchEnv.result) {
      return failedTurn(launchEnv.error?.message || 'Failed to launch agent in Orca workspace.')
    }

    const extracted = extractLaunchHandles(launchEnv.result)
    let sessionId = extracted.orcaSessionId
    if (!sessionId && extracted.paneKey) {
      sessionId = await discoverNewSessionId(
        orcaBin,
        wt.selector,
        effectiveAgentId,
        extracted.paneKey,
        params.signal,
        envName
      )
    }

    if (!sessionId) {
      return failedTurn('Agent launched in Orca, but session ID could not be resolved.')
    }

    if (extracted.surface === 'chat') {
      void runOrcaJson(
        orcaBin,
        ['chat', 'rename', '--environment', envName, '--session', sessionId, '--name', tabTitle],
        params.signal
      ).catch(() => undefined)
    } else if (extracted.handle?.startsWith('term_')) {
      void runOrcaJson(
        orcaBin,
        [
          'terminal',
          'rename',
          '--environment',
          envName,
          '--terminal',
          extracted.handle,
          '--title',
          tabTitle
        ],
        params.signal
      ).catch(() => undefined)
    }

    activeBinding = {
      orcaSessionId: sessionId,
      orcaHandle:
        extracted.surface === 'chat'
          ? `orca_session_id:${sessionId}`
          : extracted.handle || `orca_session_id:${sessionId}`,
      orcaSurface: extracted.surface
    }
    await params.onBinding(activeBinding)
    dispatched = activeBinding
  } else {
    const targetAddress =
      activeBinding.orcaSurface === 'terminal' && activeBinding.orcaHandle?.startsWith('term_')
        ? activeBinding.orcaHandle
        : `orca_session_id:${activeBinding.orcaSessionId}`
    try {
      if (activeBinding.orcaSurface === 'chat') {
        const sent = await sendOrcaChatMessage(
          orcaBin,
          activeBinding.orcaSessionId,
          prompt,
          params.signal,
          { environment: envName }
        )
        if (!sent.ok || !sent.requestId) {
          return failedTurn(sent.error || 'Orca did not confirm delivery to the bound chat.')
        }
        sendRequestId = sent.requestId
        waitCtrl = new AbortController()
        const waitSignal = AbortSignal.any([params.signal, waitCtrl.signal])
        void waitOrcaSendRequest(orcaBin, sendRequestId, waitSignal, {
          environment: envName,
          timeoutSec: 600
        })
          .then((res) => { waitOutcome = res })
          .catch((err) => { waitOutcome = { ok: false, error: String(err) } })
      } else {
        const subject = `Feishu ${params.feishuTaskId ?? randomUUID()}`
        await deliverChatMail(
          orcaBin,
          wt.selector,
          targetAddress,
          subject,
          prompt,
          params.signal,
          (args, signal) => runOrcaJson(orcaBin, args, signal),
          envName
        )
      }
    } catch (err) {
      waitCtrl?.abort()
      return failedTurn(String(err))
    }
  }
  // Poll `orca agent show` + `orca agent read` to stream chunks and capture completion
  let lastStreamKey = ''
  let lastStreamed = ''
  let latestSteps: AgentProcessStep[] = []
  let latestNotes: string[] = []
  let sawTurnActivity = false
  const pollStart = Date.now()

  while (!params.signal.aborted) {
    await sleep(650, params.signal)
    if (params.signal.aborted) break

    const waitRes = waitOutcome
    const sendFinished = Boolean(
      sendRequestId &&
        waitRes?.ok &&
        waitRes.status === 'done' &&
        (waitRes.outcome === undefined || waitRes.outcome === 'success') &&
        (waitRes.turn === undefined || waitRes.turn === 'own')
    )
    if (waitRes && !waitRes.ok && waitRes.status !== 'timed_out' && !waitRes.aborted) {
      return failedTurn(waitRes.error || `Orca turn ${waitRes.status || 'failed'}.`, lastStreamed)
    }
    if (waitRes?.turn === 'shared') {
      return failedTurn(
        'Orca combined this message with another turn; see the original chat for the shared reply.',
        lastStreamed
      )
    }
    if (sendRequestId && waitRes?.status === 'done' && !sendFinished) {
      return failedTurn(
        waitRes.error ||
          `Orca could not confirm this turn's reply (${waitRes.outcome || waitRes.status}).`,
        lastStreamed
      )
    }

    const { show, read } = await inspectSession(
      orcaBin,
      activeBinding.orcaSessionId,
      params.signal,
      envName,
      'poll',
      sendRequestId ? 100 : 50
    )
    const places = show?.places ?? []
    const place =
      places.find(
        (p) => p.orcaSessionId && normalizeUuid(p.orcaSessionId) === activeBinding!.orcaSessionId
      ) ??
      places.find(
        (p) =>
          (!resolvedAgentForPoll || p.agent === resolvedAgentForPoll) &&
          (!p.worktreeId || !wt.id || p.worktreeId === wt.id)
      )
    const placeState = place?.state ?? places[0]?.state
    const readState = read?.state
    const entries = read?.entries ?? []

    // `read` returns a rolling window: a full window does not grow on the next turn.
    let start = 0
    if (terminalBaseline.length) {
      let overlap = Math.min(entries.length, terminalBaseline.length)
      while (overlap && !terminalBaseline.slice(-overlap).every((e, i) =>
        e.kind === entries[i]?.kind && e.role === entries[i]?.role && e.text === entries[i]?.text)) overlap--
      start = overlap
    }
    const hasTranscript = read !== null
    const userIdx = entries.findIndex((e, i) =>
      i >= start && e.kind === 'message' && e.role === 'user' &&
      (params.feishuTaskId
        ? ownsFeishuPrompt(e.text ?? '', params.feishuTaskId)
        : true)
    )
    if (sendFinished && userIdx < 0 && hasTranscript) {
      return failedTurn(
        'Orca completed the message, but its reply could not be identified in the chat history.',
        lastStreamed
      )
    }
    if ((hasTranscript || sendRequestId) && userIdx < 0 && !isNewSession) continue
    const later = entries.slice(userIdx >= 0 ? userIdx + 1 : start)
    const nextUser = later.findIndex(e => e.kind === 'message' && e.role === 'user')
    const afterUser = nextUser < 0 ? later : later.slice(0, nextUser)
    if (userIdx >= 0 || placeState === 'working' || readState === 'working' || sendFinished || waitRes?.ok) {
      sawTurnActivity = true
    }

    latestSteps = afterUser
      .filter((e) => e.kind === 'tool' && typeof e.name === 'string')
      .map((e) => ({
        name: e.name!,
        state: typeof e.state === 'string' ? e.state : 'running'
      }))

    // A turn can contain several assistant messages: tool/image progress and the
    // final answer. Only the last one is the user-facing reply; earlier ones are
    // process. This is structural (message order), not text matching/truncation.
    const assistantEntries = afterUser
      .filter((e) => e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string')
      .map((e) => e.text!.trim())
      .filter(Boolean)
    const assistantText = assistantEntries.length > 0
      ? assistantEntries[assistantEntries.length - 1]!
      : ''
    latestNotes = assistantEntries.slice(0, -1)

    const isWaiting = placeState === 'blocked' || placeState === 'waiting'
    const streamKey = `${assistantText}::${isWaiting ? 'wait' : 'run'}::${latestSteps.map((s) => `${s.name}:${s.state}`).join(',')}::${latestNotes.join('\u001f')}`

    if ((assistantText || latestSteps.length > 0 || latestNotes.length > 0 || isWaiting) && streamKey !== lastStreamKey) {
      lastStreamKey = streamKey
      lastStreamed = assistantText
      params.onChunk?.(assistantText, {
        text: assistantText,
        steps: latestSteps,
        notes: latestNotes,
        waitingForInput: isWaiting
      })
    }

    if (isWaiting && !sendFinished) {
      continue
    }

    const errEntry = afterUser.find((e) => e.kind === 'error' && typeof e.text === 'string')
    const isSettled = sendRequestId
      ? sendFinished ||
        (waitRes?.status === 'timed_out' &&
          placeState === 'done' &&
          readState !== 'working' &&
          (sawTurnActivity || Date.now() - pollStart > 5000))
      : placeState === 'done' &&
        readState !== 'working' &&
        (sawTurnActivity || Date.now() - pollStart > 5000)

    if (errEntry && placeState !== 'working' && readState !== 'working') {
      return {
        handledByOrca: true,
        resolvedAgentId: resolvedAgentForPoll,
        resolvedCwd: wt.resolvedPath,
        result: {
          ok: false,
          text: assistantText,
          steps: latestSteps,
          processNotes: latestNotes,
          error: errEntry.text
        }
      }
    }

    const fallbackMsg = place?.lastAssistantMessage?.trim() ?? ''
    const hasNewFallbackMsg =
      !sendRequestId &&
      fallbackMsg.length > 0 &&
      (isNewSession ||
        (place?.updatedAt ?? 0) > baselineUpdatedAt ||
        fallbackMsg !== baselineLastMsg)

    if (isSettled && (assistantText.length > 0 || userIdx >= 0 || (!hasTranscript && hasNewFallbackMsg))) {
      const finalReply = assistantText || (hasNewFallbackMsg ? fallbackMsg : '')
      if (finalReply) {
        return {
          handledByOrca: true,
          resolvedAgentId: resolvedAgentForPoll,
          resolvedCwd: wt.resolvedPath,
          result: {
            ok: true,
            text: finalReply,
            steps: latestSteps,
            processNotes: latestNotes
          }
        }
      }
      if (sendFinished) {
        return failedTurn('The Orca turn ended without a readable text reply.', lastStreamed)
      }
    }
  }

  return {
    handledByOrca: true,
    resolvedAgentId: resolvedAgentForPoll,
    resolvedCwd: wt.resolvedPath,
    result: {
      ok: false,
      aborted: params.signal.aborted,
      text: lastStreamed,
      steps: latestSteps,
      processNotes: latestNotes,
      error: params.signal.aborted ? 'Task stopped or timed out.' : 'Task timed out.'
    }
  }
  } finally {
    waitCtrl?.abort()
    params.signal.removeEventListener('abort', interruptStoppedTurn)
    await interruption
  }
}
