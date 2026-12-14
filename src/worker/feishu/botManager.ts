import * as Lark from '@larksuiteoapi/node-sdk'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BotConfig, BotRuntimeStatus, FeishuChatType } from '../../shared/types'
import type { BotSecrets, BotStore } from '../store/botStore'
import { notifyUser } from '../store/hostCall'
import type { LogStore } from '../store/logStore'
import type { PluginManager } from '../plugins'
import { MessageDeduper } from './dedupe'
import {
  parseFeishuMessageEvent,
  type ParsedFeishuMessage,
  type RawFeishuMessageEvent
} from './messageParser'
import { resolveLarkDomain } from './testConnection'
import { fetchVerifiedCardContent } from './contextFetcher'

export type CardActionPayload =
  | {
      botId: string
      action: 'approve' | 'reject'
      token: string
      operatorOpenId: string
      openMessageId?: string
    }
  | {
      botId: string
      action: 'followup'
      prompt: string
      chatId: string
      chatType: FeishuChatType
      threadId?: string
      operatorOpenId: string
      openMessageId?: string
    }
  | {
      botId: string
      action: 'fab_stop_task'
      sessionKey: string
      operatorOpenId: string
      openMessageId?: string
    }
  | {
      botId: string
      action: 'fab_switch_workspace'
      workspaceId: string
      operatorOpenId: string
      openMessageId?: string
    }

export interface CardActionResponse {
  toast?: { type: 'info' | 'success' | 'warning' | 'error'; content: string }
  card?: { type: 'raw'; data: Record<string, unknown> }
}

interface ManagedConnection {
  client?: Lark.Client
  wsClient?: Lark.WSClient
  stopped: boolean
}

export interface BotManagerHandlers {
  onMessage: (bot: BotConfig, client: Lark.Client, msg: ParsedFeishuMessage) => Promise<void>
  onCardAction: (
    bot: BotConfig,
    client: Lark.Client,
    payload: CardActionPayload
  ) => Promise<CardActionResponse>
  onRuntimeChange: (botId: string, runtime: BotRuntimeStatus) => void
}

// SDK 1.77 reads data.URL before checking the endpoint's error code. Some
// rejected credentials come back without data at all. Keep the code visible
// to the SDK so its terminal-error callback can report the rejected connection.
function normalizeEndpointReply<T>(reply: T): T {
  if (reply && typeof reply === 'object' && 'code' in reply &&
      typeof reply.code === 'number' && reply.code !== 0 &&
      (!('data' in reply) || reply.data == null)) {
    return { ...reply, data: {} }
  }
  return reply
}

const wsHttpInstance: Lark.HttpInstance = Object.create(Lark.defaultHttpInstance)
wsHttpInstance.request = async <T = unknown, R = T, D = unknown>(opts: Lark.HttpRequestOptions<D>): Promise<R> => {
  try {
    // The SDK's response interceptor returns the response body, not the Axios envelope.
    const reply = await Lark.defaultHttpInstance.request<T, R, D>(opts)
    return normalizeEndpointReply(reply as R)
  } catch (err) {
    const response = (err as { response?: { status?: number } } | null)?.response
    if (response?.status === 401 || response?.status === 403) {
      return { code: 514, msg: 'App ID or App Secret was rejected by Feishu / Lark.', data: {} } as R
    }
    throw err
  }
}

export class FeishuBotManager {
  private readonly connections = new Map<string, ManagedConnection>()
  private readonly runtimes = new Map<string, BotRuntimeStatus>()
  private readonly deduper = new MessageDeduper()
  private readonly orca: OrcaWorkerApi
  private readonly botStore: BotStore
  private readonly logs: LogStore
  private readonly plugins: PluginManager
  private readonly handlers: BotManagerHandlers

  constructor(
    orca: OrcaWorkerApi,
    botStore: BotStore,
    logs: LogStore,
    plugins: PluginManager,
    handlers: BotManagerHandlers
  ) {
    this.orca = orca
    this.botStore = botStore
    this.logs = logs
    this.plugins = plugins
    this.handlers = handlers
  }

  getRuntime(botId: string): BotRuntimeStatus {
    let rt = this.runtimes.get(botId)
    if (!rt) {
      rt = { state: 'stopped', reconnectAttempt: 0, activeTasks: 0 }
      this.runtimes.set(botId, rt)
    }
    return rt
  }

  getClient(botId: string): Lark.Client | undefined {
    return this.connections.get(botId)?.client
  }

  adjustActiveTasks(botId: string, delta: number): void {
    const rt = this.getRuntime(botId)
    rt.activeTasks = Math.max(0, rt.activeTasks + delta)
    this.emitRuntime(botId, rt)
  }

