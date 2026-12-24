/** Normalizes Slack messages, live or from history, into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import type { SlackBot } from '../deployment.ts'
import type { SlackRef } from './slack-read.ts'
import type { SlackConfig } from './slack.ts'

export const SOURCE = 'slack'
const TS = /^\d+\.\d+$/
/** A file as a message lists it; Slack Connect files may arrive without details (`file_access: check_file_info`). */
export const SlackFileSchema = z.looseObject({ id: z.string().regex(/^F[A-Z0-9]+$/), name: z.string().nullish(), mimetype: z.string().nullish(),
  size: z.number().nullish(), url_private: z.string().nullish(), is_external: z.boolean().nullish(), file_access: z.string().nullish() })
export type SlackFile = z.infer<typeof SlackFileSchema>
const files = z.array(SlackFileSchema).catch([]).default([])
const AttachmentSchema = z.looseObject({ pretext: z.string().nullish(), title: z.string().nullish(), text: z.string().nullish(), fallback: z.string().nullish(),
  author_name: z.string().nullish(), from_url: z.string().nullish(), is_msg_unfurl: z.boolean().nullish(), is_share: z.boolean().nullish(), blocks: z.unknown().optional(), files })
/** A message as events, `conversations.history` and `conversations.replies` all give it. */
export const SlackMessageSchema = z.looseObject({
  ts: z.string().regex(TS), thread_ts: z.string().regex(TS).optional(), subtype: z.string().optional(), user: z.string().optional(),
  bot_id: z.string().optional(), text: z.string().nullish(), blocks: z.unknown().optional(), files, attachments: z.array(AttachmentSchema).catch([]).default([]),
  latest_reply: z.string().optional(), metadata: z.unknown().optional(),
})
export type SlackMessage = z.infer<typeof SlackMessageSchema>
/** Subtypes that are someone's message; the others tell of edits, deletions, joins and channel changes. */
const MESSAGE_SUBTYPES: ReadonlySet<string> = new Set(['bot_message', 'file_share', 'me_message', 'thread_broadcast'])

export const slackThreadId = (channelId: string, root: string): string => `${channelId}:${root}`
/** Deterministic Trigger ID; a message's `ts` is unique only within its channel. */
export const slackTriggerId = (channelId: string, ts: string): string => key(SOURCE, channelId, ts)
export const slackTime = (ts: string): string => new Date(Math.floor(Number(ts) * 1000)).toISOString()
/** The Slack timestamp of an ISO time, for `oldest` and `latest`. */
export const slackTs = (iso: string): string => (Date.parse(iso) / 1000).toFixed(6)
/** Direct message IDs start with `D`; group direct messages are channels like others. */
export const isDirect = (channelId: string): boolean => channelId.startsWith('D')
/** A message's own link, built as Slack's `chat.getPermalink` answers it. */
export function slackPermalink(url: string, channelId: string, ts: string, threadTs?: string): string {
  const link = new URL(`archives/${channelId}/p${ts.replace('.', '')}`, url)
  if (threadTs && threadTs !== ts) { link.searchParams.set('thread_ts', threadTs); link.searchParams.set('cid', channelId) }
  return link.href
}
export const slackChannel = (channelId: string, ts: string, threadTs?: string): ChannelRef => ({ source: SOURCE,
  thread: `${SOURCE}:${slackThreadId(channelId, threadTs ?? ts)}`, address: { channelId, ts, ...threadTs ? { threadTs } : {} } })

/** What the Source receives, by where a message was sent. */
export function slackScope({ channelId, direct }: Record<string, unknown>, config: SlackConfig) {
  if (direct === true) return config.directMessages ? { listened: true as const, observed: false, row: 'direct' } : { listened: false as const, reason: 'direct_messages_not_allowed' }
  const channel = config.channels.find(item => item.channelId === channelId)
  if (channel) return { listened: true as const, observed: channel.listen === 'all', row: channel.channelId }
  return config.otherChannels === 'mentions' ? { listened: true as const, observed: false, row: 'other' } : { listened: false as const, reason: 'chat_not_allowed' }
}

