/** Slack source kind definition, policy synchronization, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { SlackBotSchema, type SlackBot } from '../deployment.ts'
import { SlackError } from '../infra/slack-api.ts'
import { sourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import type { SourceRegistry } from './registry.ts'
import { sendSlack, slackLink } from './slack-channel.ts'
import { refreshChannelNames, runSlack } from './slack-loops.ts'
import { readUser, slackThreadContext, userName, type SlackUser } from './slack-read.ts'
import { slackParent, slackThreadId, SOURCE } from './slack-trigger.ts'

const CHANNEL = /^[CG][A-Z0-9]+$/
const SlackConfigSchema = SlackBotSchema.extend({
  readPageSize: z.number().int().min(1).max(200).default(50),
  channels: z.array(z.object({ channelId: z.string().regex(CHANNEL), name: z.string().trim().max(80).optional(), listen: z.enum(['mentions', 'all']) }).strict())
    .refine(channels => new Set(channels.map(channel => channel.channelId)).size === channels.length, 'Duplicate channel IDs')
    .default([]),
  directMessages: z.boolean().default(true),
  otherChannels: z.enum(['none', 'mentions']).default('none'),
}).strict()
export type SlackConfig = z.infer<typeof SlackConfigSchema>
/** Whether a channel member may join the allowed list: a person, still active, of the bot's own workspace or organization. */
const colleague = (user: SlackUser, bot: SlackBot): boolean => !user.is_bot && !user.deleted && user.id !== 'USLACKBOT'
  && (user.team_id === bot.teamId || (!!bot.enterpriseId && user.enterprise_user?.enterprise_id === bot.enterpriseId))
const MembersSchema = z.looseObject({ members: z.array(z.string()), response_metadata: z.looseObject({ next_cursor: z.string().optional() }).nullish() })
const mentions = { zh: '仅 @', en: '@ only' }
const permalink = /https:\/\/[^\s/]+\.slack\.com\/archives\/([CDG][A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?[^\s)>\]]*?\bthread_ts=(\d+\.\d+))?/g

