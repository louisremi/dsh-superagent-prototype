/** Trigger-scoped Slack context reader; retrieved messages are returned for model inspection without entering intake. */
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import { SlackError } from '../infra/slack-api.ts'
import { slackImage, slackImageKeys } from './slack-image.ts'
import { slackPeople, slackPermalink, slackRef, slackSender, slackText, slackTime, slackTs, SlackMessageSchema, type SlackMessage } from './slack-trigger.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'

/** The accepted message context reads are anchored to; `threadTs` is its thread's first message when it is a reply. */
export interface SlackRef { triggerId: string; channelId: string; ts: string; threadTs?: string }
/** A page of messages; each is validated on its own, so one that cannot be read is skipped alone and counted. */
const PageSchema = z.looseObject({ messages: z.array(z.unknown()).default([]), has_more: z.boolean().default(false),
  response_metadata: z.looseObject({ next_cursor: z.string().optional() }).nullish() })
export interface SlackPageResult { messages: SlackMessage[]; next?: string }
/** Reads one page of a channel (newest first) or of a thread (oldest first). */
export async function slackPage(commands: Commands, method: 'conversations.history' | 'conversations.replies', params: Record<string, unknown>,
  tally?: Tally): Promise<SlackPageResult> {
  const page = await commands.slack(PageSchema, method, params)
  const next = page.response_metadata?.next_cursor || undefined
  if (page.has_more && (!next || next === params.cursor)) throw new Error('Slack pagination did not advance; history is incomplete')
  return { messages: validItems(SlackMessageSchema, page.messages, tally), ...page.has_more && next ? { next } : {} }
}
/** Reads every page of a channel or thread, oldest message first, stopping when `signal` aborts. */
export async function slackPages(commands: Commands, method: 'conversations.history' | 'conversations.replies', params: Record<string, unknown>,
  signal?: AbortSignal, tally?: Tally): Promise<SlackMessage[]> {
  const found = new Map<string, SlackMessage>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await slackPage(commands, method, { limit: 200, ...params, cursor }, tally)
    // Slack repeats a thread's first message on every page.
    for (const message of page.messages) found.set(message.ts, message)
    cursor = page.next
    if (cursor && cursors.has(cursor)) throw new Error('Slack pagination did not advance; history is incomplete')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...found.values()].sort((a, b) => Number(a.ts) - Number(b.ts))
}

const UserSchema = z.looseObject({ id: z.string(), name: z.string().default(''), real_name: z.string().nullish(),
  deleted: z.boolean().default(false), is_bot: z.boolean().default(false), is_restricted: z.boolean().default(false), is_ultra_restricted: z.boolean().default(false), team_id: z.string().nullish(),
  enterprise_user: z.looseObject({ enterprise_id: z.string().nullish() }).nullish(),
  profile: z.looseObject({ display_name: z.string().nullish(), real_name: z.string().nullish() }).nullish() })
export type SlackUser = z.infer<typeof UserSchema>
export const readUser = async (commands: Commands, id: string): Promise<SlackUser> => (await commands.slack(z.looseObject({ user: UserSchema }), 'users.info', { user: id })).user
/** Above this many people, the workspace's list is read by page before anyone is looked up alone. */
const USERS_ALONE = 50
const UsersSchema = z.looseObject({ members: z.array(z.unknown()), response_metadata: z.looseObject({ next_cursor: z.string().optional() }).nullish() })
/** Reads people by ID, leaving out those Slack does not know; any other failure throws, as a person missing for it is not gone. */
export async function slackUsers(commands: Commands, ids: readonly string[]): Promise<SlackUser[]> {
  const wanted = new Set(ids), found: SlackUser[] = [], cursors = new Set<string>()
  let cursor: string | undefined
  if (wanted.size > USERS_ALONE) {
    do {
      const page: z.infer<typeof UsersSchema> = await commands.slack(UsersSchema, 'users.list', { limit: 500, cursor })
      for (const user of validItems(UserSchema, page.members)) if (wanted.delete(user.id)) found.push(user)
      cursor = page.response_metadata?.next_cursor || undefined
      if (cursor && cursors.has(cursor)) throw new Error('Slack returned an incomplete user list')
      if (cursor) cursors.add(cursor)
    } while (cursor && wanted.size)
  }
  // The list lacks people of other organizations, and those of other workspaces of an Enterprise organization.
  for (const id of wanted) {
    const user = await readUser(commands, id).catch((error: unknown) => { if (error instanceof SlackError && error.code === 'user_not_found') return undefined; throw error })
    if (user) found.push(user)
  }
  return found
}
export const userName = (user: SlackUser): string => user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || user.id
/** Names of people met lately, by workspace and user; they are a display aid, reread after an hour. */
const names = new Map<string, { name: string; at: number }>()
const NAMES_MAX = 5000, NAMES_MS = 3600_000
/** Resolves user names for display; people Slack does not name now are left out and shown by their IDs. */
export async function slackNames(commands: Commands, ids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  const { teamId = '' } = commands.deployment.slack ?? {}
  for (const id of new Set(ids)) {
    const known = names.get(`${teamId}:${id}`)
    if (known && Date.now() - known.at < NAMES_MS) { found.set(id, known.name); continue }
    let name: string
    try { name = userName(await readUser(commands, id)) }
    catch (error) {
      // An unknown person, or a missing scope, concerns one name; an aborted or failing connection concerns all of them.
      if (error instanceof SlackError) continue
      break
    }
    if (names.size >= NAMES_MAX) names.clear()
    names.set(`${teamId}:${id}`, { name, at: Date.now() })
    found.set(id, name)
  }
  return found
}

