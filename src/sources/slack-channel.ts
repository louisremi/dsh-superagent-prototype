/** Slack outbound channel: posts replies in the thread of the message they answer. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { SlackError } from '../infra/slack-api.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { slackPages } from './slack-read.ts'
import { ownMessage, slackPermalink, slackTriggerId } from './slack-trigger.ts'

const EVENT_TYPE = 'dsh_superagent_reply'
const MetadataSchema = z.looseObject({ event_type: z.literal(EVENT_TYPE), event_payload: z.looseObject({ id: z.string() }) })
/**
 * Slack's codes for a conversation that takes no reply any more. A bot removed from a channel (`not_in_channel`, or
 * `channel_not_found` for a private one) is not among them: once it is invited again, the retry goes through.
 */
const GONE: ReadonlySet<string> = new Set(['thread_not_found', 'message_not_found', 'cannot_reply_to_message', 'is_archived', 'restricted_action_thread_locked'])

/**
 * Posts a reply once. Slack keeps no idempotency key, so the reply carries its ID as metadata, and the thread is searched for
 * it first: an earlier attempt may have posted it and lost the answer.
 */
export async function sendSlack(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone' | 'waiting'> {
  // Replies of all Sources go out one at a time, so a limited rate is waited out in the queue and not here.
  const commands = host.commands.withoutWaiting()
  const { channelId, ts, threadTs } = message.channel.address
  if (!channelId || !ts) throw new Error('Missing Slack reply target')
  const text = checkedImText(message.text), root = threadTs ?? ts
  const bot = commands.deployment.slack
  if (!bot) throw new Error('The Slack Source has no working bot')
  try {
    const thread = await slackPages(commands, 'conversations.replies', { channel: channelId, ts: root, oldest: ts, include_all_metadata: true })
    const posted = thread.some(item => ownMessage(item, bot) && MetadataSchema.safeParse(item.metadata).data?.event_payload.id === message.id)
    if (posted) return 'sent'
    await commands.slack(z.unknown(), 'chat.postMessage', { channel: channelId, thread_ts: root, markdown_text: text, unfurl_links: false,
      metadata: { event_type: EVENT_TYPE, event_payload: { id: message.id } } })
    return 'sent'
  } catch (error) {
    if (error instanceof SlackError && GONE.has(error.code)) return 'gone'
    if (error instanceof SlackError && error.code === 'ratelimited') return 'waiting'
    throw error
  }
}
export const slackLink = ({ channelId = '', ts = '', threadTs }: Record<string, string>, links: ChannelLinks): ChannelLink => ({
  url: links.slack && channelId && ts ? slackPermalink(links.slack.url, channelId, ts, threadTs) : '', label: { zh: 'Slack 消息', en: 'Slack message' },
  ...channelId && ts ? { triggerId: slackTriggerId(channelId, ts) } : {},
})
