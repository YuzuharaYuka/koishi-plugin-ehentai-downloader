/**
 * 输出打包：PDF 与 ZIP。
 * 依赖都在调用时才加载，缺失时给出可读错误而不是让插件启动失败。
 */
import * as fs from 'fs'
import { PDF_EMBEDDABLE_EXTENSIONS, PDF_JPEG_QUALITY, PDF_MAX_EDGE } from '../constants'
import { fileSize, getErrorMessage, logger, removePath } from '../utils'
import { IMAGE_PROCESS_CONCURRENCY, decodeImage, encodeJpeg, releaseImage } from './image-codec'

export interface PageFile {
  index: number
  path: string
  extension: string
  size: number
}

export interface CompressionOptions {
  enabled: boolean
  /** JPEG 质量 */
  quality: number
  /** 小于该体积（KB）的 JPEG 不再压缩 */
  threshold: number
}

export interface PackageOptions {
  password?: string
  /** 用于取消打包；取消后调用方负责清理已生成文件 */
  signal?: AbortSignal
  /** PDF 内页长边上限，0 或省略表示不缩放 */
  maxEdge?: number
  compression?: CompressionOptions
  onProgress?: (done: number, total: number) => void
}

export interface PackageResult {
  pages: number
  size: number
  /** 因解码失败或格式不受支持被跳过的 page.index */
  skippedIndexes: number[]
}

interface PdfReady {
  buffer: Buffer
  width: number
  height: number
}

const STREAM_CLOSE_TIMEOUT_MS = 2000

function abortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error('任务已取消')
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal)
}

/** 让 Promise 与 abort 信号竞速；settle 后清理监听，原 Promise 的 rejection 也要消费 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(abortError(signal))
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      promise.catch(() => undefined)
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

/** 销毁输出流并等待 close，最多等待有限时间，避免异常流让清理永远挂起 */
function destroyOutputStream(output: fs.WriteStream, timeoutMs = STREAM_CLOSE_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      output.off('close', finish)
      resolve()
    }
    output.once('close', finish)
    timer = setTimeout(finish, timeoutMs)
    try {
      output.destroy()
    } catch {
      finish()
      return
    }
    if (output.closed) finish()
  })
}

/** 等待流 settle（包含 rejection），超时后放弃等待，防止 cancel 清理卡死 */
async function waitForClose(promise: Promise<unknown>, timeoutMs = STREAM_CLOSE_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 读取 PNG / JPEG 的尺寸（不解码像素） */
function readImageSize(buffer: Buffer, extension: string): { width: number, height: number } | undefined {
  const ext = extension.toLowerCase()
  if (ext === 'png') {
    if (buffer.length < 24) return undefined
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
  }
  if (ext === 'jpg' || ext === 'jpeg') {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset++
        continue
      }
      const marker = buffer[offset + 1]
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
      }
      const length = buffer.readUInt16BE(offset + 2)
      if (length <= 0) break
      offset += 2 + length
    }
  }
  return undefined
}

/**
 * PDF 只接受 jpeg / png：已在格式内的直接嵌入，其余格式（webp / gif / bmp）转 JPEG。
 * 尺寸超过 PDF_MAX_EDGE 的页会顺带缩放，避免个别超大图把文件撑大。
 */