  private emitRuntime(botId: string, rt: BotRuntimeStatus): void {
    this.runtimes.set(botId, { ...rt })
    this.handlers.onRuntimeChange(botId, { ...rt })
  }

  async startBot(botId: string): Promise<void> {
    this.closeConnection(botId)
    const config = this.botStore.getConfig(botId)
    if (!config?.enabled) {
      this.stopBot(botId)
      return
    }

    const managed: ManagedConnection = { stopped: false }
    this.connections.set(botId, managed)
    this.emitRuntime(botId, {
      state: 'connecting',
      reconnectAttempt: 0,
      activeTasks: this.getRuntime(botId).activeTasks
    })
    try {
      // WSClient.start silently returns for malformed IDs instead of firing onError.
      if (!/^cli_[0-9a-fA-F]{16}$/.test(config.appId)) {
        throw new Error('Invalid App ID format: expected cli_ followed by 16 hexadecimal characters.')
      }
      const secrets = await this.botStore.getSecrets(botId)
      if (managed.stopped) return
      if (!secrets?.appSecret) throw new Error('Missing App Secret in encrypted store')

      await this.connect(botId, config, managed, secrets)
    } catch (err) {
      this.connectionFailed(botId, config.name, managed, err)
    }
  }

  private async connect(
    botId: string,
    config: BotConfig,
    managed: ManagedConnection,
    secrets: BotSecrets
  ): Promise<void> {
    const domain = resolveLarkDomain(config.domain)
    const client = new Lark.Client({
      appId: config.appId,
      appSecret: secrets.appSecret,
      domain,
      loggerLevel: Lark.LoggerLevel.error
    })

    const markConnected = () => {
      if (managed.stopped) return
      this.logs.info('feishu', `WebSocket connected for "${config.name}" (${config.domain})`, botId)
      this.emitRuntime(botId, {
        state: 'connected',
        connectedAt: Date.now(),
        reconnectAttempt: 0,
        activeTasks: this.getRuntime(botId).activeTasks
      })
    }
    const wsClient = new Lark.WSClient({
      appId: config.appId,
      appSecret: secrets.appSecret,
      domain,
      loggerLevel: Lark.LoggerLevel.warn,
      httpInstance: wsHttpInstance,
      autoReconnect: true,
      onReady: markConnected,
      onReconnected: markConnected,
      onReconnecting: () => {
        if (managed.stopped) return
        this.emitRuntime(botId, {
          state: 'reconnecting',
          reconnectAttempt: 1,
          activeTasks: this.getRuntime(botId).activeTasks
        })
      },
      onError: (err) => this.connectionFailed(botId, config.name, managed, err)
    })
    managed.client = client
    managed.wsClient = wsClient

    const eventDispatcher = new Lark.EventDispatcher({
      verificationToken: secrets.verificationToken || '',
      encryptKey: secrets.encryptKey || ''
    }).register({
      'im.message.receive_v1': async (rawData: unknown) => {
        if (managed.stopped) return
        const latestCfg = this.botStore.getConfig(botId)
        if (!latestCfg || !latestCfg.enabled) return

        const raw = rawData as RawFeishuMessageEvent
        const early = await this.plugins.runBeforeMessageParseHooks({
          bot: latestCfg,
          rawEvent: raw,
          fetchCardContent: (chatId, messageId) =>
            fetchVerifiedCardContent({ client, chatId, messageId })
        })
        if (early.handled) return

        const parsed = parseFeishuMessageEvent(raw, latestCfg.botOpenId, latestCfg.name)
        if (!parsed) return
        if (!this.deduper.markIfNew(parsed.messageId)) {
          this.logs.info('feishu', `Duplicate message ignored (${parsed.messageId})`, botId)
          return
        }

        // Immediately ACK within 3s by dispatching business logic asynchronously
        void this.handlers.onMessage(latestCfg, client, parsed).catch((err) => {
          this.logs.error(
            'feishu',
            `Unhandled error processing message ${parsed.messageId}: ${String(err)}`,
            botId
          )
        })
      },
      // The bridge adds/removes a working reaction itself. Register no-op
      // handlers so the SDK does not warn about these events on every task.
      'im.message.reaction.created_v1': async () => {},
      'im.message.reaction.deleted_v1': async () => {},
      'card.action.trigger': async (rawData: unknown) => {
        if (managed.stopped) return {}
        const latestCfg = this.botStore.getConfig(botId)
        if (!latestCfg?.enabled) return {}

        const evt = rawData as {
          operator?: { open_id?: string }
          context?: { open_message_id?: string; open_chat_id?: string }
          action?: { value?: Record<string, unknown>; option?: string }
        }
        const val = evt?.action?.value
        if (!val || typeof val.action !== 'string') {
          return { toast: { type: 'warning', content: 'Invalid action payload' } }
        }

        try {
          if (val.action === 'fab_stop_task' && typeof val.sessionKey === 'string') {
            return await this.handlers.onCardAction(latestCfg, client, {
              botId,
              action: 'fab_stop_task',
              sessionKey: val.sessionKey,
              operatorOpenId: evt.operator?.open_id ?? '',
              openMessageId: evt.context?.open_message_id
            })
          }

          if (val.action === 'fab_switch_workspace') {
            const workspaceId =
              typeof evt.action?.option === 'string' && evt.action.option.trim()
                ? evt.action.option.trim()
                : typeof val.workspaceId === 'string'
                  ? val.workspaceId.trim()
                  : ''
            if (!workspaceId) {
              return { toast: { type: 'warning', content: '未选择有效工作区' } }
            }
            return await this.handlers.onCardAction(latestCfg, client, {
              botId,
              action: 'fab_switch_workspace',
              workspaceId,
              operatorOpenId: evt.operator?.open_id ?? '',
              openMessageId: evt.context?.open_message_id
            })
          }

          if (val.action === 'followup' && typeof val.prompt === 'string') {
            if (evt.context?.open_chat_id && val.chatId && evt.context.open_chat_id !== val.chatId) {
              return { toast: { type: 'warning', content: '请在原会话中使用快捷追问。' } }
            }
            const chatId =
              typeof val.chatId === 'string' && val.chatId
                ? val.chatId
                : (evt.context?.open_chat_id ?? '')
            const chatType: FeishuChatType =
              val.chatType === 'topic' ? 'topic' : val.chatType === 'group' ? 'group' : 'p2p'
            return await this.handlers.onCardAction(latestCfg, client, {
              botId,
              action: 'followup',
              prompt: val.prompt,
              chatId,
              chatType,
              ...(typeof val.threadId === 'string' && val.threadId ? { threadId: val.threadId } : {}),
              operatorOpenId: evt.operator?.open_id ?? '',
              openMessageId: evt.context?.open_message_id
            })
          }

          if ((val.action !== 'approve' && val.action !== 'reject') || typeof val.token !== 'string') {
            return { toast: { type: 'warning', content: 'Invalid action payload' } }
          }

          return await this.handlers.onCardAction(latestCfg, client, {
            botId,
            action: val.action,
            token: val.token,
            operatorOpenId: evt.operator?.open_id ?? '',
            openMessageId: evt.context?.open_message_id
          })
        } catch (err) {
          this.logs.error('feishu', `Card action error: ${String(err)}`, botId)
          return { toast: { type: 'error', content: 'Action failed' } }
        }
      }
    })

    if (managed.stopped) {
      wsClient.close({ force: true })
      return
    }
    // start() schedules the SDK handshake. Only onReady / onReconnected
    // prove that the socket is actually open.
    await wsClient.start({ eventDispatcher })
    if (managed.stopped) {
      wsClient.close({ force: true })
    }
  }

