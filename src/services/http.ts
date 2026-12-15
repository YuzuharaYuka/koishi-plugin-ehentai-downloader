/**
 * 站点 HTTP 客户端：
 * - 按站点选择 Cookie，自动识别登录失效与 509；
 * - 页面请求串行 + 最小间隔（避免触发站点限流）；
 * - 图片/原图走流式下载，带闲置超时与体积上限。
 */
import type { Context } from 'koishi'
import * as fs from 'fs'
import * as path from 'path'
import type { Config } from '../config'
import type { Site } from '../types'
import { FORUM_HOST, MAX_IMAGE_BYTES, SITES, USER_AGENT } from '../constants'
import {
  ensureDir,
  extensionFromContentType,
  formatNetworkError,
  getErrorMessage,
  getHttpStatus,
  isAbortError,
  isForumUrl,
  logger,
  removePath,
  sleepAbortable,
} from '../utils'
import { TaskCancelledError } from './task'

export class SiteAuthError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SiteAuthError'
  }
}

export class SiteBannedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SiteBannedError'
  }
}

export class MediaTypeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MediaTypeError'
  }
}

interface LimitedImage {
  buffer: Buffer
  contentType?: string
}

/**
 * 在 ctx.http 的解码阶段读图片，边读边限制体积。这样超限响应不会先完整进入内存。
 * decoder 在 ctx.http 的超时计时器范围内执行，取消/超时仍会中止底层 fetch。
 */
async function readLimitedImage(raw: Response, allowOctetStream: boolean): Promise<LimitedImage> {
  const contentType = raw.headers.get('content-type') ?? undefined
  if (contentType && allowOctetStream && !/^(image|application\/octet-stream)/i.test(contentType)) {
    await raw.body?.cancel().catch(() => undefined)
    throw new MediaTypeError(`返回的不是图片 (Content-Type: ${contentType})`)
  }
  if (contentType && !allowOctetStream && /^text\/html/i.test(contentType)) {
    await raw.body?.cancel().catch(() => undefined)
    throw new SiteAuthError('图片被重定向到登录页，请检查 Cookie 是否有效。')
  }
  if (contentType && !allowOctetStream && !/^image\//i.test(contentType)) {
    await raw.body?.cancel().catch(() => undefined)
    throw new MediaTypeError(`返回的不是图片 (Content-Type: ${contentType})`)
  }

  const contentLength = Number(raw.headers.get('content-length') ?? '') || 0
  if (contentLength > MAX_IMAGE_BYTES) {
    await raw.body?.cancel().catch(() => undefined)
    throw new MediaTypeError('图片体积超过上限')
  }
  if (!raw.body) return { buffer: Buffer.alloc(0), contentType }

  const reader = raw.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > MAX_IMAGE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new MediaTypeError('图片体积超过上限')
      }
      chunks.push(chunk)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    throw error
  }
  return { buffer: Buffer.concat(chunks, total), contentType }
}

export interface RequestOptions {
  signal?: AbortSignal
  referer?: string
  timeoutMs?: number
  /** 页面解析类请求需要排队限速；图片直链不需要 */
  skipRateLimit?: boolean
}

export interface MediaDownloadOptions {
  signal?: AbortSignal
  referer?: string
  timeoutMs?: number
  onProgress?: (received: number, total?: number) => void
}

/** 串行最小间隔限流器：所有页面请求共享一条队列 */
class IntervalLimiter {
  private chain: Promise<void> = Promise.resolve()
  private last = 0

  constructor(private readonly intervalMs: number) {}

