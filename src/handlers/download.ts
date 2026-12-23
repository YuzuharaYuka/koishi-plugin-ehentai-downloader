/**
 * 下载指令：解析画廊、创建任务、发送结果。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { h, type Session } from 'koishi'
import type { Config } from '../config'
import { BUFFER_WARN_SIZE, FORWARD_BATCH_DELAY_MS, FORWARD_BATCH_MAX_BYTES, FORWARD_BATCH_SIZE, MESSAGES, QUALITY_ALIASES } from '../constants'
import type { EhPlugin } from '../plugin'
import { GalleryExpungedError, GalleryNotFoundError, GalleryUnsupportedError } from '../services/gallery'
import { SiteAuthError } from '../services/http'
import { canvasAvailable, type Image } from '../services/canvas'
import { decodeImage, releaseImage } from '../services/image-codec'
import type { DownloadedPage, DownloadOptions, DownloadOutcome, GalleryDetail, ImageQuality } from '../types'
import {
  formatBytes,
  formatNetworkError,
  getErrorMessage,
  isAbortError,
  logger,
  lookupOwn,
  removePath,
} from '../utils'
import {
  delay,
  formatFailedPages,
  formatOutcomeSummary,
  formatPasswordLine,
  gallerySiteLabel,
  parsePageRange,
  promptAnswer,
  quote,
  renderGalleryInfo,
  resolveOutputFormat,
  sendResult,
  sessionKey,
  supportsForward,
} from './common'

export interface DownloadFlags {
  pdf?: boolean
  zip?: boolean
  image?: boolean
  key?: string
  noPassword?: boolean
  pages?: string
  quality?: string
}

const YES_INPUT = /^(y|yes|下载|下|好|是)$/i
const REFRESH_INPUT = /^(f|换|换一个|下一个|next)$/i
const NO_INPUT = /^(n|no|退出|取消|结束|quit|exit)$/i

function imageMime(extension: string): string {
  switch (extension.toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

export function normalizeQuality(input: string | undefined): ImageQuality | undefined {
  if (!input) return undefined
  const value = lookupOwn(QUALITY_ALIASES, input.trim().toLowerCase())
  return value === 'original' || value === 'resized' ? value : undefined
}

function isBusinessMessage(error: unknown): string | undefined {
  const message = getErrorMessage(error)
  const known = Object.values(MESSAGES) as string[]
  return known.includes(message) ? message : undefined
}

async function resolveGallery(session: Session, plugin: EhPlugin, input: string): Promise<GalleryDetail | undefined> {
  try {
    return await plugin.galleries.resolve(input)
  } catch (error) {
    if (error instanceof GalleryNotFoundError) {
      await session.send(MESSAGES.galleryNotFound)
      return undefined
    }
    if (error instanceof GalleryExpungedError) {
      await session.send(MESSAGES.galleryExpunged)
      return undefined
    }
    if (error instanceof GalleryUnsupportedError) {
      await session.send(MESSAGES.mpvOnly)
      return undefined
    }
    if (error instanceof SiteAuthError) {
      await session.send(MESSAGES.galleryLoginRequired)
      return undefined
    }
    logger.warn(`[下载] 解析画廊失败: ${getErrorMessage(error)}`)
    await session.send(`解析画廊失败：${formatNetworkError(error)}。请检查输入后重试。`)
    return undefined
  }
}

/**
 * 支持直接回 `eh.download 3`：把菜单序号换成上次列表里的画廊链接。
 * 不是纯数字、或列表已过期时原样返回，交给正常解析流程。
 */
function resolveListingInput(session: Session, plugin: EhPlugin, input: string): string {
  const trimmed = input.trim()
  if (!/^\d{1,2}$/.test(trimmed)) return input
  const item = plugin.listings.pick(sessionKey(session), Number.parseInt(trimmed, 10))
  return item ? item.url : input
}

