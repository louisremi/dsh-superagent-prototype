import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveSlackBot, type KnownSlackBot } from '../src/deployment.ts'
import { readToken, SlackError, slackCall, slackDownload } from '../src/infra/slack-api.ts'
import { main } from '../src/slack-bot.ts'
import { APP_TOKEN, BOT_TOKEN, fakeSlack, slackBot } from './fixtures/slack.ts'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
const FILE = 'https://files.slack.com/files-pri/T1-F1/shot.png'

describe('Slack API client', () => {
  it('sends the token in a header to slack.com only, and gives Slack\'s error code', async () => {
    const slack = fakeSlack({ 'chat.postMessage': () => ({ ts: '1.2' }), 'users.info': () => ({ error: 'missing_scope', needed: 'users:read' }) })
    expect(await slackCall(BOT_TOKEN, 'chat.postMessage', { channel: 'C1', skipped: undefined, unfurl_links: false, metadata: { event_type: 'x' } })).toMatchObject({ ts: '1.2' })
    expect(slack.requests).toEqual([{ url: 'https://slack.com/api/chat.postMessage', method: 'chat.postMessage', authorization: `Bearer ${BOT_TOKEN}`,
      params: { channel: 'C1', unfurl_links: 'false', metadata: '{"event_type":"x"}' } }])
    const error = await slackCall(BOT_TOKEN, 'users.info').catch((caught: unknown) => caught) as SlackError
    expect([error.code, error.message]).toEqual(['missing_scope', 'Slack users.info failed: missing_scope (needs the scope users:read)'])
    await expect(slackCall(BOT_TOKEN, '../evil')).rejects.toThrow('Not a Slack API method')
    expect(slack.requests).toHaveLength(2)
  })
  it('waits as long as Slack asks, and gives up on a long wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    let limited = 1
    const slack = fakeSlack({ 'auth.test': () => limited-- > 0 ? new Response('', { status: 429, headers: { 'retry-after': '0' } }) : {} })
    expect(await slackCall(BOT_TOKEN, 'auth.test')).toEqual({ ok: true })
    expect(slack.requests).toHaveLength(2)
    slack.routes['auth.test'] = () => new Response('', { status: 429, headers: { 'retry-after': '600' } })
    await expect(slackCall(BOT_TOKEN, 'auth.test')).rejects.toMatchObject({ code: 'ratelimited' })
    slack.routes['auth.test'] = () => new Response('', { status: 429, headers: { 'retry-after': '1' } })
    const before = slack.requests.length
    await expect(slackCall(BOT_TOKEN, 'auth.test', {}, undefined, false)).rejects.toMatchObject({ code: 'ratelimited' })
    expect(slack.requests).toHaveLength(before + 1)
  })
  it('downloads only what Slack hosts, up to the limit, and follows no redirect', async () => {
    const slack = fakeSlack({ [FILE]: () => new Response('image', { headers: { 'content-type': 'image/png' } }) })
    expect((await slackDownload(BOT_TOKEN, FILE, 5)).toString()).toBe('image')
    await expect(slackDownload(BOT_TOKEN, FILE, 4)).rejects.toThrow('exceeds the limit of 4 bytes')
    for (const url of ['https://evil.example/shot.png', 'http://files.slack.com/shot.png', 'https://files.slack.com.evil.example/x', 'https://files.slack.com:8443/x']) {
      await expect(slackDownload(BOT_TOKEN, url, 100)).rejects.toThrow('not hosted by Slack')
    }
    expect(slack.requests.map(request => request.url)).toEqual([FILE, FILE])
    slack.routes[FILE] = () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })
    await expect(slackDownload(BOT_TOKEN, FILE, 100)).rejects.toThrow('files:read')
    slack.routes[FILE] = () => new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    await expect(slackDownload(BOT_TOKEN, FILE, 100)).rejects.toThrow('files:read')
    expect(slack.requests).toHaveLength(4)
    // A file that is HTML itself.
    expect((await slackDownload(BOT_TOKEN, FILE, 100, undefined, 'text/html')).toString()).toContain('Sign in')
  })
  it('refuses a token of another kind without showing it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'slack-token-')), 'token')
    writeFileSync(file, 'xoxp-1-user-secret')
    const error = await readToken(file, 'bot').catch((caught: unknown) => String(caught))
    expect(error).toContain(file)
    expect(error).not.toContain('user-secret')
  })
})