export const slackKind: SourceKind<SlackConfig> = {
  kind: SOURCE,
  refreshLabels: (host, signal) => refreshChannelNames(sourceContext(host, slackKind), signal),
  title: { zh: 'Slack', en: 'Slack' },
  description: { zh: '接收下列频道和私信中发给机器人的消息，补收频道历史并轮询订阅的线程。', en: 'Receives messages to the bot in these channels and direct messages, recovers channel history and polls subscribed Threads.' },
  schema: SlackConfigSchema,
  fields: [
    { key: 'botTokenFile', type: 'text', pattern: '(/.*)?', label: { zh: '机器人 token 文件', en: 'Bot token file' },
      hint: { zh: '保存 Slack 应用机器人 token（xoxb-…）的文件的绝对路径；这里不保存 token 本身。保存时检查两个 token，然后重启 dsh-superagent。', en: 'Absolute path of the file that holds the Slack app\'s bot token (xoxb-…); the token itself is not kept here. Saving checks both tokens, then restarts dsh-superagent.' } },
    { key: 'appTokenFile', type: 'text', pattern: '(/.*)?', label: { zh: '应用 token 文件', en: 'App-level token file' },
      hint: { zh: '保存应用级 token（xapp-…，权限 connections:write）的文件的绝对路径，只用来以 Socket Mode 接收消息。', en: 'Absolute path of the file that holds the app-level token (xapp-…, with the scope connections:write), used only to receive messages over Socket Mode.' } },
    { key: 'channels', type: 'rows', label: { zh: '接收的频道', en: 'Channels' },
      hint: { zh: '“仅 @”只接收 @ 机器人的消息和已有工单的线程；“全部消息”也接收其余消息，评估可以按规则从中推断工作。', en: '"@ only" receives messages that mention the bot and Threads that have Tickets; "All" also receives the rest, from which Eval may infer work under the rules.' },
      columns: [
        { key: 'channelId', type: 'text', label: { zh: '频道', en: 'Channel' }, pattern: '[CG][A-Z0-9]+', choose: { zh: '选择机器人已加入的频道', en: 'Choose a channel the bot has joined' }, refresh: { zh: '刷新频道列表', en: 'Refresh channels' } },
        { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [{ value: 'mentions', label: mentions }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
      ] },
    { key: 'otherChannels', type: 'select', label: { zh: '其他频道', en: 'Other channels' }, options: [{ value: 'none', label: { zh: '不接收', en: 'Not received' } }, { value: 'mentions', label: mentions }],
      hint: { zh: '机器人已加入、但没列在上面的频道和多人私信。“仅 @”接收那里 @ 机器人的消息，断线期间的不补收；谁的消息能发起工作看策略里的准入。', en: 'Channels and group direct messages the bot has joined that are not listed above. "@ only" receives messages there that mention the bot, without recovering those sent while it was disconnected; whose messages may originate work is the Policy\'s admission.' } },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私信', en: 'Direct messages' } },
    { key: 'readPageSize', type: 'number', advanced: true, min: 1, max: 200, label: { zh: '每页消息数', en: 'Messages per page' }, hint: { zh: '智能体读取线程时，每页的消息数。', en: 'Messages per page when agents read Threads.' } },
  ],
  health: ['slack', 'slack-history'],
  scope({ meta }, config) {
    if (meta.direct === true) return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_not_allowed' }
    const channel = config.channels.find(item => item.channelId === meta.channelId)
    if (channel) return { listened: true, observed: channel.listen === 'all', row: channel.channelId }
    return config.otherChannels === 'mentions' ? { listened: true, observed: false, row: 'other' } : { listened: false, reason: 'chat_not_allowed' }
  },
  // A reply goes only to a channel the Source still receives.
  channel: {
    allowed: ({ channelId = '' }, config) => slackKind.scope!({ meta: { channelId, direct: channelId.startsWith('D') } }, config).listened,
    send: sendSlack, link: slackLink,
  },
  threadContext: slackThreadContext,
  /** A link to a message names its thread; its Trigger is found by the part of the link all forms of it share. */
  find(query) {
    const links = [...query.matchAll(permalink)].map(([, channelId, seconds, rest, threadTs]) => ({ channelId: channelId!, ts: `${seconds}.${rest}`, threadTs }))
    return { threads: [...new Set(links.map(({ channelId, ts, threadTs }) => `${SOURCE}:${slackThreadId(channelId, threadTs ?? ts)}`))],
      terms: [...new Set(links.map(({ channelId, ts }) => `/archives/${channelId}/p${ts.replace('.', '')}`))] }
  },
  repliesTo: slackParent,
  policy: {
    unnamed: { person: { zh: 'Slack 用户', en: 'Slack user' }, bot: { zh: 'Slack 机器人', en: 'Slack bot' } },
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[UW][A-Z0-9]+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate member IDs').default([]),
      syncChannel: z.string().regex(/^([CG][A-Z0-9]+)?$/).default(''),
      bots: z.array(z.object({ id: z.string().regex(/^[UWB][A-Z0-9]+$/), name: z.string().trim().max(100).optional() }).strict())
        .refine(bots => new Set(bots.map(bot => bot.id)).size === bots.length, 'Duplicate bot ids').optional(),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Slack 用户', en: 'Slack users who may originate work' },
        columns: [{ key: 'id', type: 'text', label: { zh: '成员 ID', en: 'Member ID' }, pattern: '[UW][A-Z0-9]+' }, { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
      { key: 'syncChannel', type: 'text', pattern: '([CG][A-Z0-9]+)?', label: { zh: '同步来源频道', en: 'Sync channel' }, choose: { zh: '不同步', en: 'Do not sync' },
        hint: { zh: '同步时，名单变成这个频道里的人：新成员加入，离开的人移除，名字取 Slack 里的名字；机器人和其他组织的人（Slack Connect）不加入。启动时和点同步时进行。', en: 'Syncing makes the list the people in this channel: new members join, people who left are removed, and names follow Slack. Bots and people from other organizations (Slack Connect) are left out. It runs at startup and on Sync.' } },
      { key: 'bots', type: 'rows', label: { zh: '消息可以成为候选的机器人', en: 'Bots whose messages may become candidates' },
        hint: { zh: '名单里的机器人在接收的频道里发的消息成为推断的候选，交给评估；它们不能发起明确的请求，也不能停止工单。其他机器人的消息不接收。', en: 'Messages of a bot on this list, in channels the Source receives, become inferred candidates for an assessment; they never make an explicit request or stop a ticket. Other bots\' messages are not admitted.' },
        columns: [{ key: 'id', type: 'text', label: { zh: '成员 ID，没有时填 bot ID（B…）', en: 'Member ID, or bot ID (B…) without one' }, pattern: '[UWB][A-Z0-9]+' },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '名单内的人 @ 机器人或给机器人发私信，总是明确的请求，不需要配置。', en: 'Someone on the list who mentions the bot or messages it directly always makes an explicit request; that needs no setting.' },
    rows(stored) {
      const config = SlackConfigSchema.parse(stored)
      return [
        ...config.channels.map(channel => ({ id: channel.channelId, label: channel.name || channel.channelId, note: channel.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
          cells: { listedUnaddressed: channel.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: channel.listen === 'all' } })),
        { id: 'other', label: { zh: '其他频道', en: 'Other channels' }, note: config.otherChannels === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.otherChannels === 'mentions', unlistedUnaddressed: false } },
        { id: 'direct', label: { zh: '私信', en: 'Direct messages' }, note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false } },
      ]
    },
    sync: {
      label: { zh: '立即同步', en: 'Sync now' },
      ready: part => !!part.syncChannel,
      async run(host, part, signal) {
        const context = sourceContext(host, slackKind), commands = context.commands.withSignal(signal), bot = context.deployment.slack
        if (!bot) throw new Error('The Slack Source has no working bot')
        const ids = new Set<string>(), cursors = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await commands.slack(MembersSchema, 'conversations.members', { channel: String(part.syncChannel), limit: 200, cursor })
          for (const id of page.members) ids.add(id)
          cursor = page.response_metadata?.next_cursor || undefined
          if (cursor && cursors.has(cursor)) throw new Error('Slack returned an incomplete member list')
          if (cursor) cursors.add(cursor)
        } while (cursor)
        const users = new Map<string, string>()
        for (const id of ids) {
          // Any other failure leaves the list as it was, rather than removing the people it concerns.
          const user = await readUser(commands, id).catch((error: unknown) => { if (error instanceof SlackError && error.code === 'user_not_found') return undefined; throw error })
          if (user && colleague(user, bot)) users.set(id, userName(user).trim().slice(0, 100))
        }
        // Preserve existing member order so policy version hashes stay stable; update names in place and append new members.
        const known = new Set(part.allowed.map(entry => entry.id))
        return { ...part, allowed: [...part.allowed.filter(entry => users.has(entry.id)).map(entry => ({ ...entry, name: users.get(entry.id)! })),
          ...[...users].filter(([id]) => !known.has(id)).map(([id, name]) => ({ id, name }))] }
      },
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_SLACK_BOT', description: { zh: 'Slack 机器人；slack-bot 以它行事', en: 'The Slack bot; slack-bot acts as it' } },
      { key: 'DSH_SUPERAGENT_SLACK_CHANNEL', description: { zh: '接下工单的 Slack 频道 ID；工单不是从 Slack 来的时为空', en: 'ID of the Slack channel that started the ticket; empty when the ticket did not start on Slack' } },
    ],
    values: ({ deployment, trigger }) => ({ DSH_SUPERAGENT_SLACK_BOT: deployment.slack ? deployment.slack.name || deployment.slack.userId : '', DSH_SUPERAGENT_SLACK_CHANNEL: trigger?.source === SOURCE ? String(trigger.meta.channelId ?? '') : '' }),
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.slack ? { botTokenFile: { zh: `当前机器人 ${deployment.slack.name || deployment.slack.userId}`, en: `Current bot ${deployment.slack.name || deployment.slack.userId}` } } : {},
}
/** Returns the Slack Source's settings, falling back to schema defaults while the Slack plugin is disabled. */
export const slackSettings = (sources: SourceRegistry): SlackConfig => sources.instance<SlackConfig>(SOURCE)?.config ?? SlackConfigSchema.parse({})

export const name = 'dsh-superagent-slack'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(slackKind), 'slack: source kind')
  ctx.effect(() => {
    const controller = new AbortController()
    const running = runSlack(sourceContext(ctx.orchestrator, slackKind), controller.signal)
    return async () => { controller.abort(); await running }
  })
}
