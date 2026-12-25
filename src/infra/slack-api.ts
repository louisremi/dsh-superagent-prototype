/** Slack Web API client over `fetch`: reads tokens from files on each use and sends them only to Slack's own hosts. */
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const TIMEOUT_MS = 90_000
/** Longest wait Slack may ask for before a rate-limited call fails, and how often one call waits. */
const MAX_WAIT_S = 60, MAX_WAITS = 3
const TOKENS = {
  bot: { pattern: /^(xoxe\.)?xoxb-[\w-]+$/, name: 'bot token (xoxb-…)' },
  app: { pattern: /^xapp-[\w-]+$/, name: 'app-level token (xapp-…)' },
} as const

/** A call Slack refused, with Slack's error code (such as `channel_not_found`) or the HTTP status. */
export class SlackError extends Error {
  constructor(method: string, readonly code: string, needed?: string) {
    super(`Slack ${method} failed: ${code}${needed ? ` (needs the scope ${needed})` : ''}`)
  }
}
/** Whether a failed call may succeed later: Slack was not reached, was busy, or failed on its side. Slack's other codes are final. */
export const slackOutage = (error: unknown): boolean => !(error instanceof SlackError)
  || /^HTTP 5\d\d$|^(ratelimited|internal_error|fatal_error|service_unavailable|request_timeout)$/.test(error.code)
/**
 * Reads a token file. Refuses a token of another kind, such as a user token (`xoxp-…`), which would act as that person.
 * @throws an error that names the file and never its content.
 */
export async function readToken(file: string, kind: keyof typeof TOKENS): Promise<string> {
  const token = (await readFile(file, 'utf8')).trim()
  if (!TOKENS[kind].pattern.test(token)) throw new Error(`${file} does not hold a Slack ${TOKENS[kind].name}`)
  return token
}
const encoded = (value: unknown): string => typeof value === 'object' ? JSON.stringify(value) : String(value)
/**
 * Calls a Web API method and returns its answer, waiting as long as Slack asks when it limits the rate unless `wait` is false.
 * @throws SlackError with Slack's code when the answer is not `ok`.
 */
export async function slackCall(token: string, method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, wait = true): Promise<unknown> {
  if (!/^[a-zA-Z]+(\.[a-zA-Z]+)+$/.test(method)) throw new Error('Not a Slack API method name')
  const body = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined).map(([name, value]) => [name, encoded(value)])).toString()
  for (let waits = 0; ; waits++) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS)
    const response = await fetch(`https://slack.com/api/${method}`, { method: 'POST', body, redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after') ?? 1)
      if (!wait || waits >= MAX_WAITS || !(seconds <= MAX_WAIT_S)) throw new SlackError(method, 'ratelimited')
      await delay(seconds * 1000, undefined, signal ? { signal } : {})
      continue
    }
    if (!response.ok) throw new SlackError(method, `HTTP ${response.status}`)
    const answer = await response.json() as { ok?: boolean; error?: string; needed?: string }
    if (answer.ok !== true) throw new SlackError(method, answer.error ?? 'unknown_error', answer.needed)
    return answer
  }
}
/**
 * Downloads a file Slack hosts, up to `maxBytes`. A remote file's `url_private` may point to any host, so a URL outside
 * files.slack.com is refused before the token is attached, and redirects are not followed. An HTML answer is Slack's sign-in page,
 * unless `mimetype`, as `files.info` gives it, says that the file is HTML itself.
 */
export async function slackDownload(token: string, url: string, maxBytes: number, signal?: AbortSignal, mimetype?: string | null): Promise<Buffer> {
  const { protocol, host } = new URL(url)
  if (protocol !== 'https:' || host !== 'files.slack.com') throw new Error('This file is not hosted by Slack, so it is not downloaded')
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const response = await fetch(url, { redirect: 'manual', headers: { authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  const refused = async (reason: string): Promise<never> => { await response.body?.cancel(); throw new Error(reason) }
  // Slack answers a token that may not read files with its sign-in page, or a redirect to it.
  const signIn = (response.status >= 300 && response.status < 400) || (mimetype !== 'text/html' && (response.headers.get('content-type') ?? '').startsWith('text/html'))
  if (signIn) return refused('Slack did not return the file; the bot needs the scope files:read')
  if (!response.ok || !response.body) return refused(`Slack file download failed: HTTP ${response.status}`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    // Leaving the loop cancels the rest of the download.
    if (size > maxBytes) throw new Error(`The file exceeds the limit of ${maxBytes} bytes`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