export async function handleDownload(session: Session, plugin: EhPlugin, input: string, flags: DownloadFlags = {}): Promise<void> {
  if (!plugin.ensureReady()) {
    await session.send(MESSAGES.notInitialized)
    return
  }
  const config = plugin.config
  const format = resolveOutputFormat(config, flags)
  if (format === 'pdf' && !canvasAvailable()) {
    await session.send('生成 PDF 需要 @napi-rs/canvas，但当前加载失败。在 Koishi 项目目录执行 yarn install 后重启；也可以先用 -z 输出 ZIP。')
    return
  }
  const target = resolveListingInput(session, plugin, input)
  await session.send(quote(session) + MESSAGES.resolvingGallery)

  const gallery = await resolveGallery(session, plugin, target)
  if (!gallery) return

  const explicitQuality = normalizeQuality(flags.quality)
  if (flags.quality?.trim() && !explicitQuality) {
    await session.send('无效的图片质量，可用值：original、resized。')
    return
  }
  const quality = explicitQuality ?? config.imageQuality
  const passwordInFlags = flags.key?.trim() || undefined
  const password = flags.noPassword ? undefined : passwordInFlags ?? (config.defaultPassword || undefined)

  const range = parsePageRange(flags.pages, gallery.pages ?? 0)
  if (range.error) {
    await session.send(range.error)
    return
  }

  const options = {
    format,
    quality,
    concurrency: config.downloadConcurrency,
    password,
    indexes: range.indexes,
  }

  const selectedCount = range.indexes?.length ?? gallery.pages ?? 0
  if (config.maxPages > 0 && selectedCount > config.maxPages) {
    await session.send(range.indexes ? MESSAGES.tooManySelectedPages : MESSAGES.tooManyPages)
    return
  }

  await executeDownload(session, plugin, gallery, options)
}

/** 创建/复用任务并执行下载，供下载与重试指令共用 */
export async function executeDownload(
  session: Session,
  plugin: EhPlugin,
  gallery: GalleryDetail,
  options: DownloadOptions,
): Promise<void> {
  const scope = sessionKey(session)
  const dir = plugin.downloads.dirFor(gallery)
  const task = plugin.tasks.start(scope, gallery, options, dir)

  try {
    const outcome = await plugin.downloads.download(task, {
      // 逐页进度由 DownloadManager 写日志（含已下载体积），这里不再重复播报
      onPackageProgress: (done, total) => {
        if (done === total) logger.debug(`[下载] 画廊 ${gallery.gid}: 打包完成 ${done}/${total}`)
      },
    })
    task.throwIfCancelled()
    const previous = plugin.tasks.peekFailed(scope)
    let pending = previous?.gallery.gid === gallery.gid ? [...previous.indexes] : []
    if (options.indexes?.length) {
      const attempted = new Set(options.indexes)
      pending = pending.filter((index) => !attempted.has(index))
    } else {
      // 本次是整本下载：旧记录的页面都已被重新尝试，不再保留旧失败页。
      pending = []
    }
    const mergedFailures = [...new Set([...pending, ...outcome.failedIndexes])].sort((a, b) => a - b)
    if (mergedFailures.length) {
      plugin.tasks.setFailed(scope, { gallery, options, dir, indexes: mergedFailures })
    } else {
      plugin.tasks.clearFailed(scope, gallery.gid)
    }
    if (outcome.successCount === 0) {
      const failedSummary = outcome.failedIndexes.length
        ? `（失败页码: ${formatFailedPages(outcome.failedIndexes)}，发送 eh.retry 可只补下这些页）`
        : ''
      await session.send(`${MESSAGES.downloadNoPages}${failedSummary}`)
      return
    }
    await deliverOutcome(session, plugin.config, outcome, task.signal)
  } catch (error) {
    await removePath(task.dir)
    const cancelled = error instanceof Error && (error.name === 'TaskCancelledError' || isAbortError(error))
    if (cancelled) {
      await session.send(MESSAGES.downloadCancelled)
    } else {
      const business = isBusinessMessage(error)
      logger.warn(`[下载] 画廊 ${gallery.gid} 失败: ${getErrorMessage(error)}`)
      if (business) {
        await session.send(business)
      } else {
        await session.send(`下载失败：${formatNetworkError(error)}。请稍后重试。`)
      }
    }
  } finally {
    plugin.tasks.finish(task.key, task)
    // 发送失败时会刻意保留文件供用户手动取用，此时目录非空，rmdir 会失败并被忽略。
    await fs.rmdir(task.dir).catch(() => undefined)
  }
}