/** Keys of Block Kit objects that hold what a reader sees, in reading order. */
const BLOCK_KEYS = ['title', 'text', 'fields', 'elements', 'rows', 'accessory', 'blocks', 'alt_text'] as const
const RICH_LINES: ReadonlySet<string> = new Set(['rich_text_section', 'rich_text_quote', 'rich_text_preformatted'])
/** The text of Block Kit blocks, in Slack's own markup, a line per block. */
function blocksText(value: unknown, depth = 0): string {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || depth > 12) return ''
  if (Array.isArray(value)) return value.map(item => blocksText(item, depth + 1)).filter(Boolean).join('\n')
  const block = value as Record<string, unknown>
  if (block.type === 'user' && typeof block.user_id === 'string') return `<@${block.user_id}>`
  if (block.type === 'usergroup' && typeof block.usergroup_id === 'string') return `<!subteam^${block.usergroup_id}>`
  if (block.type === 'broadcast' && typeof block.range === 'string') return `<!${block.range}>`
  if (block.type === 'channel' && typeof block.channel_id === 'string') return `<#${block.channel_id}>`
  if (block.type === 'link' && typeof block.url === 'string') return typeof block.text === 'string' ? `<${block.url}|${block.text}>` : `<${block.url}>`
  if (block.type === 'emoji' && typeof block.name === 'string') return `:${block.name}:`
  const list = (items: unknown, between: string): string => (Array.isArray(items) ? items as unknown[] : []).map(item => blocksText(item, depth + 1)).filter(Boolean).join(between)
  return BLOCK_KEYS.map(name => {
    if (name === 'rows') return (Array.isArray(block.rows) ? block.rows as unknown[] : []).map(row => list(row, ' | ')).filter(Boolean).join('\n')
    // The pieces of a rich text line are joined as they are; other parts of a block stand apart.
    if (name === 'elements') return list(block.elements, RICH_LINES.has(String(block.type)) ? '' : '\n')
    return Array.isArray(block[name]) ? list(block[name], '\n') : blocksText(block[name], depth + 1)
  }).filter(Boolean).join('\n')
}
const letters = (text: string): string => text.replace(/<[^<>|]*\|([^<>]*)>|<([^<>]*)>|&(?:lt|gt|amp);/g, '$1$2').replace(/[^\p{L}\p{N}]+/gu, '')
/**
 * What a message says in Slack's markup. A person's text and blocks say the same; a bot may write a short notice as text and
 * the rest as blocks, so what only one of them says is kept from both.
 */
function said(message: SlackMessage): string {
  const text = message.text ?? ''
  if (text && !message.bot_id && message.subtype !== 'bot_message') return text
  const blocks = blocksText(message.blocks)
  if (letters(text).includes(letters(blocks))) return text || blocks
  return letters(blocks).includes(letters(text)) ? blocks : `${text}\n${blocks}`
}
/** What Slack puts in an attachment's fallback when it holds only blocks. */
const NO_PREVIEW = '[no preview available]'

const USER = /<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g
/** The people a message mentions, and its sender, whose names its text and view show. */
export const slackPeople = (message: SlackMessage): string[] =>
  [...new Set([...message.user ? [message.user] : [], ...[...said(message).matchAll(USER)].map(match => match[1]!)])]
/** Replaces Slack's `<…>` markup by what a reader sees, and its three escaped characters. */
function readable(text: string, names: ReadonlyMap<string, string>): string {
  return text.replace(/<([^<>]+)>/g, (_whole, inner: string) => {
    const at = inner.indexOf('|')
    const target = at < 0 ? inner : inner.slice(0, at), label = at < 0 ? undefined : inner.slice(at + 1)
    if (/^@[UW]/.test(target)) return `@${names.get(target.slice(1)) ?? (label || target.slice(1))}`
    if (target.startsWith('#')) return `#${label || target.slice(1)}`
    if (target.startsWith('!')) return label ?? `@${target.slice(1)}`
    return !label || label === target ? target : `${label} (${target})`
  }).replace(/&(lt|gt|amp);/g, (_whole, name: 'lt' | 'gt' | 'amp') => ({ lt: '<', gt: '>', amp: '&' })[name])
}
const fileLine = ({ id, name, mimetype }: SlackFile): string => {
  // A file shared from another organization comes without its type; reading it as an image finds out.
  if (!mimetype) return `![Shared file of unknown type](${id})`
  const title = (name ?? '').replace(/[[\]\r\n]/g, ' ').trim()
  return mimetype.startsWith('image/') ? `![${title || 'Image'}](${id})` : `[Media: ${title ? `${title} ` : ''}${id}]`
}
/** The files a message carries, those of a message it forwards too. */
export const slackFiles = (message: SlackMessage): SlackFile[] => [...message.files, ...message.attachments.flatMap(attachment => attachment.files)]
/**
 * A message as text: what it says, then the attachments a bot or a forwarded message holds, then its files by ID. Previews
 * Slack adds to links are left out.
 */
