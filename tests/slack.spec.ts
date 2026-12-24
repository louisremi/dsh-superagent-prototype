import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Store } from '../src/app/store.ts'
import { Engine, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { sendSlack } from '../src/sources/slack-channel.ts'
import { slackImage, slackImageKeys } from '../src/sources/slack-image.ts'
import { pollThreads, recoverChannel, recoverRound, runSlack } from '../src/sources/slack-loops.ts'
import { slackRead, slackThreadContext, type SlackOne, type SlackView } from '../src/sources/slack-read.ts'
import { slackChannel, slackParent, slackRef, slackTrigger, slackTriggerId } from '../src/sources/slack-trigger.ts'
import { slackKind, type SlackConfig } from '../src/sources/slack.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { BOT_TOKEN, conversations, FakeSocket, fakeSlack, slackBot, tsAt } from './fixtures/slack.ts'

const bot = { userId: 'UBOT', botId: 'BBOT', url: 'https://acme.slack.com/' }
const TS = '1790000000.000100', REPLY = '1790000100.000200'
const never = () => new AbortController().signal
const triggerOf = (channel: string, message: object): Trigger => slackTrigger(channel, message, bot)!

function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'slack-')), 'db.sqlite'))
  const config = { channels: [{ channelId: 'CTEAM', listen: 'mentions' }, { channelId: 'COBSERVED', listen: 'all' }] }
  store.setSettings(SettingsSchema.parse({ policy: { sources: { slack: { allowed: [{ id: 'UALICE' }] } } }, eval: { mode: 'auto' }, sources: { slack: { enabled: true, config } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(slackKind)
  const deployment = testDeployment({ slack: slackBot() })
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor: { request: async () => {} },
    executor: { start: async () => {}, deliver: async () => {}, stop: async () => {} }, outbox })
  const receive = vi.fn(async (trigger: Trigger) => engine.receive(trigger))
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, sources, deployment, receive,
    commands: new Commands(() => deployment, {}, never()), ready: Promise.resolve(), configured: () => true, ...overrides }
  const context = sourceContextOf(deps, slackKind)
  const texts = () => receive.mock.calls.map(([trigger]) => trigger.text)
  const disable = () => { const settings = store.settings(); store.setSettings({ ...settings, sources: { ...settings.sources, slack: { ...settings.sources.slack!, enabled: false } } }) }
  return { ...deps, store, receive, receiveDirect: (trigger: Trigger) => engine.receive(trigger), context, health: board.all, texts, disable, config: slackKind.schema.parse(config) as SlackConfig }
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('Slack messages as Triggers', () => {
  it('reads mentions, direct messages and replies, with their Thread and link', () => {
    const mention = triggerOf('CTEAM', { ts: TS, user: 'UALICE', text: '<@UBOT> fix the margin' })
    expect(mention).toMatchObject({ id: slackTriggerId('CTEAM', TS), threads: [{ source: 'slack', id: `CTEAM:${TS}` }], actor: { source: 'slack', id: 'UALICE' }, human: true,
      addressed: 'mention', url: 'https://acme.slack.com/archives/CTEAM/p1790000000000100', at: '2026-09-21T14:13:20.000Z' })
    // The same message once it has replies, as history gives it, is the same Trigger.
    expect(triggerOf('CTEAM', { ts: TS, thread_ts: TS, reply_count: 1, user: 'UALICE', text: '<@UBOT> fix the margin' })).toEqual(mention)
    const reply = triggerOf('CTEAM', { ts: REPLY, thread_ts: TS, user: 'UALICE', text: 'and the padding' })
    expect(reply).toMatchObject({ threads: [{ id: `CTEAM:${TS}` }], url: `https://acme.slack.com/archives/CTEAM/p1790000100000200?thread_ts=${TS}&cid=CTEAM`,
      channel: { address: { channelId: 'CTEAM', ts: REPLY, threadTs: TS } } })
    expect(reply.addressed).toBeUndefined()
    expect(slackParent(reply)).toBe(mention.id)
    expect(triggerOf('DALICE', { ts: TS, user: 'UALICE', text: 'hello' }).addressed).toBe('direct')
    expect(slackKind.find!(reply.url!)).toEqual({ threads: [`slack:CTEAM:${TS}`], terms: ['/archives/CTEAM/p1790000100000200'] })
  })
  it('ignores its own and system messages, and marks bots', () => {
    const none = (message: object) => { expect(slackTrigger('CTEAM', { ts: TS, text: 'x', ...message }, bot)).toBeUndefined() }
    none({ user: 'UBOT' }); none({ bot_id: 'BBOT', subtype: 'bot_message' }); none({})
    for (const subtype of ['message_changed', 'message_deleted', 'channel_join', 'channel_topic', 'tombstone']) none({ user: 'UALICE', subtype })
    expect(triggerOf('CTEAM', { ts: TS, user: 'UALICE', subtype: 'file_share', text: '' }).human).toBe(true)
    expect(triggerOf('CTEAM', { ts: TS, subtype: 'bot_message', bot_id: 'BCI', text: 'red' })).toMatchObject({ human: false, actor: { id: 'BCI' } })
    expect(triggerOf('CTEAM', { ts: TS, user: 'UOTHERBOT', bot_id: 'BX', text: 'red' })).toMatchObject({ human: false, actor: { id: 'UOTHERBOT' } })
  })
  it('writes the text a reader sees, with files by id', () => {
    const text = '<@UBOT> see <#C1|general>, <https://a.example/?x=1&amp;y=2|the page>, <https://b.example>, <!here> a &lt; b &amp;lt;'
    const files = [{ id: 'F1', name: 'shot [1].png', mimetype: 'image/png' }, { id: 'F2', name: 'log.txt', mimetype: 'text/plain' }]
    const trigger = slackTrigger('CTEAM', { ts: TS, user: 'UALICE', text, files, attachments: [{ from_url: 'https://b.example', text: 'preview' }, { title: 'Build', text: 'failed' }] }, bot, new Map([['UBOT', 'superagent']]))!
    expect(trigger.text).toBe('@superagent see #general, the page (https://a.example/?x=1&y=2), https://b.example, @here a < b &lt;\nBuild\nfailed\n![shot  1 .png](F1)\n[Media: log.txt F2]')
    expect(slackImageKeys(trigger.text)).toEqual(['F1'])
  })
})

describe('Slack messages written as blocks', () => {
  it('reads the blocks of a message or attachment that has no text', () => {
    const text = (message: object) => triggerOf('CTEAM', { ts: TS, subtype: 'bot_message', bot_id: 'BCI', ...message }).text
    const blocks = [{ type: 'header', text: { type: 'plain_text', text: 'Disk full' } }, { type: 'section', text: { type: 'mrkdwn', text: 'On <https://a.example|db-1>' }, fields: [{ type: 'mrkdwn', text: 'Used: 99%' }, { type: 'mrkdwn', text: 'Zone: a' }] },
      { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'Ask ' }, { type: 'user', user_id: 'UALICE' }, { type: 'text', text: ' now' }] },
        { type: 'rich_text_list', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'one' }] }, { type: 'rich_text_section', elements: [{ type: 'text', text: 'two' }] }] }] },
      { type: 'table', rows: [[{ type: 'raw_text', text: 'a' }, { type: 'raw_text', text: 'b' }]] }, { type: 'divider' }]
    const written = 'Disk full\nOn db-1 (https://a.example)\nUsed: 99%\nZone: a\nAsk @UALICE now\none\ntwo\na | b'
    expect(text({ blocks })).toBe(written)
    expect(text({ text: '', attachments: [{ fallback: '[no preview available]', blocks }] })).toBe(written)
    expect(text({ attachments: [{ fallback: '[no preview available]' }] })).toBe('')
    expect(text({ attachments: [{ title: 'Build', fallback: 'Build failed' }] })).toBe('Build\nBuild failed')
    // A bot may put a notice in the text and the rest in the blocks; what both say is given once, in the fuller form.
    expect(text({ text: 'New alert', blocks })).toBe(`New alert\n${written}`)
    expect(text({ text: 'Disk full', blocks })).toBe(written)
    const rich = [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'Build ' }, { type: 'text', text: 'failed', style: { bold: true } }, { type: 'text', text: ' & <retry>: ' }, { type: 'link', url: 'https://a.example', text: 'log' }] }] }]
    expect(text({ text: 'Build *failed* &amp; &lt;retry&gt;: <https://a.example|log>', blocks: rich })).toBe('Build *failed* & <retry>: log (https://a.example)')
    expect(slackTrigger('CTEAM', { ts: TS, bot_id: 'BCI', text: 'New alert', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '<@UBOT> look' } }] }, bot)).toMatchObject({ addressed: 'mention' })
    // Slack writes a person's message in both forms.
    expect(triggerOf('CTEAM', { ts: TS, user: 'UALICE', text: 'said once', blocks }).text).toBe('said once')
    expect(slackTrigger('CTEAM', { ts: TS, bot_id: 'BCI', blocks: [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'user', user_id: 'UBOT' }] }] }] }, bot)).toMatchObject({ addressed: 'mention' })
  })
})

