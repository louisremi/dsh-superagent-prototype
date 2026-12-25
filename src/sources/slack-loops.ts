/** Slack background loops: the Socket Mode connection, history recovery, channel names, and polling of subscribed threads. */
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { threadKey, type Thread } from '../core/index.ts'
import type { SlackBot } from '../deployment.ts'
import type { Commands, Tally } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { consumerRetry } from './feishu-loops.ts'
import { health, type SourceContext } from './host.ts'
import { cursorAt, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import { slackNames, slackPages } from './slack-read.ts'
import { isDirect, slackPeople, slackScope, slackTime, slackTrigger, slackTs, SlackMessageSchema, SOURCE, type SlackMessage } from './slack-trigger.ts'
import type { SlackConfig } from './slack.ts'

/** When the live connection last started listening; messages before then may have been missed. */
export interface Live { since: number }
export const runSlack = (ctx: SourceContext, signal: AbortSignal): Promise<unknown> => {
  const live: Live = { since: 0 }
  return Promise.allSettled([watch(ctx, signal, live), recoverLoop(ctx, signal, live), channelNamesLoop(ctx, signal)])
}
const enabled = (ctx: SourceContext): SlackConfig | undefined => ctx.config<SlackConfig>(SOURCE)
const bot = (ctx: SourceContext): SlackBot => {
  const resolved = ctx.deployment.slack
  if (!resolved) throw new Error('The Slack Source has no working bot')
  return resolved
}
/** Longest a live message waits for the names of people it mentions; Slack expects its acknowledgement within three seconds. */
const NAMES_WAIT_MS = 1500
async function receive(ctx: SourceContext, channelId: string, message: SlackMessage, signal: AbortSignal): Promise<void> {
  // Decide first whether the message gives a Trigger at all, so others ask Slack for no names.
  const draft = slackTrigger(channelId, message, bot(ctx)), config = enabled(ctx)
  if (!draft || !config) return
  // Slack sends every message of the conversations the bot is in. Of those the Source does not receive, or receives only when
  // addressed, nothing else is stored: one that mentions the bot is, if only to show that it was filtered, and one of a Thread
  // that Tickets subscribe to.
  const scope = slackScope(draft.meta, config)
  const wanted = draft.meta.mentioned === true || (scope.listened && (scope.observed || !!draft.addressed
    || draft.threads.some(ref => ctx.threads.get(threadKey(ref))?.subscriptions.length)))
  if (!wanted) return
  if (isDirect(channelId)) {
    const directs = ctx.state.get(KV.slack.directs) ?? {}, at = slackTime(message.ts)
    if (scope.listened && at > (directs[channelId] ?? '')) ctx.state.set(KV.slack.directs, { ...directs, [channelId]: at })
  }
  const people = slackPeople(message).filter(id => id !== message.user && id !== bot(ctx).userId)
  const names = people.length ? await slackNames(ctx.commands.withSignal(AbortSignal.any([signal, AbortSignal.timeout(NAMES_WAIT_MS)])), people) : new Map<string, string>()
  signal.throwIfAborted()
  const trigger = slackTrigger(channelId, message, bot(ctx), names.set(bot(ctx).userId, bot(ctx).name))!
  await ctx.receive(trigger)
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[channelId] ?? channelId
  const channel = isDirect(channelId) ? { value: { zh: '私信', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) {
    const first = ref.id.slice(ref.id.indexOf(':') + 1) === message.ts
    ctx.threads.describe(threadKey(ref), { ...first && trigger.url ? { url: trigger.url } : {}, facts: { channel } })
  }
}
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.slack) return true
  const waiting = health('paused', ctx.configured() ? 'slackTokensUnset' : 'setupPending')
  ctx.report('slack', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}

/** How long an old connection may stand in for one that cannot be renewed before that shows as an error. */
const OVERDUE_MS = 5 * 60_000
/**
 * Keeps one live connection while the Source is on, and closes an old one only once the next listens; switching the Source off
 * closes it within five seconds.
 */
async function watch(ctx: SourceContext, signal: AbortSignal, live: Live): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let current: Connection | undefined, retry: number | undefined, renewing: number | undefined
  try {
    while (!signal.aborted) {
      if (!enabled(ctx)) {
        await current?.close()
        current = renewing = retry = undefined
        ctx.report('slack', health('paused', 'sourceOff'))
        await delay(5000, undefined, { signal }).catch(() => {})
        continue
      }
      const running = new AbortController(), stop = AbortSignal.any([signal, running.signal])
      const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
      const stopped = new Promise<never>((_resolve, reject) => { stop.addEventListener('abort', () => { reject(new Error('Stopped')) }, { once: true }) })
      stopped.catch(() => {})
      const began = Date.now()
      let next: Connection | undefined, failure: unknown
      try {
        next = connect(ctx, await ctx.commands.withSignal(stop).slackSocket(), signal, live)
        await Promise.race([next.ready, stopped])
        const before = current
        current = next; next = undefined; renewing = undefined
        await before?.close()
        await Promise.race([current.ended, stopped])
        renewing = Date.now()
      } catch (error) { failure = error; await next?.close() }
      finally { clearInterval(check) }
      if (stop.aborted) continue
      if (failure && (!current?.open() || (renewing !== undefined && Date.now() - renewing > OVERDUE_MS))) ctx.report('slack', { state: 'error', detail: String(failure) })
      // Slack replaces connections every few hours and says so; only a failure waits longer each time.
      retry = failure ? consumerRetry(retry, Date.now() - began) : undefined
      if (retry) await delay(retry, undefined, { signal }).catch(() => {})
    }
  } finally { await current?.close() }
}
const READY_MS = 45_000
/** Node's WebSocket does not show a connection that died silently, so each is replaced after an hour. */
const LIFETIME_MS = 3600_000
const FRAME_MAX = 1_048_576
const FrameSchema = z.looseObject({ type: z.string(), reason: z.string().optional(), envelope_id: z.string().optional(),
  payload: z.looseObject({ event: z.looseObject({ type: z.string(), channel: z.unknown().optional() }).optional() }).optional() })
