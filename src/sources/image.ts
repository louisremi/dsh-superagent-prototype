/** Commits a downloaded message image as a model-visible attachment of the assessing Session; shared by the chat Sources. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'

export interface AdmissionImage {
  source_message_id: string
  image_key: string
  image: ImageAttachmentRef
}
export interface ImageStore {
  /** Largest image the deployment accepts, in bytes. */
  readonly maxBytes: number
  save(data: Buffer, mediaType: ImageMediaType, name: string): Promise<ImageAttachmentRef>
}
/** Checks, before anything is downloaded, that the Session stores attachments and that its current model reads images. */
export async function imageStore(agent: Agent, signal: AbortSignal): Promise<ImageStore> {
  const attachments = agent.ctx.get('attachments')
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')
  const route = agent.session.requestHeader()?.config
  const provider = route?.provider ?? agent.options.provider
  const model = route?.model ?? agent.options.model
  const llm = agent.ctx.get('llm')
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
  const info = await llm.resolveModelInfo(provider, model, signal)
  if (!info.inputModalities?.includes('image')) throw new Error(`Model ${model} does not support image input; the image has not been inspected`)
  signal.throwIfAborted()
  return {
    maxBytes: Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes),
    async save(data, mediaType, name) {
      signal.throwIfAborted()
      const image = await attachments.saveImage({ data, mediaType, name })
      signal.throwIfAborted()
      return image
    },
  }
}