async function preparePdfPage(page: PageFile, maxEdge: number, compression: CompressionOptions): Promise<PdfReady | undefined> {
  const source = await fs.promises.readFile(page.path)
  const ext = page.extension.toLowerCase()
  const size = readImageSize(source, ext)
  const oversized = maxEdge > 0 && Boolean(size) && Math.max(size!.width, size!.height) > maxEdge
  if (ext === 'jpg' || ext === 'jpeg') {
    // 已经够小的 JPEG 直接嵌入，避免无意义的重新编码
    const small = !compression.enabled || page.size <= compression.threshold * 1024
    if (size && small && !oversized) return { buffer: source, ...size }
    if (!size && !compression.enabled) return { buffer: source, width: 1, height: 1 }
  }
  const image = await decodeImage(source)
  if (!image) {
    // 解不出来就按原文件塞进去，交给 pdfkit 判断
    if (PDF_EMBEDDABLE_EXTENSIONS.has(ext)) {
      const size = readImageSize(source, ext)
      if (size) return { buffer: source, ...size }
    }
    logger.warn(`[PDF] 第 ${page.index} 页格式不受支持，已跳过。`)
    return undefined
  }
  try {
    // PNG 直接塞进 PDF 会被展开成原始像素再压缩，体积通常比源文件还大；统一转 JPEG
    const quality = compression.enabled ? compression.quality : PDF_JPEG_QUALITY
    let encoded = await encodeJpeg(image, quality, maxEdge > 0 ? maxEdge : undefined)
    if (encoded.buffer.length > source.length && quality > 70) {
      const lighter = await encodeJpeg(image, 70, maxEdge > 0 ? maxEdge : undefined)
      if (lighter.buffer.length < encoded.buffer.length) encoded = lighter
    }
    return encoded
  } finally {
    releaseImage(image)
  }
}

export async function buildPdf(pages: PageFile[], outPath: string, options: PackageOptions = {}): Promise<PackageResult> {
  const maxEdge = options.maxEdge ?? PDF_MAX_EDGE
  const compression: CompressionOptions = options.compression ?? { enabled: true, quality: PDF_JPEG_QUALITY, threshold: 0 }
  const { default: PDFDocument } = await import('pdfkit')
  const doc = new PDFDocument({
    autoFirstPage: false,
    userPassword: options.password,
    ownerPassword: options.password,
  })
  const output = fs.createWriteStream(outPath)
  let docError: Error | undefined
  let rejectFailure!: (error: Error) => void
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject })
  failure.catch(() => undefined)
  const onDocError = (error: unknown) => {
    if (docError) return
    docError = error instanceof Error ? error : new Error(getErrorMessage(error))
    rejectFailure(docError)
  }
  doc.on('error', onDocError)
  const finished = new Promise<void>((resolve, reject) => {
    output.on('finish', () => resolve())
    output.on('error', (error) => {
      reject(error)
      rejectFailure(error instanceof Error ? error : new Error(getErrorMessage(error)))
    })
  })
  // 流可能在真正 await 前就报错；提前挂 handler，避免未处理拒绝打断进程。
  finished.catch(() => undefined)
  doc.pipe(output)

  // 预读若干页后按顺序写入：解码与编码在等待上一页写入时已经并行完成
  const concurrency = Math.max(1, Math.min(IMAGE_PROCESS_CONCURRENCY, pages.length))
  const inflight: Promise<{ ok: true; value: PdfReady | undefined; index: number } | { ok: false; error: unknown; index: number }>[] = []
  const skippedIndexes: number[] = []
  let cursor = 0
  const fill = () => {
    while (inflight.length < concurrency && cursor < pages.length) {
      const page = pages[cursor++]
      // 每个预取 Promise 必须立即挂上 rejection handler；否则后面某一页先失败时，
      // 还在等待前页的 Promise 会成为 unhandledRejection，可能直接带走 Node 进程。
      const promise = preparePdfPage(page, maxEdge, compression).then(
        (value) => ({ ok: true as const, value, index: page.index }),
        (error) => ({ ok: false as const, error, index: page.index }),
      )
      inflight.push(promise)
    }
  }
  fill()

  let written = 0
  let processed = 0
  try {
    while (inflight.length) {
      throwIfAborted(options.signal)
      if (docError) throw docError
      const result = await raceWithAbort(inflight.shift()!, options.signal)
      if (!result.ok) throw result.error
      const ready = result.value
      if (ready) {
        const scale = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(ready.width, ready.height)) : 1
        const width = Math.round(ready.width * scale)
        const height = Math.round(ready.height * scale)
        doc.addPage({ size: [width, height], margin: 0 })
        doc.image(ready.buffer, 0, 0, { width, height })
        written++
      } else {
        skippedIndexes.push(result.index)
      }
      processed++
      options.onProgress?.(processed, pages.length)
      fill()
    }
    if (!written) throw new Error('没有可写入 PDF 的页面')
    throwIfAborted(options.signal)
    doc.end()
    // finalize/finished 与 abort 竞速；文档/输出流错误也一起纳入
    await raceWithAbort(Promise.race([finished, failure]), options.signal)
    if (docError) throw docError
    throwIfAborted(options.signal)
  } catch (error) {
    try {
      ;(doc as unknown as { destroy?: () => void }).destroy?.()
    } catch {
      // 忽略销毁时的二次异常
    }
    await destroyOutputStream(output)
    await removePath(outPath)
    if (options.signal?.aborted) throw abortError(options.signal)
    throw new Error(`生成 PDF 失败: ${getErrorMessage(error)}`)
  }

  return { pages: written, size: await fileSize(outPath), skippedIndexes }
}