interface Connection {
  /** Settles once Slack greets the connection, or it fails before that. */
  readonly ready: Promise<void>
  /** Settles when another connection should take over, because Slack asks or the hour is over; rejects when this one failed. */
  readonly ended: Promise<void>
  open(): boolean
  /** Finishes the messages received so far, then closes. */
  close(): Promise<void>
}
/** Opens a connection and takes in its messages until it is closed, also after `ended`, while its replacement connects. */
function connect(ctx: SourceContext, url: string, signal: AbortSignal, live: Live): Connection {
  const socket = new WebSocket(url), ready = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>()
  ready.promise.catch(() => {}); ended.promise.catch(() => {})
  let chain = Promise.resolve(), greeted = false, failed = false, failing = false
  const listening = () => { ctx.report('slack', { state: 'ready', detail: 'Listening for Slack messages', at: new Date().toISOString() }) }
  const fail = (reason: string) => { failed = true; clear(); const error = new Error(reason); ready.reject(error); ended.reject(error) }
  const timer = setTimeout(() => { fail('Slack Socket Mode did not become ready within 45 seconds') }, READY_MS)
  const lifetime = setTimeout(() => { ended.resolve() }, LIFETIME_MS)
  const clear = () => { clearTimeout(timer); clearTimeout(lifetime) }
  socket.addEventListener('error', () => { fail(`The Slack Socket Mode connection failed (ready=${greeted})`) })
  socket.addEventListener('close', event => { fail(`Slack closed the Socket Mode connection (${event.code}, ready=${greeted})`) })
  socket.addEventListener('message', event => {
    // Messages are stored one after the other, in the order Slack sends them.
    chain = chain.then(async () => {
      if (signal.aborted) return
      const text = String(event.data)
      if (text.length > FRAME_MAX) throw new Error('Slack event exceeds 1 MiB')
      const frame = FrameSchema.parse(JSON.parse(text))
      if (frame.type === 'hello') { greeted = true; clearTimeout(timer); live.since = Date.now(); listening(); ready.resolve(); return }
      if (frame.type === 'disconnect') {
        // Slack also warns some seconds before it asks for a new connection; the new one takes over at once.
        if (frame.reason === 'link_disabled') fail('Socket Mode is switched off in the Slack app settings')
        else ended.resolve()
        return
      }
      const problem = await take(ctx, frame, signal)
      // Slack sends an envelope again unless it is acknowledged, so that follows the stored Trigger.
      if (frame.envelope_id && socket.readyState === 1) socket.send(JSON.stringify({ envelope_id: frame.envelope_id }))
      if (problem) throw new Error(problem)
      if (failing) { failing = false; listening() }
    }).catch((error: unknown) => {
      if (signal.aborted) return
      failing = true
      ctx.report('slack', { state: 'error', detail: String(error) })
    })
  })
  return { ready: ready.promise, ended: ended.promise, open: () => greeted && !failed && socket.readyState === 1,
    async close() { clear(); await chain; socket.close() } }
}
/** Takes in the message of an envelope; other events are ignored. Returns what makes a message unreadable: it would be so again, so it is acknowledged and reported. */
async function take(ctx: SourceContext, frame: z.infer<typeof FrameSchema>, signal: AbortSignal): Promise<string | undefined> {
  const event = frame.type === 'events_api' ? frame.payload?.event : undefined
  // Events that arrive while the Source is being switched off are dropped.
  if (event?.type !== 'message' || typeof event.channel !== 'string' || !enabled(ctx)) return undefined
  const message = SlackMessageSchema.safeParse(event)
  if (!message.success) return `Unreadable Slack message: ${message.error.issues[0]?.path.join('.')}`
  await receive(ctx, event.channel, message.data, signal)
  return undefined
}