describe('Slack Source settings', () => {
  it('receives listed channels, direct messages and, where set, mentions elsewhere', () => {
    const scope = (channelId: string, config: Partial<SlackConfig> = {}) => slackKind.scope!({ meta: { channelId, direct: channelId.startsWith('D') } }, { ...host().config, ...config })
    expect(scope('CTEAM')).toMatchObject({ listened: true, observed: false })
    expect(scope('COBSERVED')).toMatchObject({ listened: true, observed: true })
    expect(scope('COTHER')).toMatchObject({ listened: false })
    expect(scope('COTHER', { otherChannels: 'mentions' })).toMatchObject({ listened: true, observed: false, row: 'other' })
    expect(scope('D1')).toMatchObject({ listened: true })
    expect(scope('D1', { directMessages: false })).toMatchObject({ listened: false })
  })
  it('syncs active people of the own workspace, not guests, bots, departed people or other organizations', async () => {
    const h = host(), base = { team_id: 'T1', profile: { display_name: '' } }
    const users: Record<string, object> = { UALICE: { ...base, name: 'alice', profile: { display_name: 'Alice' } }, UBOB: { ...base, name: 'bob', real_name: 'Bob' }, UAPP: { ...base, is_bot: true },
      UGONE: { ...base, deleted: true }, UGUEST: { ...base, is_restricted: true }, USINGLE: { ...base, is_restricted: true, is_ultra_restricted: true }, UPARTNER: { ...base, team_id: 'T2' } }
    fakeSlack({ 'users.info': ({ user }) => users[user!] ? { user: { id: user, ...users[user!] } } : { error: 'user_not_found' },
      'conversations.members': ({ cursor }) => cursor ? { members: ['UPARTNER', 'UGUEST', 'USINGLE', 'UNKNOWN', 'UALICE'] } : { members: ['UBOB', 'UAPP', 'UGONE'], response_metadata: { next_cursor: 'n' } } })
    const part = { allowed: [{ id: 'ULEFT', name: 'Left' }, { id: 'UALICE', name: 'Old' }], syncChannel: 'CTEAM' }
    const run = () => slackKind.policy!.sync!.run({ ...h, context: () => h.context } as never, part, never())
    expect(await run()).toEqual({ syncChannel: 'CTEAM', allowed: [{ id: 'UALICE', name: 'Alice' }, { id: 'UBOB', name: 'Bob' }] })
    // Whoever an operator added stays while active in the channel; nobody else is added.
    part.allowed = [{ id: 'UGUEST', name: 'Contractor' }, { id: 'UPARTNER', name: 'Partner' }, { id: 'UGONE', name: 'Gone' }, { id: 'UAPP', name: 'App' }, { id: 'UALICE', name: 'Alice' }]
    expect((await run()).allowed.map(entry => entry.id)).toEqual(['UGUEST', 'UPARTNER', 'UALICE', 'UBOB'])
    fakeSlack({ 'conversations.members': () => ({ members: ['UALICE'] }), 'users.info': () => ({ error: 'internal_error' }) })
    await expect(run()).rejects.toThrow('internal_error')
  })
  it('reads a large channel from the user list by page, and looks up only who is missing there', async () => {
    const h = host(), ids = Array.from({ length: 700 }, (_, index) => `U${index}`)
    const user = (id: string) => ({ id, team_id: 'T1', name: id.toLowerCase() })
    const slack = fakeSlack({ 'conversations.members': () => ({ members: [...ids, 'UPARTNER'] }), 'users.info': ({ user: id }) => ({ user: { ...user(id!), team_id: 'T2' } }),
      'users.list': ({ cursor }) => cursor ? { members: ids.slice(500).map(user) } : { members: [...ids.slice(0, 500).map(user), user('UELSEWHERE'), { odd: 1 }], response_metadata: { next_cursor: 'n' } } })
    const part = await slackKind.policy!.sync!.run({ ...h, context: () => h.context } as never, { allowed: [], syncChannel: 'CTEAM' }, never())
    expect(part.allowed.map(entry => entry.id)).toEqual(ids)
    expect([slack.calls('users.list').length, slack.calls('users.info')]).toEqual([2, [{ user: 'UPARTNER' }]])
  })
})