export async function buildZip(pages: PageFile[], outPath: string, options: PackageOptions = {}): Promise<PackageResult> {
  const archiverModule = (await import('archiver')) as unknown as {
    default: {
      (format: string, archiveOptions?: Record<string, unknown>): {
        pipe<T extends NodeJS.WritableStream>(destination: T): T
        file(filepath: string, data?: Record<string, unknown>): void
        finalize(): Promise<void>
        abort?: () => void
        on(event: 'error' | 'warning', listener: (error: Error) => void): void
        on(event: 'close', listener: () => void): void
      }
      registerFormat(format: string, module: unknown): void
      isRegisteredFormat(format: string): boolean
    }
  }
  const archiver = archiverModule.default
  const format = options.password ? 'zip-encrypted' : 'zip'
  const archiveOptions: Record<string, unknown> = { zlib: { level: 0 } }

  if (options.password) {
    try {
      const encrypted = (await import('archiver-zip-encrypted')) as unknown as { default: unknown }
      if (!archiver.isRegisteredFormat('zip-encrypted')) {
        archiver.registerFormat('zip-encrypted', encrypted.default)
      }
    } catch (error) {
      throw new Error(`加密 ZIP 需要 archiver-zip-encrypted，当前环境不可用: ${getErrorMessage(error)}`)
    }
    archiveOptions.encryptionMethod = 'aes256'
    archiveOptions.password = options.password
  }

  const zip = archiver(format, archiveOptions)
  const output = fs.createWriteStream(outPath)
  const finished = new Promise<void>((resolve, reject) => {
    output.on('close', () => resolve())
    output.on('error', reject)
    zip.on('error', reject)
    zip.on('warning', (warning) => logger.debug(`[ZIP] ${warning.message}`))
  })
  finished.catch(() => undefined)
  zip.pipe(output)

  const width = Math.max(3, String(pages.length).length)
  try {
    for (const [position, page] of pages.entries()) {
      throwIfAborted(options.signal)
      zip.file(page.path, { name: `${String(page.index).padStart(width, '0')}.${page.extension}` })
      options.onProgress?.(position + 1, pages.length)
    }
    throwIfAborted(options.signal)
    const finalized = zip.finalize()
    // finalize + finished 一起与 abort 竞速，取消后立即进入清理
    await raceWithAbort(Promise.all([finalized, finished]).then(() => undefined), options.signal)
    throwIfAborted(options.signal)
  } catch (error) {
    try {
      zip.abort?.()
    } catch {
      // 忽略 abort 时的二次异常
    }
    try {
      output.destroy()
    } catch {
      // 忽略 destroy 时的二次异常
    }
    await waitForClose(finished)
    await removePath(outPath)
    if (options.signal?.aborted) throw abortError(options.signal)
    throw new Error(`生成 ZIP 失败: ${getErrorMessage(error)}`)
  }

  return { pages: pages.length, size: await fileSize(outPath), skippedIndexes: [] }
}
