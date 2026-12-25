/** Reads an image a Slack message carries as an attachment for the assessing Session. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import { imageStore, type AdmissionImage } from './image.ts'
import { slackFiles, SlackFileSchema, type SlackFile, type SlackMessage } from './slack-trigger.ts'

const MEDIA_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] satisfies ImageMediaType[]
/** The file IDs of the images in a message's text, as `slackText` writes them. */
export const slackImageKeys = (text: string): string[] => [...new Set([...text.matchAll(/!\[[^\]]*\]\((F[A-Z0-9]+)\)/g)].map(match => match[1]!))]

const FileInfoSchema = z.looseObject({ file: SlackFileSchema })
export const readFileInfo = async (commands: Commands, id: string): Promise<SlackFile> => (await commands.slack(FileInfoSchema, 'files.info', { file: id })).file
/**
 * Downloads one image. The file must belong to the message as Slack holds it now, not only be named in its text, where anyone
 * could write the ID of a file from elsewhere.
 */
export async function slackImage(agent: Agent, commands: Commands, imageKey: string, message: { id: string; text: string },
  read: () => Promise<SlackMessage | undefined>, signal: AbortSignal): Promise<AdmissionImage> {
  if (!slackImageKeys(message.text).includes(imageKey)) throw new Error('Choose an image key from this source message')
  const images = await imageStore(agent, signal)
  const source = await read()
  const listed = source && slackFiles(source).find(file => file.id === imageKey)
  if (!listed) throw new Error('This message holds no such file')
  const bound = commands.withSignal(signal)
  const file = listed.url_private && listed.file_access !== 'check_file_info' ? listed : await readFileInfo(bound, imageKey)
  if (!file.mimetype || !MEDIA_TYPES.includes(file.mimetype)) throw new Error('The file is not a supported PNG/JPEG/WebP/GIF image')
  if (file.is_external || !file.url_private) throw new Error('This file is not hosted by Slack, so it is not downloaded')
  if ((file.size ?? 0) > images.maxBytes) throw new Error('The image exceeds the deployment byte limit')
  const data = await bound.slackFile(file.url_private, images.maxBytes)
  return { source_message_id: message.id, image_key: imageKey, image: await images.save(data, file.mimetype as ImageMediaType, file.name || imageKey) }
}