describe('Slack live connection', () => {
  beforeEach(() => { FakeSocket.opened = []; vi.stubGlobal('WebSocket', FakeSocket) })
  const start = (h: ReturnType<typeof host>, routes = {}) => {
    const slack = fakeSlack({ ...conversations({}), 'apps.connections.open': () => ({ url: 'wss://wss-primary.slack.com/link?ticket=1' }), ...routes })
    const controller = new AbortController(), running = runSlack(h.context, controller.signal)
    return { slack, stop: async () => { controller.abort(); await running } }
  }
  const socket = (index = 0) => vi.waitFor(() => { const found = FakeSocket.opened[index]; if (!found) throw new Error('no socket'); return found })
  it('acknowledges a message only once it is stored, and names the people it mentions', async () => {
    const h = host(), { stop } = start(h)
    const live = await socket()
    live.frame({ type: 'hello' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'ready' }) })
    let stored = () => {}
    h.receive.mockImplementationOnce(() => new Promise(resolve => { stored = () => { resolve(undefined as never) } }))
    live.message('e1', { channel: 'DALICE', ts: tsAt(0), user: 'UALICE', text: '<@UBOT> ask <@UCAROL>' })
    await vi.waitFor(() => { expect(h.receive).toHaveBeenCalledTimes(1) })
    expect(live.acknowledged).toEqual([])
    stored()
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['e1']) })
    expect(h.texts()).toEqual(['@superagent ask @Name of UCAROL'])
    expect(Object.keys(h.store.get(KV.slack.directs) ?? {})).toEqual(['DALICE'])
    // Slack sends the envelope of a message that could not be stored again, so it stays unacknowledged.
    h.receive.mockRejectedValueOnce(new Error('disk full'))
    live.message('e2', { channel: 'CTEAM', ts: tsAt(1), user: 'UALICE', text: '<@UBOT> two' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'error', detail: 'Error: disk full' }) })
    live.message('e2', { channel: 'CTEAM', ts: tsAt(1), user: 'UALICE', text: '<@UBOT> two' })
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['e1', 'e2']) })
    expect(h.health.slack).toMatchObject({ state: 'ready' })
    await stop()
    expect(live.readyState).toBe(3)
  })
  it('acknowledges and reports a message it cannot read, and recovers with the next', async () => {
    const h = host(), { stop } = start(h)
    const live = await socket()
    live.frame({ type: 'hello' })
    live.message('bad', { channel: 'CTEAM', ts: 'yesterday', user: 'UALICE' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'error', detail: expect.stringContaining('Unreadable Slack message: ts') }) })
    live.frame('not json')
    live.message('good', { channel: 'CTEAM', ts: tsAt(0), user: 'UALICE', text: '<@UBOT> hi' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'ready' }) })
    expect(live.acknowledged).toEqual(['bad', 'good'])
    await stop()
  })
  it('passes over events it does not read, whatever their form', async () => {
    const h = host(), { stop } = start(h)
    const live = await socket()
    live.frame({ type: 'hello' })
    live.frame({ type: 'events_api', envelope_id: 'rename', payload: { event: { type: 'channel_rename', channel: { id: 'CTEAM', name: 'new' } } } })
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['rename']) })
    expect(h.health.slack).toMatchObject({ state: 'ready' })
    await stop()
  })
  it('stores nothing of a conversation it does not receive, except a mention', async () => {
    const h = host(), { stop, slack } = start(h)
    h.store.setSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, slack: { enabled: true, config: { directMessages: false } } } })
    const live = await socket()
    live.frame({ type: 'hello' })
    live.message('hr', { channel: 'CHR', ts: tsAt(0), user: 'UALICE', text: 'confidential, <@UCAROL>' })
    live.message('dm', { channel: 'DALICE', ts: tsAt(1), user: 'UALICE', text: 'private' })
    live.message('at', { channel: 'CHR', ts: tsAt(2), user: 'UALICE', text: '<@UBOT> hello' })
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['hr', 'dm', 'at']) })
    expect(h.texts()).toEqual(['@superagent hello'])
    expect(slack.calls('users.info')).toEqual([])
    expect(h.store.get(KV.slack.directs)).toBeUndefined()
    await stop()
  })
  it('stores of an "@ only" channel just the mentions and the Threads that have Tickets', async () => {
    const h = host(), { stop } = start(h), root = tsAt(-60)
    h.store.setSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, slack: { enabled: true, config: { ...h.config, otherChannels: 'mentions' } } } })
    h.store.threads.save({ key: `slack:CTEAM:${root}`, ref: { source: 'slack', id: `CTEAM:${root}` }, createdAt: new Date().toISOString(), subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })
    const live = await socket()
    live.frame({ type: 'hello' })
    live.message('listed', { channel: 'CTEAM', ts: tsAt(0), user: 'UALICE', text: 'confidential' })
    live.message('other', { channel: 'CHR', ts: tsAt(1), user: 'UALICE', text: 'confidential too' })
    live.message('at', { channel: 'CHR', ts: tsAt(2), user: 'UALICE', text: '<@UBOT> hello' })
    live.message('followed', { channel: 'CTEAM', ts: tsAt(3), thread_ts: root, user: 'UALICE', text: 'and the footer' })
    live.message('all', { channel: 'COBSERVED', ts: tsAt(4), user: 'UALICE', text: 'observed' })
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['listed', 'other', 'at', 'followed', 'all']) })
    expect(h.texts()).toEqual(['@superagent hello', 'and the footer', 'observed'])
    await stop()
  })
  it('opens a new connection at once when Slack asks for one, and waits after a failure', async () => {
    const h = host(), { stop } = start(h)
    const first = await socket()
    first.frame({ type: 'hello' }); first.frame({ type: 'disconnect', reason: 'refresh_requested' })
    const second = await socket(1)
    // The old connection takes messages in until the new one listens.
    first.message('between', { channel: 'CTEAM', ts: tsAt(0), user: 'UALICE', text: '<@UBOT> between' })
    await vi.waitFor(() => { expect(first.acknowledged).toEqual(['between']) })
    expect([first.readyState, h.texts()]).toEqual([1, ['@superagent between']])
    second.frame({ type: 'hello' })
    await vi.waitFor(() => { expect(first.readyState).toBe(3) })
    expect(second.readyState).toBe(1)
    second.frame({ type: 'disconnect', reason: 'link_disabled' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'error', detail: expect.stringContaining('switched off') }) })
    expect(FakeSocket.opened).toHaveLength(2)
    await stop()
  })
  it('keeps the old connection while a new one cannot be opened, without an error', async () => {
    const h = host(), { stop, slack } = start(h)
    const first = await socket()
    first.frame({ type: 'hello' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'ready' }) })
    slack.routes['apps.connections.open'] = () => ({ error: 'internal_error' })
    first.frame({ type: 'disconnect', reason: 'warning' })
    await vi.waitFor(() => { expect(slack.calls('apps.connections.open')).toHaveLength(2) })
    first.message('still', { channel: 'CTEAM', ts: tsAt(0), user: 'UALICE', text: '<@UBOT> still here' })
    await vi.waitFor(() => { expect(first.acknowledged).toEqual(['still']) })
    expect(h.health.slack).toMatchObject({ state: 'ready' })
    // Once Slack closes it as well, the failure shows.
    first.readyState = 3
    first.dispatchEvent(Object.assign(new Event('close'), { code: 1006 }))
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'error', detail: expect.stringContaining('internal_error') }) }, 5000)
    slack.routes['apps.connections.open'] = () => ({ url: 'wss://wss-primary.slack.com/link' })
    const second = await vi.waitFor(() => { const found = FakeSocket.opened[1]; if (!found) throw new Error('no socket'); return found }, 5000)
    second.frame({ type: 'hello' })
    await vi.waitFor(() => { expect(h.health.slack).toMatchObject({ state: 'ready' }) })
    await stop()
    expect(second.readyState).toBe(3)
  }, 15_000)
  it('drops what arrives after the Source is switched off', async () => {
    const h = host(), { stop } = start(h)
    const live = await socket()
    live.frame({ type: 'hello' })
    h.disable()
    live.message('late', { channel: 'CTEAM', ts: tsAt(0), user: 'UALICE', text: '<@UBOT> hi' })
    await vi.waitFor(() => { expect(live.acknowledged).toEqual(['late']) })
    expect(h.receive).not.toHaveBeenCalled()
    await stop()
  })
  it('names on its health what setup still needs, and never shows a token', async () => {
    const waiting = host({ deployment: testDeployment() })
    await start(waiting).stop()
    expect(waiting.health).toMatchObject({ slack: { state: 'paused', code: 'slackTokensUnset' }, 'slack-history': { state: 'paused', code: 'slackBotMissing' } })
    const refused = host({ deployment: testDeployment(), slackProblem: new SetupError('slackNotBot').problem })
    await start(refused).stop()
    expect(refused.health.slack).toMatchObject({ state: 'paused', detail: expect.stringContaining('does not belong to a bot') })
    const failing = host(), { stop } = start(failing, { 'apps.connections.open': () => ({ error: 'invalid_auth' }) })
    await vi.waitFor(() => { expect(failing.health.slack).toMatchObject({ state: 'error' }) })
    await stop()
    expect(JSON.stringify(failing.health)).not.toContain('secret')
    expect(FakeSocket.opened).toEqual([])
  })
})

