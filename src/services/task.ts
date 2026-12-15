/**
 * 下载任务登记表：支持取消、部分失败记录（供“只补下失败页”使用）。
 *
 * 以「平台:频道:用户」为作用域，每个画廊一个任务（作用域 + gid）。
 * 同一会话可以同时下载不同画廊；只有重复下载同一本时才取消旧任务。
 */
import type { DownloadOptions, GalleryDetail } from '../types'
import { FAILED_RECORD_TTL_MS } from '../constants'

export class TaskCancelledError extends Error {
  constructor() {
    super('任务已取消')
    this.name = 'TaskCancelledError'
  }
}

export class DownloadTask {
  readonly startedAt = Date.now()
  readonly controller = new AbortController()
  cancelled = false
  downloaded = 0

  constructor(
    /** 任务唯一键：`${作用域}#${gid}` */
    readonly key: string,
    readonly gallery: GalleryDetail,
    readonly options: DownloadOptions,
    readonly dir: string,
  ) {}

  get signal(): AbortSignal {
    return this.controller.signal
  }

  get total(): number {
    return this.gallery.pages ?? 0
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.controller.abort(new TaskCancelledError())
  }

  throwIfCancelled(): void {
    if (this.cancelled || this.controller.signal.aborted) throw new TaskCancelledError()
  }
}

export interface FailedRecord {
  gallery: GalleryDetail
  options: DownloadOptions
  dir: string
  indexes: number[]
  at: number
}

/** 作用域与 gid 拼成任务键；用 `#` 分隔，避免与 `platform:guild:user` 冲突 */
function taskKey(scope: string, galleryId: string | number): string {
  return `${scope}#${galleryId}`
}

export class TaskStore {
  private readonly tasks = new Map<string, DownloadTask>()
  private readonly failed = new Map<string, FailedRecord>()

  /** 开始一个任务；同一作用域下只有同一画廊的旧任务会被取消 */
  start(scope: string, gallery: GalleryDetail, options: DownloadOptions, dir: string): DownloadTask {
    const key = taskKey(scope, gallery.gid)
    this.tasks.get(key)?.cancel()
    const task = new DownloadTask(key, gallery, options, dir)
    this.tasks.set(key, task)
    return task
  }

  get(scope: string, galleryId: string | number): DownloadTask | undefined {
    return this.tasks.get(taskKey(scope, galleryId))
  }

  /** 取消同一作用域下某个画廊的任务 */
  cancel(scope: string, galleryId: string | number): DownloadTask | undefined {
    const task = this.tasks.get(taskKey(scope, galleryId))
    if (!task) return undefined
    task.cancel()
    return task
  }

  /** 取消同一作用域下所有进行中的任务（`eh.cancel` 使用） */
  cancelScope(scope: string): DownloadTask[] {
    const prefix = `${scope}#`
    const cancelled: DownloadTask[] = []
    for (const [key, task] of this.tasks) {
      if (!key.startsWith(prefix)) continue
      task.cancel()
      cancelled.push(task)
    }
    return cancelled
  }

  finish(key: string, task: DownloadTask): void {
    if (this.tasks.get(key) === task) this.tasks.delete(key)
  }

  setFailed(scope: string, record: Omit<FailedRecord, 'at'>): void {
    if (!record.indexes.length) {
      const current = this.failed.get(scope)
      if (current?.gallery.gid === record.gallery.gid) this.failed.delete(scope)
      return
    }
    this.failed.set(scope, { ...record, at: Date.now() })
  }

  /** 查看失败记录但先不消费，供重试流程在解析成功后再清除 */
  peekFailed(scope: string): FailedRecord | undefined {
    const record = this.failed.get(scope)
    if (!record) return undefined
    if (Date.now() - record.at > FAILED_RECORD_TTL_MS) {
      this.failed.delete(scope)
      return undefined
    }
    return record
  }

  takeFailed(scope: string): FailedRecord | undefined {
    const record = this.peekFailed(scope)
    if (record) this.failed.delete(scope)
    return record
  }

  /** 下载全部成功时只清除同一画廊的旧失败记录，避免误删其他画廊的最近失败页 */
  clearFailed(scope: string, galleryId?: number): void {
    const record = this.failed.get(scope)
    if (!record) return
    if (galleryId === undefined || record.gallery.gid === galleryId) this.failed.delete(scope)
  }

  clear(): void {
    for (const task of this.tasks.values()) task.cancel()
    this.tasks.clear()
    this.failed.clear()
  }
}