async function deliverOutcome(session: Session, config: Config, outcome: DownloadOutcome, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const { gallery } = outcome
  const summary = formatOutcomeSummary(outcome.successCount, outcome.elapsedMs)
  const site = gallerySiteLabel(gallery)

  if (outcome.options.format === 'img') {
    const caption = `${summary}（${site ? `${site}·` : ''}${gallery.title}）`
    try {
      await session.send(caption)
      signal?.throwIfAborted()
      await sendImages(session, config, outcome.imageFiles, signal)
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('任务已取消')
      logger.warn(`[发送] 逐张图片发送失败: ${getErrorMessage(error)}`)
      await session.send(MESSAGES.imageSendFailed).catch(() => undefined)
    } finally {
      // 无论发送成功与否都清理，避免失败时把整本 pages 留在磁盘上
      if (outcome.partialDir) await removePath(outcome.partialDir)
    }
  } else if (outcome.filePath) {
    const filePath = outcome.filePath
    const filename = path.basename(filePath)
    const retainedHint = `${MESSAGES.fileSendFailed} ${filePath}。文件过大时可能是协议端的单帧上限导致，可以调小 imageCompression 的尺寸后重试。`
    try {
      const sizeBytes = await fs.stat(filePath).then((stat) => stat.size).catch(() => 0)
      const size = sizeBytes ? formatBytes(sizeBytes) : undefined
      await session.send(`${summary}${size ? ` · ${size}` : ''}${formatPasswordLine(outcome.options.password)}`)
      signal?.throwIfAborted()

      const asBuffer = config.fileSendMethod === 'buffer'
      if (asBuffer && sizeBytes > BUFFER_WARN_SIZE) {
        logger.warn(`[发送] ${filename} ${formatBytes(sizeBytes)} 超过 ${formatBytes(BUFFER_WARN_SIZE)}，部分协议端可能因单帧上限断连`)
      }

      signal?.throwIfAborted()
      await session.send(asBuffer
        ? h.file(await fs.readFile(filePath), filename.endsWith('.pdf') ? 'application/pdf' : 'application/zip', { title: filename })
        : h.file(pathToFileURL(filePath).href, { title: filename }))
      signal?.throwIfAborted()
    } catch (error) {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('任务已取消')
      if (error instanceof Error && (error.name === 'TaskCancelledError' || isAbortError(error))) throw error
      logger.warn(`[发送] ${filename} 失败: ${getErrorMessage(error)}`)
      // 摘要/文件发送失败时保留文件，best-effort 告知用户路径；提示发送失败也不能再冒泡触发删除
      await session.send(retainedHint).catch(() => undefined)
      return
    }
    await removePath(filePath)
  }

  signal?.throwIfAborted()
  if (outcome.failedIndexes.length) {
    await session.send(`有 ${outcome.failedIndexes.length} 页下载失败，页码为: ${formatFailedPages(outcome.failedIndexes)}。发送 eh.retry 可只补下这几页。`)
  }
}

export async function sendImages(session: Session, config: Config, files: DownloadedPage[], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const sorted = [...files].sort((a, b) => a.index - b.index)
  const forward = config.imageSendMode === 'forward'
    || (config.imageSendMode === 'auto' && supportsForward(session) && sorted.length > 1)

  if (forward) {
    let nodes: ReturnType<typeof h.image>[] = []
    let batchBytes = 0
    let sentAny = false
    const flush = async (): Promise<boolean> => {
      if (!nodes.length) return true
      signal?.throwIfAborted()
      const batch = nodes
      nodes = []
      batchBytes = 0
      if (sentAny) {
        await delay(FORWARD_BATCH_DELAY_MS)
        signal?.throwIfAborted()
      }
      sentAny = true
      try {
        await session.send(h('message', { forward: true }, batch))
        return true
      } catch (error) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('任务已取消')
        logger.warn(`[下载] 合并转发失败: ${getErrorMessage(error)}`)
        await session.send(MESSAGES.imageSendFailed)
        return false
      } finally {
        // 发送后立即释放对图片 Buffer 的引用，避免整批继续留在内存里
        batch.length = 0
      }
    }

    for (const file of sorted) {
      signal?.throwIfAborted()
      const currentSize = file.size > 0
        ? file.size
        : await fs.stat(file.path).then((stat) => stat.size).catch(() => 0)
      if (nodes.length > 0
        && (nodes.length >= FORWARD_BATCH_SIZE || batchBytes + currentSize > FORWARD_BATCH_MAX_BYTES)) {
        if (!(await flush())) return
      }
      signal?.throwIfAborted()
      // 逐张顺序读取，避免每批 20 张同时 readFile 造成内存峰值
      const buffer = await fs.readFile(file.path)
      signal?.throwIfAborted()
      // 实际读到的字节数若与此前估算不符，已有节点时会超限则先发送当前批，当前文件另起一批
      if (nodes.length > 0 && batchBytes + buffer.length > FORWARD_BATCH_MAX_BYTES) {
        if (!(await flush())) return
      }
      nodes.push(h.image(buffer, imageMime(file.extension)))
      batchBytes += buffer.length
    }
    if (nodes.length) {
      signal?.throwIfAborted()
      const ok = await flush()
      if (!ok) return
    }
    return
  }

  for (const file of sorted) {
    signal?.throwIfAborted()
    const buffer = await fs.readFile(file.path)
    signal?.throwIfAborted()
    await session.send(h.image(buffer, imageMime(file.extension)))
    if (config.imageSendDelay > 0) await delay(config.imageSendDelay * 1000)
  }
}