describe('Slack recovery', () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
  const since = (h: ReturnType<typeof host>, channel: string, minutes: number) => { h.store.set(KV.slack.history(channel), minutesAgo(minutes)); h.store.set(KV.slack.threads(channel), minutesAgo(minutes)) }
  it('marks where to start, then takes in what arrived since, oldest first and once', async () => {
    const h = host()
    const old = { ts: tsAt(-7200), user: 'UALICE', text: 'before' }, one = { ts: tsAt(-60), user: 'UALICE', text: '<@UBOT> one' }, two = { ts: tsAt(-30), user: 'UALICE', text: '<@UBOT> two' }
    const slack = fakeSlack(conversations({ CTEAM: [old, one, two] }))
    await recoverChannel(h.context, 'CTEAM', { since: 0 }, never())
    expect(slack.requests).toEqual([])
    since(h, 'CTEAM', 10)
    // Live and recovered messages are one Trigger.
    h.receiveDirect(triggerOf('CTEAM', one))
    await recoverChannel(h.context, 'CTEAM', { since: 0 }, never())
    expect(h.texts()).toEqual(['@superagent one', '@superagent two'])
    expect(h.store.triggers.get(slackTriggerId('CTEAM', one.ts))).toBeDefined()
    expect(slack.calls('conversations.replies')).toEqual([])
    await recoverChannel(h.context, 'CTEAM', { since: 0 }, never())
    expect(h.receive).toHaveBeenCalledTimes(2)
  })
  it('after the connection was renewed, also finds replies in older threads', async () => {
    const h = host()
    const root = tsAt(-7200), reply = tsAt(-120)
    const quiet = { ts: tsAt(-8000), thread_ts: tsAt(-8000), latest_reply: tsAt(-7900), user: 'UALICE', text: 'quiet' }
    const slack = fakeSlack(conversations({ CTEAM: [{ ...quiet, thread_ts: quiet.ts }, { ts: root, thread_ts: root, latest_reply: reply, user: 'UALICE', text: 'root' },
      { ts: tsAt(-7000), thread_ts: root, user: 'UALICE', text: 'known' }, { ts: reply, thread_ts: root, user: 'UALICE', text: '<@UBOT> missed' }] }))
    since(h, 'CTEAM', 10)
    await recoverChannel(h.context, 'CTEAM', { since: Date.now() - 1000 }, never())
    expect(h.texts()).toEqual(['@superagent missed'])
    expect(slack.calls('conversations.replies').map(call => call.ts)).toEqual([root])
  })
  it('keeps the cursor of a channel that fails, and still recovers the others', async () => {
    const h = host(), routes = conversations({ COBSERVED: [{ ts: tsAt(-30), user: 'UALICE', text: 'seen' }] })
    since(h, 'CTEAM', 10); since(h, 'COBSERVED', 10)
    const before = h.store.get(KV.slack.history('CTEAM'))
    fakeSlack({ ...routes, 'conversations.history': params => params.channel === 'CTEAM' ? { error: 'not_in_channel' } : routes['conversations.history']!(params) })
    await recoverRound(h.context, h.config, never(), { since: 0 })
    expect(h.texts()).toEqual(['seen'])
    expect(h.store.get(KV.slack.history('CTEAM'))).toBe(before)
    expect(h.health['slack-history']).toMatchObject({ state: 'error', detail: expect.stringContaining('CTEAM: Error: Slack conversations.history failed: not_in_channel') })
  })
  it('recovers known direct messages and skips messages it cannot read', async () => {
    const h = host(), text = 'in private'
    h.store.set(KV.slack.directs, { DALICE: minutesAgo(5), DOLD: minutesAgo(60 * 24 * 30) }); since(h, 'DALICE', 10)
    const slack = fakeSlack(conversations({ DALICE: [{ ts: tsAt(-30), user: 'UALICE', text }, { ts: tsAt(-20), text: 7 }] }))
    await recoverRound(h.context, { ...h.config, channels: [] }, never(), { since: 0 })
    expect(h.texts()).toEqual([text])
    expect(slack.calls('conversations.history').map(call => call.channel)).toEqual(['DALICE'])
    expect(h.health['slack-history']).toMatchObject({ state: 'ready', detail: expect.stringContaining('1 unreadable messages skipped') })
  })
  it('after an interruption, finds a direct message from someone who had not written lately, or ever', async () => {
    const h = host(), hello = { ts: tsAt(-120), user: 'UALICE', text: 'please fix the login page' }, routes = conversations({ DOLD: [hello], DNEW: [hello], DSILENT: [] })
    const slack = fakeSlack({ ...routes }), listed = () => slack.calls('users.conversations').length
    h.store.set(KV.slack.directs, { DOLD: minutesAgo(60 * 24 * 15) })
    const round = (live = { since: 0 }) => recoverRound(h.context, { ...h.config, channels: [] }, never(), live)
    // The first round marks where to start.
    await round()
    expect([h.texts(), listed()]).toEqual([[], 0])
    h.store.set(KV.slack.quiet, minutesAgo(5))
    slack.routes['conversations.history'] = params => params.channel === 'DNEW' ? { error: 'internal_error' } : routes['conversations.history']!(params)
    await round({ since: Date.now() })
    expect(h.texts()).toEqual([hello.text])
    expect(h.health['slack-history']).toMatchObject({ state: 'error', detail: expect.stringContaining('DNEW') })
    // The one that failed is read again from where it was, without reading the silent ones again.
    slack.routes['conversations.history'] = routes['conversations.history']!
    await round()
    expect([h.texts(), listed()]).toEqual([[hello.text, hello.text], 1])
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.channelId)).toEqual(['DOLD', 'DNEW'])
    expect(Object.keys(h.store.get(KV.slack.directs)!).sort()).toEqual(['DNEW', 'DOLD'])
    expect(h.health['slack-history']).toMatchObject({ state: 'ready' })
  })
  it('takes nothing in that was sent in a followed Thread while the Source was off', async () => {
    const h = host(), root = tsAt(-86_400), key = `slack:CTEAM:${root}`
    h.store.threads.save({ key, ref: { source: 'slack', id: `CTEAM:${root}` }, createdAt: minutesAgo(1000), subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })
    vi.spyOn(h.context.tickets, 'get').mockReturnValue({ state: 'open' } as never)
    h.store.set(KV.slack.seen(key), minutesAgo(900)); since(h, 'CTEAM', 900)
    h.disable()
    fakeSlack(conversations({}))
    const controller = new AbortController(), running = runSlack(h.context, controller.signal)
    await vi.waitFor(() => { expect(h.store.get(KV.slack.off)).toBeDefined() })
    controller.abort(); await running
    expect(h.store.get(KV.slack.history('CTEAM'))).toBeUndefined()
    // Switched off until two minutes ago.
    h.store.set(KV.slack.off, minutesAgo(2))
    h.store.setSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, slack: { enabled: true, config: h.config } } })
    fakeSlack(conversations({ CTEAM: [{ ts: root, user: 'UALICE', text: 'root' }, { ts: tsAt(-3600), thread_ts: root, user: 'UALICE', text: 'delete the old module' }, { ts: tsAt(-60), thread_ts: root, user: 'UALICE', text: 'new' }] }))
    await pollThreads(h.context, never())
    expect(h.texts()).toEqual(['new'])
  })
  it('starts anew in a channel that is received again', async () => {
    const h = host(), slack = fakeSlack(conversations({ CTEAM: [{ ts: tsAt(-86_400), user: 'UALICE', text: '<@UBOT> sent while not received' }], DALICE: [] }))
    h.store.set(KV.slack.directs, { DALICE: minutesAgo(5) })
    since(h, 'CTEAM', 60 * 24 * 30); since(h, 'DALICE', 10)
    const round = (config: Partial<SlackConfig>) => recoverRound(h.context, { ...h.config, ...config }, never(), { since: 0 })
    await round({ channels: [] })
    expect([h.store.get(KV.slack.history('CTEAM')), h.store.get(KV.slack.threads('CTEAM'))]).toEqual([undefined, undefined])
    expect(h.store.get(KV.slack.history('DALICE'))).toBeDefined()
    await round({ directMessages: false })
    expect(h.store.get(KV.slack.history('DALICE'))).toBeUndefined()
    await round({})
    expect([h.texts(), slack.calls('conversations.history').map(call => call.channel).filter(id => id === 'CTEAM')]).toEqual([[], ['CTEAM']])
  })
  it('polls subscribed threads from where they were followed, and keeps a failure on the Thread', async () => {
    const h = host(), root = tsAt(-7200), key = `slack:CTEAM:${root}`
    h.store.threads.save({ key, ref: { source: 'slack', id: `CTEAM:${root}` }, createdAt: minutesAgo(30), subscriptions: ['ticket'], correlated: [], pending: [], meta: {} })
    vi.spyOn(h.context.tickets, 'get').mockReturnValue({ state: 'open' } as never)
    const slack = fakeSlack(conversations({ CTEAM: [{ ts: root, user: 'UALICE', text: 'root' }, { ts: tsAt(-3600), thread_ts: root, user: 'UALICE', text: 'earlier' }, { ts: tsAt(-60), thread_ts: root, user: 'UALICE', text: 'new' }] }))
    await pollThreads(h.context, never())
    expect(h.texts()).toEqual(['new'])
    slack.routes['conversations.replies'] = () => ({ error: 'channel_not_found' })
    await pollThreads(h.context, never())
    expect(JSON.stringify(h.store.threads.get(key))).toContain('channel_not_found')
  })
})

