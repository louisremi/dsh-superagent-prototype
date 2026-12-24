/** Normalizes Slack messages, live or from history, into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import type { SlackBot } from '../deployment.ts'
import type { SlackRef } from './slack-read.ts'

export const SOURCE = 'slack'
const TS = /^\d+\.\d+$/
/** A file as a message lists it; Slack Connect files may arrive without details (`file_access: check_file_info`). */
export const SlackFileSchema = z.looseObject({ id: z.string().regex(/^F[A-Z0-9]+$/), name: z.string().nullish(), mimetype: z.string().nullish(),
  size: z.number().nullish(), url_private: z.string().nullish(), is_external: z.boolean().nullish(), file_access: z.string().nullish() })
export type SlackFile = z.infer<typeof SlackFileSchema>
const files = z.array(SlackFileSchema).catch([]).default([])
const AttachmentSchema = z.looseObject({ pretext: z.string().nullish(), title: z.string().nullish(), text: z.string().nullish(), fallback: z.string().nullish(),
  author_name: z.string().nullish(), from_url: z.string().nullish(), is_msg_unfurl: z.boolean().nullish(), is_share: z.boolean().nullish(), files })
/** A message as events, `conversations.history` and `conversations.replies` all give it. */
export const SlackMessageSchema = z.looseObject({
  ts: z.string().regex(TS), thread_ts: z.string().regex(TS).optional(), subtype: z.string().optional(), user: z.string().optional(),
  bot_id: z.string().optional(), text: z.string().nullish(), files, attachments: z.array(AttachmentSchema).catch([]).default([]),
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

const USER = /<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g
/** The people a message mentions, and its sender, whose names its text and view show. */
export const slackPeople = (message: SlackMessage): string[] =>
  [...new Set([...message.user ? [message.user] : [], ...[...(message.text ?? '').matchAll(USER)].map(match => match[1]!)])]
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
  const title = (name ?? '').replace(/[[\]\r\n]/g, ' ').trim()
  return mimetype?.startsWith('image/') ? `![${title || 'Image'}](${id})` : `[Media: ${title ? `${title} ` : ''}${id}]`
}
/** The files a message carries, those of a message it forwards too. */
export const slackFiles = (message: SlackMessage): SlackFile[] => [...message.files, ...message.attachments.flatMap(attachment => attachment.files)]
/**
 * A message as text: what it says, then the attachments a bot or a forwarded message holds, then its files by ID. Previews
 * Slack adds to links are left out.
 */
export function slackText(message: SlackMessage, names: ReadonlyMap<string, string> = new Map()): string {
  const attachments = message.attachments.filter(item => !item.from_url || item.is_msg_unfurl || item.is_share).map(item => {
    const said = [item.pretext, item.title, item.text || item.fallback].filter(Boolean).join('\n')
    return item.is_msg_unfurl || item.is_share ? `[Forwarded message${item.author_name ? ` from ${item.author_name}` : ''}] ${said}` : said
  })
  return [...[message.text ?? '', ...attachments].map(text => readable(text, names)), ...slackFiles(message).map(fileLine)].filter(Boolean).join('\n')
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
  const mentioned = [...(message.text ?? '').matchAll(USER)].some(match => match[1] === bot.userId)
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