  private connectionFailed(botId: string, botName: string, managed: ManagedConnection, err: unknown): void {
    if (managed.stopped) return
    const errMsg = this.logs.sanitize(err instanceof Error ? err.message : String(err))
    this.closeConnection(botId)
    this.logs.error('feishu', `WebSocket connection failed: ${errMsg}`, botId)
    this.emitRuntime(botId, {
      state: 'error',
      lastError: errMsg,
      reconnectAttempt: this.getRuntime(botId).reconnectAttempt,
      activeTasks: this.getRuntime(botId).activeTasks
    })
    void notifyUser(this.orca, `Feishu Bot "${botName}"`, errMsg)
  }

  private closeConnection(botId: string): void {
    const existing = this.connections.get(botId)
    if (!existing) return
    existing.stopped = true
    this.connections.delete(botId)
    try {
      existing.wsClient?.close({ force: true })
      this.logs.info('feishu', 'WebSocket connection closed', botId)
    } catch {
      // Ignore close errors; callbacks on this connection are now stale.
    }
  }

  stopBot(botId: string): void {
    this.closeConnection(botId)
    this.emitRuntime(botId, {
      state: 'stopped',
      reconnectAttempt: 0,
      activeTasks: 0
    })
  }

  async syncAllEnabled(): Promise<void> {
    for (const cfg of this.botStore.listConfigs()) {
      if (cfg.enabled) {
        // Isolate each bot startup so one failure does not block others
        void this.startBot(cfg.id).catch((err) => {
          this.logs.error('feishu', `Auto-start failed: ${String(err)}`, cfg.id)
        })
      }
    }
  }

  stopAll(): void {
    for (const id of this.connections.keys()) this.stopBot(id)
  }
}