export function slackText(message: SlackMessage, names: ReadonlyMap<string, string> = new Map()): string {
  const attachments = message.attachments.filter(item => !item.from_url || item.is_msg_unfurl || item.is_share).map(item => {
    const text = item.text || blocksText(item.blocks) || (item.fallback === NO_PREVIEW ? '' : item.fallback)
    const content = [item.pretext, item.title, text].filter(Boolean).join('\n')
    return item.is_msg_unfurl || item.is_share ? `[Forwarded message${item.author_name ? ` from ${item.author_name}` : ''}] ${content}` : content
  })
  return [...[said(message), ...attachments].map(text => readable(text, names)), ...slackFiles(message).map(fileLine)].filter(Boolean).join('\n')
}

/** Who posted a message: the bot's user where it has one, else the integration (`B…`), as for incoming webhooks. */
export const slackSender = (message: SlackMessage): { id: string; human: boolean } =>
  ({ id: message.user ?? message.bot_id ?? '', human: !!message.user && !message.bot_id && message.subtype !== 'bot_message' && message.user !== 'USLACKBOT' })
export const ownMessage = (message: SlackMessage, bot: Pick<SlackBot, 'userId' | 'botId'>): boolean =>
  message.user === bot.userId || message.bot_id === bot.botId
/** Converts a message into a Trigger; the bot's own messages and system messages give none. */
export function slackTrigger(channelId: string, input: unknown, bot: Pick<SlackBot, 'userId' | 'botId' | 'url'>,
  names?: ReadonlyMap<string, string>): Trigger | undefined {
  const message = SlackMessageSchema.parse(input)
  const sender = slackSender(message)
  if (!sender.id || ownMessage(message, bot) || (message.subtype && !MESSAGE_SUBTYPES.has(message.subtype))) return undefined
  const { ts } = message
  // A thread's first message names itself as its thread once it has replies.
  const root = message.thread_ts === ts ? undefined : message.thread_ts
  const direct = isDirect(channelId)
  const mentioned = [...said(message).matchAll(USER)].some(match => match[1] === bot.userId)
  return { id: slackTriggerId(channelId, ts), source: SOURCE, threads: [{ source: SOURCE, id: slackThreadId(channelId, root ?? ts) }],
    actor: { source: SOURCE, id: sender.id }, human: sender.human,
    ...direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {},
    at: slackTime(ts), text: slackText(message, names), channel: slackChannel(channelId, ts, root), url: slackPermalink(bot.url, channelId, ts, root),
    meta: { channelId, messageId: ts, direct, mentioned, ...root ? { threadTs: root } : {} } }
}
/** The Trigger of the message that started the thread a reply is in; Slack does not record which message a reply answers. */
export const slackParent = (trigger: Trigger): string | undefined =>
  trigger.source === SOURCE && typeof trigger.meta.threadTs === 'string' ? slackTriggerId(String(trigger.meta.channelId), trigger.meta.threadTs) : undefined
export function slackRef(trigger: Trigger): SlackRef | undefined {
  const { channelId, messageId, threadTs } = trigger.meta as { channelId?: string; messageId?: string; threadTs?: string }
  if (trigger.source !== SOURCE || !channelId || !messageId) return undefined
  return { triggerId: trigger.id, channelId, ts: messageId, ...threadTs ? { threadTs } : {} }
}
