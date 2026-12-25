/**
 * The `slack-bot` command of worker shells: reads Slack as the bot and downloads files. It posts nothing, as the host owns the
 * replies. The shim that starts it (`src/infra/environment.ts`) names the bot's token file as the first argument.
 */
import { realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readToken, slackCall, slackDownload } from './infra/slack-api.ts'

const USAGE = `Usage:
  slack-bot api <method> [key=value ...]    call a reading Slack API method, such as conversations.replies, and print its JSON
  slack-bot download <file-id> <path>       save a file of a message, such as an image, to a new file`
/** Methods that change nothing: `<family>.<verb>` with a reading verb. */
const READS = /^((conversations|users|files|bots|pins|bookmarks|emoji|team|usergroups|reactions|canvases)(\.\w+)*\.(info|list|history|replies|members|get|lookup|conversations)|auth\.test|chat\.getPermalink)$/
const DOWNLOAD_MAX = 100 * 1024 * 1024

export async function main([tokenFile = '', command, ...args]: string[], print: (text: string) => void): Promise<void> {
  if (command === 'api' && args[0]) {
    const [method, ...pairs] = args
    if (!READS.test(method)) throw new Error(`slack-bot only reads Slack: ${method} is not one of its methods. Replies go through the host.`)
    const params = Object.fromEntries(pairs.map(pair => {
      const at = pair.indexOf('=')
      if (at < 1) throw new Error(`Write parameters as key=value\n${USAGE}`)
      return [pair.slice(0, at), pair.slice(at + 1)]
    }))
    if ('token' in params) throw new Error('slack-bot always acts as the bot; it takes no token')
    print(JSON.stringify(await slackCall(await readToken(tokenFile, 'bot'), method, params), null, 2))
  } else if (command === 'download' && args.length === 2) {
    const [id, path] = args as [string, string]
    const token = await readToken(tokenFile, 'bot')
    const { file } = await slackCall(token, 'files.info', { file: id }) as { file?: { url_private?: string; is_external?: boolean; mimetype?: string } }
    if (!file?.url_private || file.is_external) throw new Error('This file is not hosted by Slack, so it is not downloaded')
    const data = await slackDownload(token, file.url_private, DOWNLOAD_MAX, undefined, file.mimetype)
    // `wx` refuses to replace a file that exists.
    await writeFile(resolve(path), data, { flag: 'wx' })
    print(JSON.stringify({ path: resolve(path), bytes: data.byteLength, mimetype: file.mimetype }))
  } else throw new Error(USAGE)
}
// Not every supported Node version has `import.meta.main`; the installed package may be reached through a symlink.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2), text => { process.stdout.write(`${text}\n`) }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