/** Resource references are anchored to an accepted Trigger instead of arbitrary channel or message IDs. */
export function slackReferences(ref: SlackRef) {
  const read = (section: string) => `slack/${ref.triggerId}/${section}`
  return { skill: 'dsh-superagent-slack', message: read('message'), root: read('root'), thread: read('thread'), around: read('around') }
}
/** Validates a model-supplied resource string before any network request; only `thread` and `around` take cursors. */
export function slackResource(resource: string) {
  const match = /^slack\/([^/]+)\/(message|root|thread|around)(?:\/([^/]+))?$/.exec(resource)
  if (!match || (match[3] && match[2] !== 'thread' && match[2] !== 'around')) {
    throw new Error('Use slack/<trigger-id>/message, /root, /thread or /around; follow returned next_resource for another page')
  }
  return { triggerId: match[1]!, section: match[2]!, cursor: match[3] ? decodeURIComponent(match[3]) : undefined }
}
export interface SlackView { status: string; messages: ContextMessage[]; next_resource: string | null; skipped?: number }
export interface SlackOne { status: string; message: ContextMessage | null }

/** One message of the Trigger's channel, by its `ts` and, for a reply, its thread. */
export async function slackMessage(commands: Commands, channelId: string, ts: string, threadTs = ts): Promise<SlackMessage | undefined> {
  const { messages } = await slackPage(commands, 'conversations.replies', { channel: channelId, ts: threadTs, oldest: ts, latest: ts, inclusive: true, limit: 10 })
    .catch((error: unknown) => {
      if (error instanceof SlackError && (error.code === 'thread_not_found' || error.code === 'message_not_found')) return { messages: [] }
      throw error
    })
  return messages.find(message => message.ts === ts)
}
/** Messages as a model reads them: `from` names the sender and gives the ID the allowed list knows them by. */
async function views(commands: Commands, ref: SlackRef, messages: readonly SlackMessage[]): Promise<ContextMessage[]> {
  const known = await slackNames(commands, messages.flatMap(slackPeople))
  const url = commands.deployment.slack?.url
  return messages.map(message => {
    const sender = slackSender(message), name = known.get(sender.id)
    const root = message.thread_ts && message.thread_ts !== message.ts ? message.thread_ts : undefined
    const deleted = message.subtype === 'tombstone'
    return { id: message.ts, from: name ? `${name} (${sender.id})` : sender.id, at: slackTime(message.ts), text: deleted ? '' : slackText(message, known),
      ...sender.human || deleted ? {} : { bot: true as const }, ...deleted ? { deleted: true as const } : {}, ...root ? { reply_to: root } : {},
      ...url ? { url: slackPermalink(url, ref.channelId, message.ts, root) } : {} }
  })
}
const nextOf = (ref: SlackRef, section: string, next: string | undefined): string | null =>
  next ? `slack/${ref.triggerId}/${section}/${encodeURIComponent(next)}` : null