  wait(signal?: AbortSignal): Promise<void> {
    const run = async () => {
      const wait = this.last + this.intervalMs - Date.now()
      if (wait > 0) await sleepAbortable(wait, signal)
      this.last = Date.now()
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}

export class EhHttpClient {
  private readonly limiter: IntervalLimiter

  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {
    this.limiter = new IntervalLimiter(config.requestInterval)
  }

  get primarySite(): Site {
    if (this.config.site !== 'auto') return this.config.site
    return this.hasCredentials('exhentai') ? 'exhentai' : 'e-hentai'
  }

  origin(site: Site): string {
    return SITES[site].origin
  }

  /** 该站点的请求是否会带上登录 Cookie（原图与里站都要求登录） */
  canLogin(site: Site): boolean {
    return Boolean(this.cookieFor(site))
  }

  hasCredentials(site: Site): boolean {
    if (site === 'exhentai') {
      return Boolean(this.config.exhentaiMemberId && this.config.exhentaiPassHash)
    }
    if (this.config.ehentaiMemberId && this.config.ehentaiPassHash) return true
    return Boolean(this.config.exhentaiMemberId && this.config.exhentaiPassHash)
  }

  /** 识别 URL 所属站点；H@H 图片主机与 ehgt.org 返回 undefined */
  siteOfUrl(url: string): Site | undefined {
    let host: string
    try {
      host = new URL(url).hostname
    } catch {
      return undefined
    }
    if (host === 'exhentai.org' || host.endsWith('.exhentai.org')) return 'exhentai'
    if (host === 'e-hentai.org' || host.endsWith('.e-hentai.org')) return 'e-hentai'
    return undefined
  }

  private cookieFor(site: Site): string | undefined {
    if (site === 'exhentai') {
      const { exhentaiMemberId: id, exhentaiPassHash: hash, exhentaiIgneous: igneous } = this.config
      if (!id || !hash) return undefined
      const parts = [`ipb_member_id=${id}`, `ipb_pass_hash=${hash}`]
      if (igneous) parts.push(`igneous=${igneous}`)
      return parts.join('; ')
    }
    const id = this.config.ehentaiMemberId || this.config.exhentaiMemberId
    const hash = this.config.ehentaiPassHash || this.config.exhentaiPassHash
    if (!id || !hash) return undefined
    return `ipb_member_id=${id}; ipb_pass_hash=${hash}`
  }

  private headersFor(url: string, referer?: string, accept?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'user-agent': USER_AGENT,
      'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: accept ?? 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    }
    const site = this.siteOfUrl(url) ?? this.siteOfUrl(referer ?? '')
    if (site) {
      const cookie = this.cookieFor(site)
      if (cookie) headers.cookie = cookie
    }
    if (referer) headers.referer = referer
    return headers
  }

  /** 取消优先：外部 signal 已中止时抛出取消原因，而不是被包装成网络错误 */
  private cancelledOr(error: unknown, signal?: AbortSignal): Error {
    if (signal?.aborted) {
      const reason = signal.reason
      if (reason instanceof Error) return reason
      return new TaskCancelledError()
    }
    if (isAbortError(error)) return error instanceof Error ? error : new TaskCancelledError()
    return this.translateError(error)
  }

  private translateError(error: unknown): Error {
    if (error instanceof SiteAuthError || error instanceof SiteBannedError || error instanceof MediaTypeError) return error
    if (isAbortError(error)) return error instanceof Error ? error : new Error('任务已取消')
    const status = getHttpStatus(error)
    if (status === 509) {
      return new SiteBannedError('站点返回 509（请求过多），请稍后重试或降低下载并发。')
    }
    if (status === 403) {
      return new SiteAuthError(`站点返回 403（拒绝访问），请检查 Cookie 是否有效。`)
    }
    return new Error(formatNetworkError(error))
  }

  private assertAccessible(finalUrl: string, html: string): void {
    if (isForumUrl(finalUrl, FORUM_HOST)) {
      throw new SiteAuthError('站点要求登录，请检查账号 Cookie 是否有效。')
    }
    if (!html || !html.trim()) {
      throw new SiteAuthError('站点返回了空页面，请检查账号 Cookie 是否有效。')
    }
  }

  /** 抓取 HTML 页面 */
  async fetchText(url: string, options: RequestOptions = {}): Promise<{ html: string; finalUrl: string }> {
    const timeout = options.timeoutMs ?? this.config.downloadTimeout * 1000
    const startedAt = Date.now()
    if (!options.skipRateLimit) await this.limiter.wait(options.signal)

    let response: { data: string; url?: string }
    try {
      response = await this.ctx.http<string>(url, {
        headers: this.headersFor(url, options.referer),
        responseType: 'text',
        timeout,
        signal: options.signal,
        redirect: 'follow',
      })
    } catch (error) {
      throw this.cancelledOr(error, options.signal)
    }

    const finalUrl = response.url ?? url
    const html = typeof response.data === 'string' ? response.data : ''
    logger.debug(`[请求] ${new URL(url).pathname} ${html.length}B ${Date.now() - startedAt}ms${finalUrl !== url ? ` -> ${finalUrl}` : ''}`)
    this.assertAccessible(finalUrl, html)
    if (/you have been banned|temporarily banned/i.test(html) && html.length < 30000) {
      throw new SiteBannedError('当前 IP 已被站点临时封禁，请稍后重试。')
    }
    return { html, finalUrl }
  }

  /** 抓取二进制内容（缩略图等小文件） */
  async fetchBuffer(url: string, options: RequestOptions = {}): Promise<{ buffer: Buffer; contentType?: string }> {
    const startedAt = Date.now()
    if (!options.skipRateLimit) await this.limiter.wait(options.signal)
    let response: { data: LimitedImage }
    try {
      response = await this.ctx.http<LimitedImage>(url, {
        headers: this.headersFor(url, options.referer, 'image/avif,image/webp,image/png,image/*,*/*;q=0.8'),
        responseType: (raw) => readLimitedImage(raw, true),
        timeout: options.timeoutMs ?? this.config.downloadTimeout * 1000,
        signal: options.signal,
        redirect: 'follow',
      })
    } catch (error) {
      throw this.cancelledOr(error, options.signal)
    }
    const { buffer, contentType } = response.data
    logger.debug(`[请求] ${new URL(url).pathname} ${buffer.length}B ${Date.now() - startedAt}ms`)
    return { buffer, contentType }
  }

  /**
   * 下载图片到文件。
   *
   * 用 ctx.http 的自定义 decoder 立即消费响应体并累计体积：既不会把未消费的
   * body 留给 undici（历史上曾触发暂停解析器断言），也不会在超限时先把整页读进内存。
   */
  async downloadMedia(url: string, destPath: string, options: MediaDownloadOptions = {}): Promise<{ size: number; contentType?: string }> {
    const { signal, referer, onProgress } = options
    if (signal?.aborted) throw new TaskCancelledError()

    const startedAt = Date.now()
    let contentType: string | undefined
    let buffer: Buffer
    try {
      const response = await this.ctx.http<LimitedImage>(url, {
        headers: this.headersFor(url, referer, 'image/avif,image/webp,image/png,image/*,*/*;q=0.8'),
        responseType: (raw) => readLimitedImage(raw, false),
        timeout: options.timeoutMs ?? this.config.downloadTimeout * 1000,
        signal,
        redirect: 'follow',
      })
      contentType = response.data.contentType
      buffer = response.data.buffer
    } catch (error) {
      if (error instanceof MediaTypeError) throw error
      if (error instanceof SiteAuthError) throw error
      if (signal?.aborted || isAbortError(error)) throw this.cancelledOr(error, signal)
      const translated = this.translateError(error)
      logger.debug(`[下载] 媒体下载失败: ${getErrorMessage(translated)}`)
      throw translated
    }

    if (!buffer.length) throw new MediaTypeError('下载到的图片为空')

    try {
      await ensureDir(path.dirname(destPath))
      await fs.promises.writeFile(destPath, buffer)
    } catch (error) {
      await removePath(destPath)
      throw this.translateError(error)
    }
    logger.debug(`[下载] ${new URL(url).pathname} ${buffer.length}B ${Date.now() - startedAt}ms`)
    onProgress?.(buffer.length, buffer.length)
    return { size: buffer.length, contentType }
  }

  /** 探测站点登录状态 */
  async probeLogin(site: Site): Promise<'ok' | 'invalid' | 'no-credentials'> {
    if (!this.cookieFor(site)) return 'no-credentials'
    try {
      const response = await this.ctx.http<string>(`${SITES[site].origin}/`, {
        headers: this.headersFor(`${SITES[site].origin}/`),
        responseType: 'text',
        timeout: this.config.downloadTimeout * 1000,
      })
      const finalUrl = response.url ?? ''
      if (isForumUrl(finalUrl, FORUM_HOST)) return 'invalid'
      if (!response.data || !String(response.data).trim()) return 'invalid'
      return 'ok'
    } catch (error) {
      if (getHttpStatus(error) === 403) return 'invalid'
      throw this.translateError(error)
    }
  }

  /** 重试封装：页面请求固定间隔重试，登录失效与 509 不重试 */
  async withRetry<T>(run: () => Promise<T>, options: { retries: number; delayMs: number; signal?: AbortSignal }): Promise<T> {
    let attempt = 0
    while (true) {
      try {
        return await run()
      } catch (error) {
        if (options.signal?.aborted || isAbortError(error)) throw error
        if (error instanceof SiteAuthError) throw error
        if (error instanceof SiteBannedError && /509/.test(error.message)) throw error
        if (attempt >= options.retries) throw error
        attempt++
        logger.debug(`[重试] 第 ${attempt} 次重试: ${getErrorMessage(error)}`)
        await sleepAbortable(options.delayMs * attempt, options.signal)
      }
    }
  }
}

/** 供上层检查媒体扩展名用 */
export function mediaExtension(contentType: string | undefined, url: string): string {
  if (contentType) {
    const fromType = extensionFromContentType(contentType)
    if (fromType) return fromType
  }
  try {
    const match = /\.([a-z0-9]+)$/i.exec(new URL(url).pathname)
    if (match) return match[1].toLowerCase()
  } catch {
    // 忽略非法 URL
  }
  return 'jpg'
}
