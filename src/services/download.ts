/**
 * 下载编排：取页 → 并发抓图 → 打包。
 * 任何单页失败都不会中断整个任务，失败页码会记录，供“只补下失败页”使用。
 */
import * as path from 'path'
import { randomUUID } from 'crypto'
import type { Config } from '../config'
import { MESSAGES, PROGRESS_LOG_INTERVAL_MS } from '../constants'
import type { DownloadedPage, DownloadOptions, DownloadOutcome, GalleryDetail, GalleryPageEntry } from '../types'
import {
  ensureDir,
  fileSize,
  formatBytes,
  formatDuration,
  getErrorMessage,
  isAbortError,
  logger,
  padPageNumber,
  removePath,
  retryAsync,
  sanitizeFilename,
  truncate,
} from '../utils'
import { buildPdf, buildZip, type PageFile } from './archive'
import type { GalleryService } from './gallery'
import { EhHttpClient, MediaTypeError, SiteAuthError, SiteBannedError } from './http'
import type { ImageService } from './image'
import { TaskCancelledError, type DownloadTask } from './task'

export interface DownloadCallbacks {
  onProgress?: (downloaded: number, total: number, failed: number) => void
  onPackageProgress?: (done: number, total: number) => void
}

export class DownloadManager {
  constructor(
    private readonly config: Config,
    private readonly http: EhHttpClient,
    private readonly galleries: GalleryService,
    private readonly images: ImageService,
  ) {}

  /** 下载目录：按 gid 区分，标题只用于可读性 */
  dirFor(gallery: GalleryDetail): string {
    const slug = truncate(sanitizeFilename(gallery.title, 'gallery'), 60)
    // 每个任务独立目录：不同会话同时下载同一画廊、或旧任务被取消后还没退出时，
    // 都不能共用 pages/ 与输出文件，否则清理时会误删另一个任务的产物。
    // 专用前缀 .ehentai- 让启动清理能严格识别插件目录，避免误删其他内容
    return path.join(this.config.downloadPath, `.ehentai-${gallery.gid}-${slug}-${randomUUID().slice(0, 8)}`)
  }

  /** 消息里展示的文件名（不含扩展名） */
  outputBaseName(gallery: GalleryDetail): string {
    const title = sanitizeFilename(gallery.title, `gallery-${gallery.gid}`)
    return this.config.prependGid ? `${gallery.gid} ${title}` : title
  }

  /** 预估页数与体积，用于下载前提示 */
  plan(gallery: GalleryDetail, options: DownloadOptions): { pages: number; estimateBytes?: number } {
    const pages = options.indexes?.length ?? gallery.pages ?? 0
    if (!gallery.fileSize || !gallery.pages) return { pages }
    const estimateBytes = Math.round((gallery.fileSize * pages) / Math.max(1, gallery.pages))
    return { pages, estimateBytes }
  }