describe('Slack replies', () => {
  const message = (overrides: Partial<OutboundMessage> = {}): OutboundMessage => ({ id: 'reply-1', channel: slackChannel('CTEAM', REPLY, TS), text: 'Done: **fixed**', ...overrides }) as OutboundMessage
  it('posts in the thread as Markdown, once even when Slack\'s answer was lost', async () => {
    const h = host(), thread: Record<string, unknown>[] = [{ ts: TS, thread_ts: TS, user: 'UALICE', text: 'root' }, { ts: REPLY, thread_ts: TS, user: 'UALICE', text: 'please' }]
    const slack = fakeSlack({ ...conversations({ CTEAM: thread }), 'chat.postMessage': params => {
      thread.push({ ts: '1790000200.000300', thread_ts: TS, user: 'UBOT', bot_id: 'BBOT', text: params.markdown_text, metadata: JSON.parse(params.metadata!) as unknown })
      throw new Error('socket hang up')
    } })
    await expect(sendSlack(h, message())).rejects.toThrow('socket hang up')
    expect(await sendSlack(h, message())).toBe('sent')
    expect(slack.calls('chat.postMessage')).toEqual([{ channel: 'CTEAM', thread_ts: TS, markdown_text: 'Done: **fixed**', unfurl_links: 'false',
      metadata: '{"event_type":"dsh_superagent_reply","event_payload":{"id":"reply-1"}}' }])
    expect(slack.calls('conversations.replies')[0]).toMatchObject({ include_all_metadata: 'true', ts: TS })
    slack.routes['chat.postMessage'] = () => ({ ts: '1790000300.000300' })
    expect(await sendSlack(h, message({ id: 'reply-2' }))).toBe('sent')
    expect(slack.calls('chat.postMessage')).toHaveLength(2)
  })
  it('does not take someone else\'s metadata for its own reply', async () => {
    const metadata = { event_type: 'dsh_superagent_reply', event_payload: { id: 'reply-1' } }
    const slack = fakeSlack({ ...conversations({ CTEAM: [{ ts: TS, user: 'UALICE', text: 'root' }, { ts: tsAt(0), thread_ts: TS, user: 'UX', bot_id: 'BX', metadata }] }), 'chat.postMessage': () => ({}) })
    await sendSlack(host(), message())
    expect(slack.calls('chat.postMessage')).toHaveLength(1)
  })
  it('gives up on a conversation that is gone, and retries where a new invitation helps', async () => {
    const h = host(), slack = fakeSlack(conversations({ CTEAM: [{ ts: TS, user: 'UALICE', text: 'root' }] }))
    for (const [error, gone] of [['is_archived', true], ['cannot_reply_to_message', true], ['not_in_channel', false], ['channel_not_found', false], ['internal_error', false]] as const) {
      slack.routes['chat.postMessage'] = () => ({ error })
      if (gone) expect(await sendSlack(h, message())).toBe('gone')
      else await expect(sendSlack(h, message())).rejects.toThrow(error)
    }
    expect(await sendSlack(h, message({ channel: slackChannel('CTEAM', '1700000000.000001') }))).toBe('gone')
    // A limited rate is waited out in the queue, where other replies go on.
    slack.routes['chat.postMessage'] = () => new Response('', { status: 429, headers: { 'retry-after': '30' } })
    expect(await sendSlack(h, message())).toBe('waiting')
    const before = slack.requests.length
    await expect(sendSlack(h, message({ text: 'word '.repeat(200) }))).rejects.toThrow()
    expect(slack.requests).toHaveLength(before)
  })
})

