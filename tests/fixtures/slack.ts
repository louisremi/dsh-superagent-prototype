/** A stand-in for Slack: the Web API behind `fetch`, and the Socket Mode server behind `WebSocket`. */
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import type { SlackBot } from '../../src/deployment.ts'

export const BOT_TOKEN = 'xoxb-1-bot-secret', APP_TOKEN = 'xapp-1-app-secret'
export const slackBot = (): SlackBot => {
  const dir = mkdtempSync(join(tmpdir(), 'slack-tokens-'))
  const botTokenFile = join(dir, 'bot'), appTokenFile = join(dir, 'app')
  writeFileSync(botTokenFile, `${BOT_TOKEN}\n`); writeFileSync(appTokenFile, APP_TOKEN)
  return { botTokenFile, appTokenFile, userId: 'UBOT', botId: 'BBOT', name: 'superagent', teamId: 'T1', url: 'https://acme.slack.com/' }
}
/** A Slack `ts` some seconds from now. */
export const tsAt = (seconds: number): string => (Date.now() / 1000 + seconds).toFixed(6)

type Params = Record<string, string>
export interface SlackRequest { url: string; method: string; params: Params; authorization: string | null }
/** An answer: the JSON of an `ok` call, `{error}` for a refusal, or a whole Response. */
export type SlackRoute = (params: Params) => object | Response | Promise<object | Response>
export function fakeSlack(routes: Record<string, SlackRoute> = {}) {
  const requests: SlackRequest[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(input), method = url.pathname.replace('/api/', '')
    const params = Object.fromEntries(new URLSearchParams(typeof init.body === 'string' ? init.body : ''))
    requests.push({ url: input, method, params, authorization: new Headers(init.headers).get('authorization') })
    init.signal?.throwIfAborted()
    const route = routes[url.host === 'slack.com' ? method : input]
    if (!route) throw new Error(`Unexpected request: ${input}`)
    const answer = await route(params)
    return answer instanceof Response ? answer : Response.json({ ok: !('error' in answer), ...answer })
  }))
  return { requests, routes, calls: (method: string): Params[] => requests.filter(request => request.method === method).map(request => request.params) }
}
export type FakeSlack = ReturnType<typeof fakeSlack>
/** Messages of a channel by `ts`, answered as Slack's history (newest first) and replies (oldest first, first message always). */
export function conversations(channels: Record<string, Record<string, unknown>[]>): Record<string, SlackRoute> {
  const within = (params: Params) => ({ ts }: Record<string, unknown>) => {
    const at = Number(ts), inclusive = params.inclusive === 'true'
    return (!params.oldest || at > Number(params.oldest) || (inclusive && at === Number(params.oldest)))
      && (!params.latest || at < Number(params.latest) || (inclusive && at === Number(params.latest)))
  }
  return {
    'conversations.history': params => {
      const found = (channels[params.channel!] ?? []).filter(message => !message.thread_ts || message.thread_ts === message.ts).filter(within(params)).reverse()
      const from = Number(params.cursor ?? 0), end = from + Number(params.limit)
      return { messages: found.slice(from, end), has_more: end < found.length, ...end < found.length ? { response_metadata: { next_cursor: String(end) } } : {} }
    },
    'conversations.replies': params => {
      const thread = (channels[params.channel!] ?? []).filter(message => message.ts === params.ts || message.thread_ts === params.ts)
      return thread.length ? { has_more: false, messages: thread.filter(message => message.ts === params.ts || within(params)(message)) } : { error: 'thread_not_found' }
    },
    'users.info': ({ user }) => ({ user: { id: user, name: user!.toLowerCase(), team_id: 'T1', profile: { display_name: `Name of ${user}` } } }),
    'users.conversations': ({ types }) => ({ channels: types === 'im' ? Object.keys(channels).filter(id => id.startsWith('D')).map(id => ({ id })) : [{ id: 'CTEAM', name: 'team' }] }),
  }
}
/** The sockets opened since the last call, each driven by the test. */
export class FakeSocket extends EventTarget {
  static opened: FakeSocket[] = []
  readyState = 1
  readonly sent: string[] = []
  constructor(readonly url: string) { super(); FakeSocket.opened.push(this) }
  send(data: string): void { this.sent.push(data) }
  close(): void { this.readyState = 3 }
  frame(value: unknown): void { this.dispatchEvent(new MessageEvent('message', { data: typeof value === 'string' ? value : JSON.stringify(value) })) }
  message(id: string, event: Record<string, unknown>): void {
    this.frame({ type: 'events_api', envelope_id: id, payload: { event: { type: 'message', ...event } } })
  }
  get acknowledged(): string[] { return this.sent.map(data => (JSON.parse(data) as { envelope_id: string }).envelope_id) }
}
