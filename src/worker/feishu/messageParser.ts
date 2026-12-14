import type { FeishuChatType } from '../../shared/types'
import { extractInteractiveCardText, MAX_DIRECT_CARD_TEXT_CHARS } from './cardText'

export interface FeishuMention {
  key: string
  openId?: string
  name?: string
}

export interface FeishuInboundAttachment {
  kind: 'image' | 'audio' | 'file'
  fileKey: string
  fileName?: string
  durationMs?: number
}

export interface ParsedFeishuMessage {
  messageId: string
  chatId: string
  chatType: FeishuChatType
  /** Topic session key. May fall back to a root message ID for topic-group events. */
  threadId?: string
  rootMessageId?: string
  senderOpenId: string
  messageType: string
  /** ID of the message this one quotes/replies to, when present. */
  parentMessageId?: string
  rawText: string
  cleanText: string
  attachments: FeishuInboundAttachment[]
  isMergeForward: boolean
  mentions: FeishuMention[]
  mentionedBot: boolean
  createTime: number
}

interface RawEventMention {
  key?: string
  id?: { open_id?: string; user_id?: string; union_id?: string }
  /** Feishu marks whether the structured mention targets a user or a bot. */
  mentioned_type?: string
  name?: string
}

export interface RawFeishuMessageEvent {
  /** Tenant of the app connection that received this event. */
  tenant_key?: string
  sender?: {
    sender_id?: { open_id?: string; user_id?: string; union_id?: string }
    sender_type?: string
    tenant_key?: string
  }
  message?: {
    message_id?: string
    root_id?: string
    parent_id?: string
    thread_id?: string
    chat_id?: string
    chat_type?: string
    message_type?: string
    content?: string
    create_time?: string
    mentions?: RawEventMention[]
  }
}

interface PostElement {
  tag?: string
  text?: string
  href?: string
  user_id?: string
  user_name?: string
  image_key?: string
  file_key?: string
  file_name?: string
  code?: string
}

function extractPostContent(paragraphs: unknown, mentionNames?: ReadonlyMap<string, string>): {
  text: string
  attachments: FeishuInboundAttachment[]
} {
  if (!Array.isArray(paragraphs)) return { text: '', attachments: [] }
  const lines: string[] = []
  const attachments: FeishuInboundAttachment[] = []

  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue
    const parts: string[] = []
    for (const rawEl of para) {
      if (!rawEl || typeof rawEl !== 'object') continue
      const el = rawEl as PostElement
      if (el.tag === 'text' && typeof el.text === 'string') {
        parts.push(el.text)
      } else if (el.tag === 'a' && typeof el.text === 'string') {
        parts.push(el.href ? `${el.text} (${el.href})` : el.text)
      } else if (el.tag === 'at') {
        const name = mentionNames?.get(el.user_id ?? '') ?? el.user_name
        if (typeof name === 'string' && name) parts.push(`@${name}`)
        else if (typeof el.text === 'string') parts.push(el.text)
      } else if (el.tag === 'code_block' && typeof el.text === 'string') {
        parts.push(`\n\`\`\`\n${el.text}\n\`\`\`\n`)
      } else if (el.tag === 'img') {
        // Keep the position even when Feishu omits the key for an unavailable image.
        attachments.push({ kind: 'image', fileKey: typeof el.image_key === 'string' ? el.image_key.trim() : '' })
      } else if (el.tag === 'media' && typeof el.file_key === 'string' && el.file_key) {
        attachments.push({
          kind: 'file',
          fileKey: el.file_key,
          ...(typeof el.file_name === 'string' ? { fileName: el.file_name } : {})
        })
      } else if (typeof el.text === 'string') {
        parts.push(el.text)
      }
    }
    const line = parts.join('').trim()
    if (line.length > 0) lines.push(line)
  }
  return { text: lines.join('\n'), attachments }
}

export function readTextOrPost(
  messageType: 'text' | 'post',
  parsed: Record<string, unknown>,
  mentions?: ReadonlyArray<{ key: string; name?: string; id?: string }>
): {
  text: string
  attachments: FeishuInboundAttachment[]
} {
  const mentionNames = new Map<string, string>()
  for (const mention of mentions ?? []) {
    if (!mention.name?.trim()) continue
    if (mention.key) mentionNames.set(mention.key, mention.name)
    if (mention.id) mentionNames.set(mention.id, mention.name)
  }

  if (messageType === 'text') {
    const text = typeof parsed.text === 'string' ? parsed.text : ''
    return {
      text: mentionNames.size ? text.replace(/@_user_\d+/g, key => {
        const name = mentionNames.get(key)
        return name ? `@${name}` : key
      }) : text,
      attachments: []
    }
  }

  const candidate = Array.isArray(parsed.content)
    ? parsed
    : ((parsed.zh_cn as Record<string, unknown> | undefined) ??
      (parsed.en_us as Record<string, unknown> | undefined) ??
      (Object.values(parsed).find(
        (v) =>
          v && typeof v === 'object' && Array.isArray((v as Record<string, unknown>).content)
      ) as Record<string, unknown> | undefined))

  if (!candidate) return { text: '', attachments: [] }
  const title = typeof candidate.title === 'string' ? candidate.title.trim() : ''
  const { text: body, attachments } = extractPostContent(candidate.content, mentionNames)
  return {
    text: title ? `${title}\n${body}`.trim() : body,
    attachments
  }
}