describe('Slack reads', () => {
  const root = { ts: TS, thread_ts: TS, user: 'UALICE', text: 'the root' }, reply = { ts: REPLY, thread_ts: TS, user: 'UBOB', text: 'fix the above' }
  const alone = { ts: '1790000050.000100', user: 'UALICE', text: 'alone' }
  const channel = { CTEAM: [{ ts: '1789999000.000100', user: 'UALICE', text: 'before' }, root, reply, alone, { ts: '1790000400.000100', bot_id: 'BCI', subtype: 'bot_message', text: 'after' }] }
  it('reads a message, its root, its thread and the channel around it', async () => {
    const { commands } = host(), ref = slackRef(triggerOf('CTEAM', reply))!
    fakeSlack(conversations(channel))
    const read = (section: string) => slackRead(commands, ref, `slack/${ref.triggerId}/${section}`, 50)
    expect(await read('message')).toEqual({ status: 'available', message: { id: REPLY, from: 'Name of UBOB (UBOB)', at: '2026-09-21T14:15:00.000Z', text: 'fix the above', reply_to: TS,
      url: `https://acme.slack.com/archives/CTEAM/p1790000100000200?thread_ts=${TS}&cid=CTEAM` } })
    expect((await read('root') as SlackOne).message).toMatchObject({ id: TS, text: 'the root' })
    expect((await read('thread') as SlackView).messages.map(message => message.text)).toEqual(['the root', 'fix the above'])
    const own = slackRef(triggerOf('CTEAM', alone))!
    const around = await slackRead(commands, own, `slack/${own.triggerId}/around`, 50) as SlackView
    expect(around.messages.map(message => message.text)).toEqual(['before', 'the root', 'alone', 'after'])
    expect(around.messages.at(-1)).toMatchObject({ from: 'BCI', bot: true })
    expect(await slackRead(commands, own, `slack/${own.triggerId}/thread`, 50)).toMatchObject({ status: 'no_thread' })
    expect(await slackRead(commands, own, `slack/${own.triggerId}/root`, 50)).toMatchObject({ status: 'no_root' })
    await expect(slackRead(commands, own, `slack/${ref.triggerId}/message`, 50)).rejects.toThrow('source trigger is required')
    await expect(slackRead(commands, own, `slack/${own.triggerId}/message/cursor`, 50)).rejects.toThrow('Use slack/')
  })
  it('gives the messages right after one, in a busy channel too', async () => {
    const { commands } = host(), at = (seconds: number) => `${1790000000 + seconds}.000100`
    const said = (seconds: number, text: string) => ({ ts: at(seconds), user: 'UALICE', text })
    const ref = slackRef(triggerOf('CTEAM', said(0, 'request')))!
    const around = async (rest: object[]) => { fakeSlack(conversations({ CTEAM: [said(0, 'request'), ...rest] as Record<string, unknown>[] })); return (await slackRead(commands, ref, `slack/${ref.triggerId}/around`, 50) as SlackView).messages.map(message => message.text) }
    expect(await around(Array.from({ length: 900 }, (_, index) => said(index + 1, `after ${index + 1}`)))).toEqual(['request', 'after 1', 'after 2', 'after 3', 'after 4', 'after 5'])
    // Few at first, then many: the longer range is read whole as well.
    expect(await around([said(60, 'soon'), ...Array.from({ length: 450 }, (_, index) => said(7200 + index, `later ${index}`))])).toEqual(['request', 'soon', 'later 0', 'later 1', 'later 2', 'later 3'])
  })
  it('pages a thread without repeating its first message', async () => {
    const { commands } = host(), ref = slackRef(triggerOf('CTEAM', reply))!
    const slack = fakeSlack({ ...conversations(channel), 'conversations.replies': ({ cursor }) => cursor ? { has_more: false, messages: [root, reply] }
      : { has_more: true, messages: [root], response_metadata: { next_cursor: 'a/b=' } } })
    const first = await slackRead(commands, ref, `slack/${ref.triggerId}/thread`, 1) as SlackView
    const second = await slackRead(commands, ref, first.next_resource!, 1) as SlackView
    expect([first, second].map(page => page.messages.map(message => message.text))).toEqual([['the root'], ['fix the above']])
    expect([second.next_resource, slack.calls('conversations.replies')[1]!.cursor]).toEqual([null, 'a/b='])
  })
  it('gives assessments the thread, or the channel before a message without one', async () => {
    const { commands, config } = host()
    fakeSlack(conversations(channel))
    const thread = await slackThreadContext.read(commands, triggerOf('CTEAM', reply), 'thread', undefined, config)
    expect(thread.messages.map(message => message.text)).toEqual(['the root', 'fix the above'])
    const parts = await slackThreadContext.read(commands, triggerOf('CTEAM', alone), 'thread', undefined, config)
    expect([parts.status, parts.messages.map(message => message.text)]).toEqual(['chat_neighbours', ['before', 'the root', 'alone']])
  })
})