  async download(task: DownloadTask, callbacks: DownloadCallbacks = {}): Promise<DownloadOutcome> {
    const startedAt = Date.now()
    const { gallery, options, signal } = task
    const pages = await this.collectPages(task)
    if (!pages.length) throw new Error(MESSAGES.downloadNoPages)

    const imageDir = path.join(task.dir, 'pages')
    await ensureDir(imageDir)
    let keepImageDir = false
    try {
      logger.debug(`[下载] 画廊 ${gallery.gid}: ${pages.length} 页，${options.format}/${options.quality}，并发 ${Math.min(options.concurrency ?? this.config.downloadConcurrency, pages.length)}`)

      const total = pages.length
      const failed: number[] = []
      const files: PageFile[] = []
      const queue = [...pages]
      let done = 0
      let lastLog = 0
      let fatalError: unknown

      const report = () => {
        callbacks.onProgress?.(done, total, failed.length)
        const now = Date.now()
        if (now - lastLog >= PROGRESS_LOG_INTERVAL_MS || done === total) {
          lastLog = now
          const size = files.reduce((sum, file) => sum + file.size, 0)
          const estimate = gallery.fileSize && task.options.quality === 'original'
            ? ` / 约 ${formatBytes(gallery.fileSize)}`
            : ''
          logger.info(
            `[下载] 画廊 ${gallery.gid}: ${done}/${total} 页${failed.length ? `（失败 ${failed.length} 页）` : ''}，${formatBytes(size)}${estimate}`,
          )
        }
      }

      const worker = async () => {
        while (queue.length) {
          task.throwIfCancelled()
          const entry = queue.shift()
          if (!entry) return
          try {
            // 解析与下载放在同一层重试：失败时先丢掉图片页缓存，重试会重新解析、可能换一台 H@H 主机
            const media = await retryAsync(
              async () => {
                const resolved = await this.images.resolvePage(gallery, entry, signal, task.options.quality)
                // 临时文件名与最终扩展名由 downloadMedia 按实际内容决定，先只算不含扩展名的 destBase
                const destBase = path.join(imageDir, padPageNumber(entry.index, gallery.pages || total))
                return this.http.downloadMedia(resolved.url, destBase, { signal, referer: resolved.referer })
              },
              {
                retries: this.config.downloadRetries,
                delayMs: this.config.retryDelay * 1000,
                signal,
                fatal: (error) => (
                  error instanceof MediaTypeError
                  || error instanceof SiteAuthError
                  || error instanceof SiteBannedError
                ),
                onRetry: (error, attempt) => {
                  this.images.invalidatePage(entry.pageUrl)
                  logger.debug(`[下载] 第 ${entry.index} 页重试 ${attempt}: ${getErrorMessage(error)}`)
                },
              },
            )
            const { path: dest, extension, size } = media
            if (!size) throw new Error('下载结果为空')
            files.push({ index: entry.index, path: dest, extension, size })
            done++
            task.downloaded = done
            report()
          } catch (error) {
            if (isAbortError(error) || error instanceof TaskCancelledError || error instanceof SiteAuthError || error instanceof SiteBannedError) throw error
            failed.push(entry.index)
            logger.warn(`[下载] 第 ${entry.index} 页下载失败: ${getErrorMessage(error)}`)
            report()
          }
        }
      }

      const concurrency = Math.max(1, Math.min(options.concurrency ?? this.config.downloadConcurrency, pages.length))
      await Promise.all(
        Array.from({ length: concurrency }, () =>
          worker().catch((error) => {
            if (!fatalError) fatalError = error
            // 只中止共享 signal 让其他 worker 尽快退出；不要设置 cancelled，
            // 否则 login/509 这类真实致命错误又会被后续 throwIfCancelled 掩盖成“已取消”。
            if (!task.controller.signal.aborted) task.controller.abort(error)
          }),
        ),
      )
      if (task.cancelled) task.throwIfCancelled()
      if (fatalError) throw fatalError
      task.throwIfCancelled()

      if (!files.length) {
        const elapsedMs = Date.now() - startedAt
        return {
          gallery,
          options,
          imageFiles: [],
          failedIndexes: failed.sort((a, b) => a - b),
          total,
          successCount: 0,
          elapsedMs,
        }
      }
      files.sort((a, b) => a.index - b.index)

      let filePath: string | undefined
      let partialDir: string | undefined
      const skippedIndexes = new Set<number>()
      if (options.format === 'img') {
        partialDir = imageDir
        keepImageDir = true
      } else {
        const extension = options.format === 'pdf' ? 'pdf' : 'zip'
        const outPath = path.join(task.dir, `${this.outputBaseName(gallery)}.${extension}`)
        logger.info(`[打包] 画廊 ${gallery.gid}: 生成 ${extension.toUpperCase()}（${files.length} 页）`)
        if (options.format === 'pdf') {
          const packaged = await buildPdf(files, outPath, {
            password: options.password,
            signal,
            maxEdge: this.config.imageCompression.maxEdge,
            compression: this.config.imageCompression,
            onProgress: (count, totalPages) => callbacks.onPackageProgress?.(count, totalPages),
          })
          for (const index of packaged.skippedIndexes) skippedIndexes.add(index)
        } else {
          await buildZip(files, outPath, {
            password: options.password,
            signal,
            onProgress: (count, totalPages) => callbacks.onPackageProgress?.(count, totalPages),
          })
        }
        filePath = outPath
        await removePath(imageDir)
      }
      // PDF 解码失败/不支持的页会被跳过：并入 failed（不重复加入），并扣减成功页数
      for (const index of skippedIndexes) {
        if (!failed.includes(index)) failed.push(index)
      }
      if (skippedIndexes.size) {
        const skippedList = [...skippedIndexes].sort((a, b) => a - b)
        logger.warn(`[打包] 画廊 ${gallery.gid}: ${skippedList.length} 页无法写入 PDF，已跳过，页码: ${skippedList.join(', ')}`)
      }
      const successCount = files.length - [...skippedIndexes].filter((index) => files.some((file) => file.index === index)).length

      const imageFiles: DownloadedPage[] = []
      if (partialDir) {
        for (const file of files) {
          imageFiles.push({ index: file.index, path: file.path, extension: file.extension, size: await fileSize(file.path) })
        }
      }

      const elapsedMs = Date.now() - startedAt
      const outputSize = filePath ? await fileSize(filePath) : 0
      logger.info(
        `[下载] 画廊 ${gallery.gid} 完成: ${successCount}/${total} 页, 失败 ${failed.length} 页, 耗时 ${formatDuration(elapsedMs)}`
          + `${outputSize ? `, 输出 ${formatBytes(outputSize)}` : ''}`,
      )

      return {
        gallery,
        options,
        filePath,
        imageFiles,
        failedIndexes: failed.sort((a, b) => a - b),
        total,
        successCount,
        partialDir,
        elapsedMs,
      }
    } finally {
      if (!keepImageDir) await removePath(imageDir)
    }
  }

  /** 取得需要下载的页；支持页码范围（-r） */
  private async collectPages(task: DownloadTask): Promise<GalleryPageEntry[]> {
    const { gallery, options, signal } = task
    const indexes = options.indexes?.length ? [...new Set(options.indexes)].sort((a, b) => a - b) : undefined
    if (indexes && this.config.maxPages > 0 && indexes.length > this.config.maxPages) {
      throw new Error(MESSAGES.tooManySelectedPages)
    }
    const needed = indexes ? Math.max(...indexes) : gallery.pages || this.config.maxPages
    const list = await this.galleries.getPages(gallery, needed || this.config.maxPages, signal)
    if (!list.entries.length) throw new Error(MESSAGES.downloadNoPages)
    const selected = indexes ? list.entries.filter((entry) => indexes.includes(entry.index)) : list.entries
    if (this.config.maxPages > 0 && selected.length > this.config.maxPages) {
      throw new Error(MESSAGES.tooManySelectedPages)
    }
    if (indexes) {
      const missing = indexes.filter((index) => !selected.some((entry) => entry.index === index))
      if (missing.length) {
        logger.warn(`[下载] 画廊 ${gallery.gid} 缺少页码: ${missing.join(', ')}`)
      }
    }
    return selected
  }

}