describe('Slack setup', () => {
  const identity = { url: 'https://acme.slack.com/', user: 'superagent', user_id: 'UBOT', team_id: 'T1', bot_id: 'BBOT' }
  it('reads the bot behind both tokens, or none when no file is set', async () => {
    const slack = fakeSlack({ 'auth.test': () => identity, 'apps.connections.open': () => ({ url: 'wss://wss-primary.slack.com/link' }) })
    const { botTokenFile, appTokenFile } = slackBot()
    expect(await resolveSlackBot({})).toBeUndefined()
    const bot = await resolveSlackBot({ botTokenFile, appTokenFile, channels: [] })
    expect(bot).toEqual({ botTokenFile, appTokenFile, userId: 'UBOT', botId: 'BBOT', name: 'superagent', teamId: 'T1', url: 'https://acme.slack.com/' })
    expect(slack.requests.map(({ method, authorization }) => [method, authorization])).toEqual([['auth.test', `Bearer ${BOT_TOKEN}`], ['apps.connections.open', `Bearer ${APP_TOKEN}`]])
    // What the deployment holds reaches prompts, the API and logs.
    expect(JSON.stringify(bot)).not.toContain('secret')
  })
  it('names what it cannot use, and refuses a user token before it calls Slack', async () => {
    const slack = fakeSlack({ 'auth.test': () => identity, 'apps.connections.open': () => ({ error: 'not_allowed_token_type' }) })
    const files = slackBot()
    const refuses = (code: string, settings: object) => expect(resolveSlackBot(settings)).rejects.toMatchObject({ place: 'slack', code })
    await refuses('slackTokenUnset', { botTokenFile: files.botTokenFile })
    await refuses('slackTokenUnreadable', { ...files, appTokenFile: '/nonexistent/token' })
    await refuses('slackTokenUnreadable', { botTokenFile: files.appTokenFile, appTokenFile: files.botTokenFile })
    const user = join(mkdtempSync(join(tmpdir(), 'slack-token-')), 'user'); writeFileSync(user, 'xoxp-1-user-secret')
    await refuses('slackTokenUnreadable', { ...files, botTokenFile: user })
    expect(slack.requests).toEqual([])
    await refuses('slackSocketFailed', files)
    slack.routes['auth.test'] = () => ({ ...identity, bot_id: undefined })
    await refuses('slackNotBot', files)
    slack.routes['auth.test'] = () => ({ error: 'invalid_auth' })
    await refuses('slackAuthFailed', files)
  })
  it('goes on with the bot it knows while Slack cannot be reached, and never with one of another token', async () => {
    const down = () => new Response('', { status: 503 })
    const slack = fakeSlack({ 'auth.test': () => identity, 'apps.connections.open': down })
    const files = slackBot(), { botTokenFile, appTokenFile } = files
    let bot: KnownSlackBot | undefined
    const known = { get: () => bot, set: (value: KnownSlackBot) => { bot = value } }
    const resolve = () => resolveSlackBot({ botTokenFile, appTokenFile }, undefined, known)
    const found = await resolve()
    expect(found).toMatchObject({ userId: 'UBOT', botId: 'BBOT' })
    expect(JSON.stringify(bot)).not.toContain('secret')
    slack.routes['auth.test'] = down
    expect(await resolve()).toEqual(found)
    slack.routes['auth.test'] = () => { throw new TypeError('fetch failed') }
    expect(await resolve()).toEqual(found)
    // Slack's own refusal is final, whatever was known.
    slack.routes['auth.test'] = () => ({ error: 'token_revoked' })
    await expect(resolve()).rejects.toMatchObject({ code: 'slackAuthFailed' })
    slack.routes['auth.test'] = down
    writeFileSync(botTokenFile, 'xoxb-2-another-secret')
    await expect(resolve()).rejects.toMatchObject({ place: 'slack', code: 'slackUnreachable' })
  })
})

describe('slack-bot', () => {
  const run = async (...args: string[]) => { const out: string[] = []; await main([slackBot().botTokenFile, ...args], text => { out.push(text) }); return JSON.parse(out.join('')) as unknown }
  it('calls reading methods and refuses the others', async () => {
    const slack = fakeSlack({ 'conversations.replies': () => ({ messages: [] }) })
    expect(await run('api', 'conversations.replies', 'channel=C1', 'ts=1.2')).toEqual({ ok: true, messages: [] })
    expect(slack.calls('conversations.replies')).toEqual([{ channel: 'C1', ts: '1.2' }])
    for (const method of ['chat.postMessage', 'files.delete', 'conversations.kick', 'users.profile.set', 'admin.users.list', 'reactions.add', 'chat.delete']) {
      await expect(run('api', method)).rejects.toThrow('only reads Slack')
    }
    await expect(run('api', 'users.list', 'token=xoxp-1')).rejects.toThrow('takes no token')
    await expect(run('post')).rejects.toThrow('Usage')
    expect(slack.requests).toHaveLength(1)
  })
  it('downloads a file to a new path and replaces none', async () => {
    const slack = fakeSlack({ 'files.info': () => ({ file: { url_private: FILE, mimetype: 'image/png' } }), [FILE]: () => new Response('image') })
    const path = join(mkdtempSync(join(tmpdir(), 'slack-file-')), 'shot.png')
    expect(await run('download', 'F1', path)).toEqual({ path, bytes: 5, mimetype: 'image/png' })
    await expect(run('download', 'F1', path)).rejects.toThrow('EEXIST')
    expect(readFileSync(path, 'utf8')).toBe('image')
    slack.routes['files.info'] = () => ({ file: { url_private: FILE, mimetype: 'text/html' } })
    slack.routes[FILE] = () => new Response('<p>report</p>', { headers: { 'content-type': 'text/html' } })
    expect(await run('download', 'F1', `${path}.html`)).toMatchObject({ bytes: 13 })
    slack.routes['files.info'] = () => ({ file: { url_private: 'https://drive.example/x', is_external: true } })
    await expect(run('download', 'F1', `${path}-2`)).rejects.toThrow('not hosted by Slack')
  })
})
