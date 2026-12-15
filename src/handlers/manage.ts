/**
 * 任务管理：取消与失败重试。
 */
import type { Session } from 'koishi'
import { MESSAGES, SITES } from '../constants'
import type { EhPlugin } from '../plugin'
import { logger, formatNetworkError, getErrorMessage } from '../utils'
import { formatFailedPages, quote, sessionKey } from './common'
import { executeDownload } from './download'
import { GalleryNotFoundError, GalleryExpungedError, GalleryUnsupportedError } from '../services/gallery'
import { SiteAuthError } from '../services/http'

export async function handleCancel(session: Session, plugin: EhPlugin): Promise<void> {
  const cancelled = plugin.tasks.cancelScope(sessionKey(session))
  if (!cancelled.length) {
    await session.send(MESSAGES.noActiveTask)
    return
  }
  if (cancelled.length === 1) {
    const task = cancelled[0]
    const seconds = Math.round((Date.now() - task.startedAt) / 1000)
    await session.send(`${MESSAGES.cancelRequested}（画廊 ${task.gallery.gid}，已进行 ${seconds}s）`)
    return
  }
  const list = cancelled.map((task) => task.gallery.gid).join('、')
  await session.send(`正在取消 ${cancelled.length} 个下载：画廊 ${list}…`)
}

export async function handleRetry(session: Session, plugin: EhPlugin): Promise<void> {
  if (!plugin.ensureReady()) {
    await session.send(MESSAGES.notInitialized)
    return
  }
  const key = sessionKey(session)
  // 先查看不消费：解析画廊或重试启动失败时记录仍然保留，用户可以直接再试。
  const record = plugin.tasks.peekFailed(key)
  if (!record || !record.indexes.length) {
    await session.send(MESSAGES.noFailedTask)
    return
  }
  const pages = formatFailedPages(record.indexes)
  await session.send(quote(session) + `正在重试画廊 ${record.gallery.gid} 的 ${record.indexes.length} 页（页码 ${pages}）…`)

  try {
    const origin = SITES[record.gallery.site].origin
    const revalidated = await plugin.galleries.resolve(`${origin}/g/${record.gallery.gid}/${record.gallery.token}/`)
    await executeDownload(session, plugin, revalidated, {
      ...record.options,
      // 与 NH 对齐：失败页统一以图片补发，避免生成只含失败页的 PDF/ZIP
      format: 'img',
      password: undefined,
      indexes: record.indexes,
    })
  } catch (error) {
    if (error instanceof GalleryNotFoundError || error instanceof GalleryExpungedError) {
      await session.send(MESSAGES.galleryNotFound)
      return
    }
    if (error instanceof GalleryUnsupportedError) {
      await session.send(MESSAGES.mpvOnly)
      return
    }
    if (error instanceof SiteAuthError) {
      await session.send(MESSAGES.galleryLoginRequired)
      return
    }
    logger.warn(`[重试] 重新解析画廊失败: ${getErrorMessage(error)}`)
    await session.send(`解析画廊失败：${formatNetworkError(error)}。请稍后重试。`)
  }
}