describe('Slack images', () => {
  const FILE = 'https://files.slack.com/files-pri/T1-F1/shot.png'
  const file = { id: 'F1', name: 'shot.png', mimetype: 'image/png', size: 5, url_private: FILE }
  const saved = { attachmentId: 'a', mediaType: 'image/png', bytes: 5, width: 1, height: 1 }
  const agentWith = (modalities: string[], saveImage = vi.fn().mockResolvedValue(saved)) => {
    const ctx = new Context()
    ctx.reflect.provide('attachments', { saveImage, imageLimits: { maxImageBytes: 100, maxMessageImageBytes: 100 } })
    ctx.reflect.provide('llm', { resolveModelInfo: async () => ({ inputModalities: modalities }) })
    return { saveImage, agent: { ctx, session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, options: {} } as unknown as Agent }
  }
  const message = (files: object[] = [file]) => ({ ts: TS, user: 'UALICE', text: 'look', files })
  const read = (agent: Agent, held: object, text = '![shot.png](F1)', key = 'F1') => slackThreadContext.image!(agent, host().commands, triggerOf('CTEAM', held), { id: TS, text }, key, '/tmp', never())
  it('gives an assessment the image of a message as an attachment', async () => {
    const slack = fakeSlack({ ...conversations({ CTEAM: [message()] }), [FILE]: () => new Response('image', { headers: { 'content-type': 'image/png' } }) })
    const { agent, saveImage } = agentWith(['text', 'image'])
    expect(await read(agent, message())).toEqual({ source_message_id: TS, image_key: 'F1', image: saved })
    expect(saveImage).toHaveBeenCalledWith({ data: Buffer.from('image'), mediaType: 'image/png', name: 'shot.png' })
    expect(slack.requests.at(-1)).toMatchObject({ url: FILE, authorization: `Bearer ${BOT_TOKEN}` })
  })
  it('asks Slack about a shared file that arrives without details', async () => {
    const held = message([{ id: 'F1', file_access: 'check_file_info' }]), { text } = triggerOf('CTEAM', held)
    const slack = fakeSlack({ ...conversations({ CTEAM: [held] }), 'files.info': () => ({ file }), [FILE]: () => new Response('image') })
    expect(slackThreadContext.images!(text)).toEqual(['F1'])
    expect(await read(agentWith(['image']).agent, held, text)).toMatchObject({ image: saved })
    expect(slack.calls('files.info')).toEqual([{ file: 'F1' }])
    slack.routes['files.info'] = () => ({ file: { ...file, mimetype: 'application/pdf' } })
    await expect(read(agentWith(['image']).agent, held, text)).rejects.toThrow('not a supported')
  })
  it('refuses files the message does not hold, other types, large and external files, and models without images', async () => {
    const { agent, saveImage } = agentWith(['image'])
    const holds = (files: object[]) => fakeSlack(conversations({ CTEAM: [message(files)] }))
    let slack = holds([file])
    await expect(read(agent, message(), '![shot.png](F1)', 'F2')).rejects.toThrow('source message')
    await expect(read(agentWith(['text']).agent, message())).rejects.toThrow('does not support image')
    expect(slack.requests).toEqual([])
    // Someone typed the ID of a file from elsewhere.
    await expect(read(agent, message(), '![x](F2)', 'F2')).rejects.toThrow('holds no such file')
    for (const [change, reason] of [[{ mimetype: 'image/svg+xml' }, 'not a supported'], [{ size: 101 }, 'byte limit'], [{ is_external: true, url_private: 'https://drive.example/x.png' }, 'not hosted by Slack']] as const) {
      slack = holds([{ ...file, ...change }])
      await expect(read(agent, message())).rejects.toThrow(reason)
      expect(slack.requests.every(request => request.url.startsWith('https://slack.com/api/'))).toBe(true)
    }
    expect(saveImage).not.toHaveBeenCalled()
    await expect(slackImage(agent, host().commands, 'F1', { id: TS, text: '![x](F1)' }, async () => undefined, never())).rejects.toThrow('holds no such file')
  })
})
