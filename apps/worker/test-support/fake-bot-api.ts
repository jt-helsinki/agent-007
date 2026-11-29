// A local fake of the Telegram Bot API (node:http on 127.0.0.1) for tests (task C01). NO test ever talks to the real api.telegram.org and
// none uses a real token: the token is a made-up string that only has to match the path. Supports getMe, getUpdates (long poll with
// redelivery until an offset confirms), sendMessage, getFile and the file download endpoint, with scriptable failures per method.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export const FAKE_TOKEN = '123456789:AAFAKEfakeFAKEfakeFAKEfakeFAKEfake1'

export type Step = {
  status?: number
  body?: unknown
  headers?: Record<string, string>
  delayMs?: number
  /** Never answer (until the client goes away). */
  hang?: boolean
  /** Close the socket without a response. */
  drop?: boolean
  /** Raw body for downloads. */
  raw?: Buffer
  /** For downloads: send these chunks with a pause between them, then stop without finishing when `stall` is set. */
  stall?: boolean
}
export type FakeFile = { path: string; bytes: Buffer; declaredSize?: number | null }

export class FakeBotApi {
  readonly token: string
  server!: Server
  url = ''
  readonly updates: Array<Record<string, unknown>> = []
  readonly getUpdatesRequests: Array<{ offset?: number; timeout?: number; allowed_updates?: unknown; limit?: number }> = []
  readonly sent: Array<Record<string, unknown>> = []
  readonly calls: Array<{ method: string; path: string }> = []
  readonly files = new Map<string, FakeFile>()
  readonly script = new Map<string, Step[]>()
  downloadHits = 0
  private nextMessageId = 500
  /** Upper bound of one long poll in ms (the real value is the client's `timeout`; tests keep it short unless they test shutdown). */
  holdCapMs = 150
  openLongPolls = 0

  constructor(token = FAKE_TOKEN) {
    this.token = token
  }

  static async start(token?: string): Promise<FakeBotApi> {
    const fake = new FakeBotApi(token)
    fake.server = createServer((req, res) => void fake.handle(req, res))
    await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve))
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
    return fake
  }
  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  /** The next calls of `method` answer with these steps, in order. */
  plan(method: string, ...steps: Step[]): void {
    this.script.set(method, [...(this.script.get(method) ?? []), ...steps])
  }
  push(...updates: Array<Record<string, unknown>>): void {
    this.updates.push(...updates)
  }
  addFile(fileId: string, file: FakeFile): void {
    this.files.set(fileId, file)
  }
  /** A private text/photo message update from `userId`. */
  static message(updateId: number, userId: number, content: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { update_id: updateId, message: { message_id: updateId * 10, date: 1_700_000_000, chat: { id: userId, type: 'private' }, from: { id: userId, is_bot: false, first_name: 'T' }, ...content, ...extra } }
  }

  /** Task C09: a private `video` message update (file_id, declared size, mime); `caption` and the album id go in `extra` like for photos. */
  static videoMessage(updateId: number, userId: number, video: { fileId: string; fileUniqueId?: string; size?: number; mime?: string | null; duration?: number }, content: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> {
    const { fileId, fileUniqueId, size, mime, duration } = video
    return FakeBotApi.message(updateId, userId, {
      video: { file_id: fileId, file_unique_id: fileUniqueId ?? `U-${fileId}`, width: 320, height: 240, duration: duration ?? 3, ...(size === undefined ? {} : { file_size: size }), ...(mime === null ? {} : { mime_type: mime ?? 'video/mp4' }) },
      ...content,
    }, extra)
  }
  /** Task C09: registers a downloadable video (served by getFile and the file endpoint like any file). */
  addVideo(fileId: string, bytes: Buffer, over: Partial<FakeFile> = {}): void {
    this.addFile(fileId, { path: `videos/${fileId}.mp4`, bytes, ...over })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x')
    let aborted = false
    res.on('close', () => (aborted = true))
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    let body: Record<string, any> = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      // keep {}
    }
    const file = /^\/file\/bot([^/]+)\/(.+)$/.exec(url.pathname)
    const api = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname)
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(JSON.stringify(payload))
    }
    const play = async (key: string): Promise<boolean> => {
      const step = this.script.get(key)?.shift()
      if (!step) return false
      if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs))
      if (step.drop) return void res.socket?.destroy(), true
      if (step.hang) return await new Promise<boolean>((resolve) => res.on('close', () => resolve(true)))
      if (step.raw !== undefined) {
        res.writeHead(step.status ?? 200, step.headers ?? {})
        if (step.stall) res.write(step.raw)
        else res.end(step.raw)
        return true
      }
      send(step.status ?? 200, step.body ?? { ok: true, result: true }, step.headers)
      return true
    }

    if (file) {
      this.calls.push({ method: 'download', path: 'file' })
      this.downloadHits++
      if (file[1] !== this.token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      if (await play('download')) return
      const entry = [...this.files.values()].find((f) => f.path === file[2])
      if (!entry) return send(404, { ok: false, error_code: 404, description: 'Not Found' })
      res.writeHead(200, { 'content-length': String(entry.bytes.length) })
      return void res.end(entry.bytes)
    }
    if (!api) return send(404, { ok: false, error_code: 404, description: 'Not Found' })
    const [, token, method] = api
    this.calls.push({ method: method!, path: 'api' })
    if (token !== this.token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' })
    if (await play(method!)) return

    switch (method) {
      case 'getMe':
        return send(200, { ok: true, result: { id: Number(this.token.split(':')[0]), is_bot: true, username: 'fake_shop_bot' } })
      case 'getUpdates': {
        this.getUpdatesRequests.push({ offset: body.offset, timeout: body.timeout, allowed_updates: body.allowed_updates, limit: body.limit })
        const offset = typeof body.offset === 'number' ? body.offset : 0
        // Telegram forgets updates below the offset the client confirms.
        for (let i = this.updates.length - 1; i >= 0; i--) if ((this.updates[i]!.update_id as number) < offset) this.updates.splice(i, 1)
        const hold = Math.min(this.holdCapMs, Number(body.timeout ?? 0) * 1000)
        const deadline = Date.now() + hold
        this.openLongPolls++
        try {
          while (this.updates.length === 0 && Date.now() < deadline && !aborted) await new Promise((r) => setTimeout(r, 10))
        } finally {
          this.openLongPolls--
        }
        if (aborted) return
        return send(200, { ok: true, result: this.updates.slice(0, typeof body.limit === 'number' ? body.limit : 100) })
      }
      case 'sendMessage': {
        this.sent.push(body)
        return send(200, { ok: true, result: { message_id: this.nextMessageId++, chat: { id: body.chat_id }, date: 1_700_000_000, text: body.text } })
      }
      case 'getFile': {
        const entry = this.files.get(String(body.file_id))
        if (!entry) return send(400, { ok: false, error_code: 400, description: 'Bad Request: wrong file_id or the file is temporarily unavailable' })
        const size = entry.declaredSize === undefined ? entry.bytes.length : entry.declaredSize
        return send(200, { ok: true, result: { file_id: body.file_id, file_unique_id: 'u', ...(size === null ? {} : { file_size: size }), file_path: entry.path } })
      }
      default:
        return send(404, { ok: false, error_code: 404, description: 'Not Found' })
    }
  }
}