export function parseContentPayload(
  messageType: string,
  contentJson: string
): {
  text: string
  attachments: FeishuInboundAttachment[]
  isMergeForward: boolean
} {
  if (messageType === 'merge_forward') {
    return { text: '', attachments: [], isMergeForward: true }
  }
  if (!contentJson) {
    return { text: '', attachments: [], isMergeForward: false }
  }

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(contentJson) as Record<string, unknown>
  } catch {
    return { text: contentJson.trim(), attachments: [], isMergeForward: false }
  }

  if (messageType === 'text' || messageType === 'post') {
    return { ...readTextOrPost(messageType, parsed), isMergeForward: false }
  }

  if (messageType === 'image') {
    const imageKey = typeof parsed.image_key === 'string' ? parsed.image_key.trim() : ''
    return {
      text: '',
      attachments: imageKey ? [{ kind: 'image', fileKey: imageKey }] : [],
      isMergeForward: false
    }
  }

  if (messageType === 'audio') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : ''
    const durationMs =
      typeof parsed.duration === 'number'
        ? parsed.duration
        : typeof parsed.duration === 'string'
          ? Number(parsed.duration) || undefined
          : undefined
    return {
      text: '',
      attachments: fileKey
        ? [{ kind: 'audio', fileKey, ...(durationMs ? { durationMs } : {}) }]
        : [],
      isMergeForward: false
    }
  }

  if (messageType === 'file' || messageType === 'media') {
    const fileKey = typeof parsed.file_key === 'string' ? parsed.file_key.trim() : ''
    const fileName = typeof parsed.file_name === 'string' ? parsed.file_name.trim() : undefined
    return {
      text: '',
      attachments: fileKey
        ? [{ kind: 'file', fileKey, ...(fileName ? { fileName } : {}) }]
        : [],
      isMergeForward: false
    }
  }

  if (messageType === 'interactive') {
    const card = extractInteractiveCardText(parsed, { maxChars: MAX_DIRECT_CARD_TEXT_CHARS })
    if (!card.text) {
      return { text: '[交互卡片]', attachments: [], isMergeForward: false }
    }
    const prefix = card.title ? `[卡片: ${card.title}]` : '[交互卡片]'
    return {
      text: card.body ? `${prefix}\n${card.body}` : prefix,
      attachments: [],
      isMergeForward: false
    }
  }

  return { text: '', attachments: [], isMergeForward: false }
}

export function extractTextFromContent(messageType: string, contentJson: string): string {
  return parseContentPayload(messageType, contentJson).text
}

export function stripMentionPlaceholders(text: string, mentions: FeishuMention[]): string {
  let out = text
  for (const m of mentions) {
    if (m.key) {
      out = out.split(m.key).join('')
    }
  }
  // Remove leftover @_user_N tokens if any
  out = out.replace(/@_user_\d+/g, '')
  return out.replace(/[ \t]+/g, ' ').trim()
}

export function parseFeishuMessageEvent(
  event: RawFeishuMessageEvent,
  botOpenId?: string,
  _botName?: string
): ParsedFeishuMessage | null {
  const msg = event?.message
  if (!msg?.message_id || !msg.chat_id) return null

  // Ignore messages sent by bots/apps to prevent loops
  const allowedChatTypes = new Set(['p2p', 'group', 'topic', 'topic_group'])
  if (
    event.sender?.sender_type !== 'user' ||
    !event.sender.sender_id?.open_id ||
    !msg.chat_type ||
    !allowedChatTypes.has(msg.chat_type)
  ) {
    return null
  }

  const messageType = msg.message_type || 'text'
  const { text: rawText, attachments, isMergeForward } = parseContentPayload(
    messageType,
    msg.content || ''
  )
  const mentions: FeishuMention[] = (msg.mentions ?? [])
    .filter((m) => Boolean(m))
    .map((m) => ({
      key: m.key ?? '',
      openId: m.id?.open_id,
      name: m.name
    }))

  // Display names and mention placeholder positions are not stable identities.
  const mentionedBot = Boolean(botOpenId) && mentions.some((m) => m.openId === botOpenId)

  const cleanText = stripMentionPlaceholders(rawText, mentions)
  const rootMessageId = msg.root_id?.trim()
  const rawThreadId =
    msg.thread_id?.trim() ||
    (msg.chat_type === 'topic' || msg.chat_type === 'topic_group'
      ? rootMessageId || msg.message_id
      : '')
  const threadId = msg.chat_type === 'p2p' || !rawThreadId ? undefined : rawThreadId
  const chatType: FeishuChatType =
    msg.chat_type === 'p2p' ? 'p2p' : threadId ? 'topic' : 'group'
  const senderOpenId = event.sender?.sender_id?.open_id ?? ''
  const createTime = msg.create_time ? Number(msg.create_time) || Date.now() : Date.now()

  return {
    messageId: msg.message_id,
    chatId: msg.chat_id,
    chatType,
    ...(threadId ? { threadId } : {}),
    ...(threadId && rootMessageId ? { rootMessageId } : {}),
    ...(msg.parent_id?.trim() ? { parentMessageId: msg.parent_id.trim() } : {}),
    senderOpenId,
    messageType,
    rawText,
    cleanText,
    attachments,
    isMergeForward,
    mentions,
    mentionedBot,
    createTime
  }
}