/** Lists the conversations of the given types that the bot is in. */
async function joined(commands: Commands, types: string): Promise<{ id: string; name?: string | null | undefined }[]> {
  const page = z.looseObject({ channels: z.array(z.looseObject({ id: z.string(), name: z.string().nullish() })).default([]),
    response_metadata: z.looseObject({ next_cursor: z.string().optional() }).nullish() })
  const found: z.infer<typeof page>['channels'] = [], cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const result = await commands.slack(page, 'users.conversations', { types, exclude_archived: true, limit: 200, cursor })
    found.push(...result.channels)
    cursor = result.response_metadata?.next_cursor || undefined
    if (cursor && cursors.has(cursor)) throw new Error('Slack channel pagination did not advance')
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return found
}
/** Rereads the names of the channels the bot has joined; throws on failure so the stored list stays. */
export async function refreshChannelNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const names: Record<string, string> = {}
  for (const channel of await joined(ctx.commands.withSignal(signal), 'public_channel,private_channel')) if (channel.name) names[channel.id] = channel.name
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
async function channelNamesLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx)) {
      try { await refreshChannelNames(ctx, signal) }
      catch { /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}

async function recoverLoop(ctx: SourceContext, signal: AbortSignal, live: Live): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('slack-history', health('paused', 'slackBotMissing')); return }
  while (!signal.aborted) {
    const config = enabled(ctx)
    if (!config) {
      forget(ctx, []); ctx.state.set(KV.slack.quiet, undefined); ctx.state.set(KV.slack.off, new Date().toISOString())
      ctx.report('slack-history', health('paused', 'sourceOff'))
    }
    else await recoverRound(ctx, config, signal, live)
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
/** Drops the cursors of channels not received now, so that one received again starts there and not where it was left. */
function forget(ctx: SourceContext, received: readonly string[]): void {
  for (const family of [KV.slack.history, KV.slack.threads]) {
    const kept = new Set(received.map(id => String(family(id))))
    for (const name of ctx.state.keys(family)) if (!kept.has(name)) ctx.state.set(name, undefined)
  }
}
/** Recovers the listed channels and the direct messages in use, then polls subscribed threads and looks into the other direct messages. */
export async function recoverRound(ctx: SourceContext, config: SlackConfig, signal: AbortSignal, live: Live): Promise<void> {
  const now = Date.now()
  const directs = Object.fromEntries(Object.entries(ctx.state.get(KV.slack.directs) ?? {}).filter(([, at]) => now - Date.parse(at) < POLL_HORIZON_MS))
  const channels = [...config.channels.map(channel => channel.channelId), ...config.directMessages ? Object.keys(directs) : []]
  forget(ctx, channels)
  // A direct message first met since the last look into the silent ones is recovered from that look on.
  const quiet = ctx.state.get(KV.slack.quiet)
  if (quiet && config.directMessages) for (const id of Object.keys(directs)) startAt(ctx, id, quiet)
  const errors: string[] = []
  const tally = { skipped: 0 }
  for (const channelId of channels) {
    if (signal.aborted) return
    try { await recoverChannel(ctx, channelId, live, signal, tally) }
    catch (error) { if (!signal.aborted) errors.push(`${channelId}: ${String(error)}`) }
  }
  await pollThreads(ctx, signal, tally)
  await recoverQuiet(ctx, config, new Set(channels), live, signal, tally, errors)
  if (signal.aborted) return
  const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
  ctx.report('slack-history', errors.length ? { state: 'error', detail: errors.join('\n') }
    : { state: 'ready', detail: `Configured channels and direct messages recovered${skipped}`, at: new Date().toISOString() })
}
/** How long thread replies, and direct messages silent for two weeks, rely on the live connection alone while it reports no interruption. */
const THREADS_MS = 3600_000
/** Gives a channel without cursors the time to recover it from. */
function startAt(ctx: SourceContext, channelId: string, at: string): void {
  for (const cursor of [KV.slack.history(channelId), KV.slack.threads(channelId)]) if (ctx.state.get(cursor) === undefined) ctx.state.set(cursor, at)
}
/**
 * Recovers the direct messages nobody wrote in lately, or ever, whenever live messages may have been missed. They are too many
 * to read each minute, so they share one cursor. One that cannot be read is tried again with those in use.
 */
async function recoverQuiet(ctx: SourceContext, config: SlackConfig, recovered: ReadonlySet<string>, live: Live, signal: AbortSignal, tally: Tally,
  errors: string[]): Promise<void> {
  if (signal.aborted) return
  const started = new Date().toISOString(), since = ctx.state.get(KV.slack.quiet)
  if (!config.directMessages) { ctx.state.set(KV.slack.quiet, undefined); return }
  if (since === undefined) { ctx.state.set(KV.slack.quiet, started); return }
  if (live.since < Date.parse(since) && Date.parse(started) - Date.parse(since) < THREADS_MS) return
  try {
    for (const { id } of await joined(ctx.commands.withSignal(signal), 'im')) {
      if (recovered.has(id)) continue
      startAt(ctx, id, since)
      try { await recoverChannel(ctx, id, live, signal, tally) }
      catch (error) {
        if (signal.aborted) return
        errors.push(`${id}: ${String(error)}`)
        ctx.state.set(KV.slack.directs, { ...ctx.state.get(KV.slack.directs), [id]: started })
      }
    }
    ctx.state.set(KV.slack.quiet, cursorAt(started))
  } catch (error) { if (!signal.aborted) errors.push(`direct messages: ${String(error)}`) }
}
/**
 * Takes in what a channel received since its cursors, which move only once everything was stored. Its history does not hold
 * thread replies, and reading every thread each minute would exceed Slack's rate, so replies are recovered hourly and whenever
 * the live connection was renewed: from the threads started in the last two weeks whose latest reply is newer than the cursor.
 */
export async function recoverChannel(ctx: SourceContext, channelId: string, live: Live, signal: AbortSignal, tally: Tally = { skipped: 0 }): Promise<void> {
  const commands = ctx.commands.withSignal(signal)
  const started = new Date().toISOString(), latest = slackTs(started)
  const cursor = KV.slack.history(channelId), threadsCursor = KV.slack.threads(channelId)
  const since = ctx.state.get(cursor), threadsSince = ctx.state.get(threadsCursor)
  // The first round marks where to start; what the channel held before is not taken in.
  if (since === undefined || threadsSince === undefined) {
    ctx.state.set(cursor, since ?? started); ctx.state.set(threadsCursor, threadsSince ?? started)
    return
  }
  const store = async (messages: readonly SlackMessage[], after: string) => {
    for (const message of messages) {
      signal.throwIfAborted()
      if (Number(message.ts) > Number(slackTs(after))) await receive(ctx, channelId, message, signal)
    }
  }
  const read = (oldest: string) => slackPages(commands, 'conversations.history', { channel: channelId, oldest: slackTs(oldest), latest }, signal, tally)
  const threadsAt = Date.parse(threadsSince)
  if (live.since < threadsAt && Date.parse(started) - threadsAt < THREADS_MS) await store(await read(since), since)
  else {
    const horizon = new Date(Math.min(Date.parse(since), threadsAt - POLL_HORIZON_MS)).toISOString()
    const messages = await read(horizon)
    await store(messages, since)
    for (const { ts, latest_reply } of messages) {
      if (!latest_reply || Number(latest_reply) <= Number(slackTs(threadsSince))) continue
      const replies = { channel: channelId, ts, oldest: slackTs(threadsSince), latest }
      await store((await slackPages(commands, 'conversations.replies', replies, signal, tally)).filter(message => message.ts !== ts), threadsSince)
    }
    ctx.state.set(threadsCursor, cursorAt(started))
  }
  ctx.state.set(cursor, cursorAt(started))
}

/** Polls subscribed Slack threads within the polling horizon, so replies the live connection missed become Triggers. */
export async function pollThreads(ctx: SourceContext, signal: AbortSignal, tally?: Tally): Promise<void> {
  await pollEach(ctx, SOURCE, () => signal.aborted, thread => pollThread(ctx, thread, signal, tally))
}
async function pollThread(ctx: SourceContext, thread: Thread, signal: AbortSignal, tally?: Tally): Promise<void> {
  // The Source was turned off; the next round polls again.
  if (!enabled(ctx)) return
  const [channelId = '', root = ''] = thread.ref.id.split(':')
  const started = new Date().toISOString(), cursor = KV.slack.seen(thread.key)
  // A thread's messages from before it was followed are its context, not new Triggers; those sent while the Source was off are not taken in.
  const from = ctx.state.get(cursor) ?? thread.createdAt, off = ctx.state.get(KV.slack.off) ?? ''
  const oldest = slackTs(from > off ? from : off)
  const messages = await slackPages(ctx.commands.withSignal(signal), 'conversations.replies', { channel: channelId, ts: root, oldest }, signal, tally)
  for (const message of messages) {
    signal.throwIfAborted()
    if (Number(message.ts) > Number(oldest)) await receive(ctx, channelId, message, signal)
  }
  ctx.state.set(cursor, cursorAt(started))
}