/** 展示单个画廊的信息（eh.info） */
export async function handleGalleryInfo(session: Session, plugin: EhPlugin, input: string): Promise<void> {
  if (!plugin.ensureReady()) {
    await session.send(MESSAGES.notInitialized)
    return
  }
  await session.send(quote(session) + MESSAGES.resolvingGallery)
  const gallery = await resolveGallery(session, plugin, input)
  if (!gallery) return

  const cardSent = await sendGalleryCard(session, plugin, gallery)
  if (!cardSent) await session.send('回复 [Y] 下载 · [N] 取消')
  const answer = await promptAnswer(session, plugin.config.promptTimeout * 1000)
  if (!answer) {
    await session.send(MESSAGES.promptTimeout)
    return
  }
  const text = answer.trim()
  if (YES_INPUT.test(text)) {
    await session.execute(`eh.download ${gallery.gid}`)
    return
  }
  if (NO_INPUT.test(text)) {
    await session.send(MESSAGES.downloadCancelled)
    return
  }
  await session.send(MESSAGES.promptInvalid)
}

/**
 * 发送画廊详情：card 样式出图，其他样式退化成文本。
 * 返回是否真的发出了图片卡片，调用方据此决定是否补一条文字按键提示。
 */
async function sendGalleryCard(
  session: Session,
  plugin: EhPlugin,
  gallery: GalleryDetail,
  options: { showRefreshOption?: boolean } = {},
): Promise<boolean> {
  const showRefreshOption = options.showRefreshOption ?? false
  if (plugin.config.menuStyle === 'card') {
    let cover: Image | undefined
    if (gallery.thumbUrl) {
      const jpeg = await plugin.images.thumbnailJpeg(gallery.thumbUrl)
      if (jpeg) cover = await decodeImage(jpeg)
    }
    const rendered = await plugin.menu
      .renderGallery(gallery, cover, plugin.config.showTags, showRefreshOption)
      .catch((error) => {
        logger.warn(`[信息] 卡片渲染失败: ${getErrorMessage(error)}`)
        return undefined
      })
      .finally(() => releaseImage(cover))
    if (rendered) {
      await session.send(h.image(rendered.buffer, 'image/jpeg'))
      return true
    }
  }

  await sendResult(session, [renderGalleryInfo(gallery, { showTags: plugin.config.showTags })], false)
  return false
}

/** 随机抽一个画廊，回 Y 直接下载、F 换一个 */
export async function handleRandom(session: Session, plugin: EhPlugin): Promise<void> {
  if (!plugin.ensureReady()) {
    await session.send(MESSAGES.notInitialized)
    return
  }
  await session.send(quote(session) + '正在随机选取画廊…')
  while (true) {
    let gallery: GalleryDetail
    try {
      gallery = await plugin.galleries.random()
    } catch (error) {
      logger.warn(`[随机] 失败: ${getErrorMessage(error)}`)
      await session.send(`随机画廊获取失败：${formatNetworkError(error)}。`)
      return
    }
    const cardSent = await sendGalleryCard(session, plugin, gallery, { showRefreshOption: true })
    if (!cardSent) await session.send('回复 [Y] 下载 · [F] 换一个 · [N] 取消')
    const answer = await promptAnswer(session, plugin.config.promptTimeout * 1000)
    if (!answer) {
      await session.send(MESSAGES.promptTimeout)
      return
    }
    const text = answer.trim()
    if (YES_INPUT.test(text)) {
      await session.execute(`eh.download ${gallery.gid}`)
      return
    }
    if (REFRESH_INPUT.test(text)) {
      await session.send(quote(session) + '正在随机选取画廊…')
      continue
    }
    await session.send('已取消。')
    return
  }
}