/** How long after a message `around` looks for the messages that follow it, a longer time where a shorter one holds too few. */
const AFTER_MS = [5 * 60_000, 3600_000, 24 * 3600_000]
/** The first messages after one. Slack gives the newest messages of a time range first, so each range is read whole. */
async function following(commands: Commands, ref: SlackRef, count: number): Promise<SlackMessage[]> {
  let found: SlackMessage[] = []
  const sent = Date.parse(slackTime(ref.ts))
  for (const [index, ms] of AFTER_MS.entries()) {
    // The range before already reached the present.
    if (index && sent + AFTER_MS[index - 1]! > Date.now()) break
    found = (await slackPages(commands, 'conversations.history', { channel: ref.channelId, oldest: ref.ts, latest: slackTs(new Date(sent + ms).toISOString()) }))
      .filter(message => Number(message.ts) > Number(ref.ts))
    if (found.length >= count) break
  }
  return found.slice(0, count)
}
/** Reads channel messages around the message (up to `before` before it and `after` in the day after), then pages of ten older ones. */
async function channelAround(commands: Commands, ref: SlackRef, cursor: string | undefined, before = 5, after = 5): Promise<SlackView> {
  const channel = { channel: ref.channelId }
  const earlier = await slackPage(commands, 'conversations.history', { ...channel, latest: ref.ts, inclusive: true, limit: cursor ? 10 : before + 1, cursor })
  const later = cursor || !after ? [] : await following(commands, ref, after)
  const messages = [...earlier.messages.sort((a, b) => Number(a.ts) - Number(b.ts)), ...later]
  return { status: 'available', messages: await views(commands, ref, messages), next_resource: nextOf(ref, 'around', earlier.next) }
}
/** Reads one message, a page of its thread, or the channel around it. */
export async function slackRead(commands: Commands, ref: SlackRef, resource: string, pageSize: number): Promise<SlackView | SlackOne> {
  const { triggerId, section, cursor } = slackResource(resource)
  if (triggerId !== ref.triggerId) throw new Error('A Slack source trigger is required')
  if (section === 'around') return channelAround(commands, ref, cursor)
  const root = ref.threadTs ?? ref.ts
  if (section === 'thread') {
    const tally = { skipped: 0 }
    const page = await slackPage(commands, 'conversations.replies', { channel: ref.channelId, ts: root, limit: pageSize, cursor }, tally)
    // Slack repeats the thread's first message on every page.
    const messages = cursor ? page.messages.filter(message => message.ts !== root) : page.messages
    if (!cursor && !page.next && !ref.threadTs && !messages.some(message => message.ts !== root)) return { status: 'no_thread', messages: [], next_resource: null }
    return { status: 'available', messages: await views(commands, ref, messages), next_resource: nextOf(ref, 'thread', page.next),
      ...tally.skipped ? { skipped: tally.skipped } : {} }
  }
  if (section === 'root' && !ref.threadTs) return { status: 'no_root', message: null }
  const message = section === 'root' ? await slackMessage(commands, ref.channelId, root) : await slackMessage(commands, ref.channelId, ref.ts, root)
  if (!message) throw new Error('The requested Slack message is unavailable or deleted; do not infer its contents')
  const [view] = await views(commands, ref, [message])
  return { status: view!.deleted ? 'deleted' : 'available', message: view! }
}
function sourceRef(trigger: Trigger): SlackRef {
  const ref = slackRef(trigger)
  if (!ref) throw new Error('A Slack source trigger is required')
  return ref
}
export const slackThreadContext: ThreadContext<{ readPageSize: number }> = {
  messageId: trigger => String(trigger.meta.messageId ?? ''),
  read: async (commands, trigger, part, cursor, config) => {
    const ref = sourceRef(trigger)
    // A Slack reply names only its thread's first message, which is thus its parent too.
    const section = part === 'thread' ? 'thread' : 'root'
    const body = await slackRead(commands, ref, `slack/${ref.triggerId}/${section}${cursor ? `/${encodeURIComponent(cursor)}` : ''}`, config.readPageSize)
    if (body.status === 'no_thread') {
      // Fall back to preceding channel messages when nobody has replied to the message.
      const around = await channelAround(commands, ref, undefined, 5, 0)
      return { messages: around.messages, body: { status: 'chat_neighbours', messages: around.messages }, status: 'chat_neighbours' }
    }
    const messages = 'messages' in body ? body.messages : body.message ? [body.message] : []
    const next = 'next_resource' in body && body.next_resource ? slackResource(body.next_resource).cursor : undefined
    return { messages, next, body: { ...body }, status: body.status }
  },
  images: slackImageKeys,
  image: (agent, commands, trigger, message, imageKey, _stateDir, signal) => {
    const { channelId, ts, threadTs = ts } = sourceRef(trigger), bound = commands.withSignal(signal)
    // The message is one of the Trigger's thread or, where nobody replied, one of the channel before it.
    const read = async () => await slackMessage(bound, channelId, message.id, threadTs) ?? await slackMessage(bound, channelId, message.id)
    return slackImage(agent, commands, imageKey, message, read, signal)
  },
}
