import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { normalizeConfig } from '../src/config'
import { DownloadManager } from '../src/services/download'
import { ImageService } from '../src/services/image'
import { TaskStore } from '../src/services/task'
import { ListingStore } from '../src/services/listing'
import { buildPdf } from '../src/services/archive'
import { handleSearch, runListing } from '../src/handlers/search'
import { MESSAGES } from '../src/constants'
import { SiteAuthError } from '../src/services/http'
import { executeDownload, handleGalleryInfo, handleRandom } from '../src/handlers/download'
import type { GalleryDetail } from '../src/types'

const gallery = (gid: number): any => ({
  gid,
  token: 'abc',
  title: `Gallery ${gid}`,
  category: 'Misc',
  url: `https://e-hentai.org/g/${gid}/abc/`,
  tags: [],
})

const item = (n: number): any => ({
  gid: n,
  token: 'abc',
  title: `ITEM-${n}`,
  category: 'Misc',
  url: `https://e-hentai.org/g/${n}/abc/`,
  tags: [],
})

function textOf(content: any): string {
  if (Array.isArray(content)) return content.map(textOf).join('\n')
  if (content === undefined || content === null) return ''
  return typeof content === 'string' ? content : String(content)
}

function fakeSession(answers: string[]) {
  const sent: any[] = []
  const executed: string[] = []
  return {
    session: {
      platform: 'test',
      guildId: 'g',
      channelId: 'g',
      userId: 'u',
      messageId: 'm',
      send: async (content: any) => { sent.push(content) },
      prompt: async () => answers.shift(),
      execute: async (command: string) => { executed.push(command) },
    } as any,
    sent,
    executed,
  }
}

test('EH 图片页按任务 quality 选择原图/缩放版，而不是只看全局配置', async () => {
  const config = normalizeConfig({ imageQuality: 'resized' } as any)
  const html = [
    '<div id="i4">1.jpg :: 100 x 200 :: 1 KiB</div>',
    '<img id="img" src="https://e-hentai.org/h/resized.jpg">',
    '<div id="i6"><a href="https://e-hentai.org/fullimg/1/abc.jpg">Download original</a></div>',
  ].join('')
  const http = {
    fetchText: async () => ({ html, finalUrl: 'https://e-hentai.org/s/test/1-1' }),
    canLogin: () => true,
  }
  const cache = { memoryGet: () => undefined, memorySet: () => undefined } as any
  const service = new ImageService(http as any, config, cache)
  const detail = { ...gallery(1), site: 'e-hentai', pages: 1, archiverAvailable: false } as any
  const entry = { index: 1, pageToken: 't', pageUrl: 'https://e-hentai.org/s/t/1-1' }

  const original = await service.resolvePage(detail, entry, undefined, 'original')
  assert.equal(original.url, 'https://e-hentai.org/fullimg/1/abc.jpg')
  assert.equal(original.resized, false)

  const resized = await service.resolvePage(detail, entry, undefined, 'resized')
  assert.equal(resized.url, 'https://e-hentai.org/h/resized.jpg')
  assert.equal(resized.resized, true)

  config.imageQuality = 'original'
  const fromConfig = await service.resolvePage(detail, entry)
  assert.equal(fromConfig.url, 'https://e-hentai.org/fullimg/1/abc.jpg')
})

test('EH 每次下载任务使用独立工作目录', () => {
  const config = normalizeConfig({} as any)
  const manager = new DownloadManager(config, {} as any, {} as any, {} as any)
  const detail = { ...gallery(123), title: 'same/gallery' } as any
  const first = manager.dirFor(detail)
  const second = manager.dirFor(detail)
  assert.notEqual(first, second)
  assert.equal(dirname(first), dirname(second))
  assert.ok(first.includes('123-'))
})

test('EH 失败重试记录可先查看，按画廊清理不会误删其他记录', () => {
  const store = new TaskStore()
  const scope = 'onebot:g:u'
  const options = { format: 'img' as const, quality: 'resized' as const, concurrency: 1 }
  const first = gallery(111)
  const second = gallery(222)
  store.setFailed(scope, { gallery: first, options, dir: 'd1', indexes: [1] })
  assert.equal(store.peekFailed(scope)?.gallery.gid, 111)
  assert.equal(store.peekFailed(scope)?.gallery.gid, 111, 'peek 不应消费记录')

  store.setFailed(scope, { gallery: second, options, dir: 'd2', indexes: [] })
  assert.equal(store.peekFailed(scope)?.gallery.gid, 111, '其他画廊成功不应清掉记录')
  store.setFailed(scope, { gallery: second, options, dir: 'd2', indexes: [2] })
  assert.equal(store.peekFailed(scope)?.gallery.gid, 222)
  store.clearFailed(scope, 111)
  assert.equal(store.peekFailed(scope)?.gallery.gid, 222)
  store.clearFailed(scope, 222)
  assert.equal(store.peekFailed(scope), undefined)
})

test('EH PDF 预取页失败只产生可捕获错误，不触发 unhandledRejection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-pdf-unhandled-'))
  const originalRead = fs.promises.readFile
  let delayedPath = ''
  let unhandled = 0
  const onUnhandled = () => { unhandled++ }
  process.on('unhandledRejection', onUnhandled)
  ;(fs.promises as any).readFile = async (file: any, ...rest: any[]) => {
    if (String(file) === delayedPath) await new Promise((resolve) => setTimeout(resolve, 120))
    return originalRead(file, ...rest)
  }
  try {
    delayedPath = join(dir, 'slow.jpg')
    await writeFile(delayedPath, Buffer.from('not-a-jpeg'))
    const pages = [
      { index: 1, path: delayedPath, extension: 'jpg', size: 11 },
      { index: 2, path: join(dir, 'missing-2.jpg'), extension: 'jpg', size: 11 },
      { index: 3, path: join(dir, 'missing-3.jpg'), extension: 'jpg', size: 11 },
      { index: 4, path: join(dir, 'missing-4.jpg'), extension: 'jpg', size: 11 },
    ]
    await assert.rejects(
      () => buildPdf(pages, join(dir, 'out.pdf'), {
        maxEdge: 3000,
        compression: { enabled: true, quality: 90, threshold: 500 },
      }),
      /生成 PDF 失败/,
    )
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(unhandled, 0)
  } finally {
    ;(fs.promises as any).readFile = originalRead
    process.off('unhandledRejection', onUnhandled)
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 列表在展示条数小于服务端页大小时不会跳过结果', async () => {
  const config = normalizeConfig({
    menuStyle: 'text',
    searchResultLimit: 9,
    promptTimeout: 5,
    showTags: false,
    useForwardForList: false,
  } as any)
  const { session, sent } = fakeSession(['F', 'F', 'N'])
  const plugin = { config, listings: new ListingStore() } as any
  let nextCalls = 0
  const firstItems = Array.from({ length: 25 }, (_, index) => item(index + 1))
  const secondItems = Array.from({ length: 25 }, (_, index) => item(index + 26))
  const source = {
    first: {
      items: firstItems,
      nextUrl: 'https://e-hentai.org/?next=2',
      total: 50,
      site: 'e-hentai' as const,
      pageUrl: 'https://e-hentai.org/',
    },
    hasMore: (current: any) => Boolean(current.nextUrl),
    next: async () => {
      nextCalls++
      return {
        items: secondItems,
        nextUrl: undefined,
        total: 50,
        site: 'e-hentai' as const,
        pageUrl: 'https://e-hentai.org/?next=2',
      }
    },
  }

  await runListing(session, plugin, source as any, { menuStyle: 'text', limit: 9, showTags: false })
  const allSent = sent.map(textOf).join('\n')
  assert.equal(nextCalls, 1, '前两页应从首批 25 条本地切片，跨到第 19 条后才请求下一页')
  assert.ok(allSent.includes('ITEM-10'), '第二页应继续显示当前服务端页的剩余结果')
  assert.ok(allSent.includes('显示第 10-18 项'))
  assert.ok(allSent.includes('ITEM-19'), '第三页应从第 19 条开始')
  assert.ok(allSent.includes('ITEM-26'), '第三页末尾应接上服务端下一页的剩余结果')
  assert.ok(allSent.includes('显示第 19-27 项'))
})

test('EH searchLanguage 配置作为 -l 未指定时的默认语言', async () => {
  const config = normalizeConfig({
    menuStyle: 'text',
    searchLanguage: 'chinese',
    promptTimeout: 5,
    showTags: false,
  } as any)
  const { session } = fakeSession(['N'])
  const queries: string[] = []
  const plugin = {
    config,
    listings: new ListingStore(),
    galleries: {
      search: async (query: string) => {
        queries.push(query)
        return {
          items: [item(1)],
          total: 1,
          site: 'e-hentai',
          pageUrl: 'https://e-hentai.org/',
        }
      },
    },
  } as any

  await handleSearch(session, plugin, { query: 'hello' }, { menuStyle: 'text' })
  assert.equal(queries.length, 1)
  assert.ok(queries[0].includes('language:chinese'))
})

test('EH 翻页临时失败不会永久当作没有更多结果，再次按 F 可以重试', async () => {
  const config = normalizeConfig({
    menuStyle: 'text',
    searchResultLimit: 9,
    promptTimeout: 5,
    showTags: false,
    useForwardForList: false,
  } as any)
  const { session, sent } = fakeSession(['F', 'F', 'F', 'N'])
  const plugin = { config, listings: new ListingStore() } as any
  let nextCalls = 0
  const firstItems = Array.from({ length: 25 }, (_, index) => item(index + 1))
  const secondItems = Array.from({ length: 25 }, (_, index) => item(index + 26))
  const source = {
    first: {
      items: firstItems,
      nextUrl: 'https://e-hentai.org/?next=2',
      total: 50,
      site: 'e-hentai' as const,
      pageUrl: 'https://e-hentai.org/',
    },
    hasMore: (current: any) => Boolean(current.nextUrl),
    next: async () => {
      nextCalls++
      if (nextCalls === 1) throw new Error('temporary network failure')
      return {
        items: secondItems,
        nextUrl: undefined,
        total: 50,
        site: 'e-hentai' as const,
        pageUrl: 'https://e-hentai.org/?next=2',
      }
    },
  }

  await runListing(session, plugin, source as any, { menuStyle: 'text', limit: 9, showTags: false })
  const allSent = sent.map(textOf).join('\n')
  assert.equal(nextCalls, 2, '第一次失败后再次按 F 应重试同一页')
  assert.ok(allSent.includes(MESSAGES.loadMoreFailed))
  assert.ok(allSent.includes('ITEM-19'))
})

test('EH -r 选页也受 maxPages 限制，且不会先请求画廊分页', async () => {
  const config = normalizeConfig({ maxPages: 2 } as any)
  let getPagesCalled = 0
  const manager = new DownloadManager(config, {} as any, {
    getPages: async () => {
      getPagesCalled++
      return { entries: [], totalPages: 0 }
    },
  } as any, {} as any)
  const task = {
    gallery: { ...gallery(1), pages: 10 },
    options: { format: 'img', quality: 'resized', concurrency: 1, indexes: [1, 2, 3] },
    signal: new AbortController().signal,
  } as any
  await assert.rejects(() => (manager as any).collectPages(task), new RegExp(MESSAGES.tooManySelectedPages.slice(0, 8)))
  assert.equal(getPagesCalled, 0)
})

test('EH 全部页下载失败时返回失败索引并清理工作目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-all-fail-'))
  try {
    const config = normalizeConfig({ downloadRetries: 0 } as any)
    const detail = {
      ...gallery(1),
      site: 'e-hentai',
      pages: 2,
      archiverAvailable: false,
    } as any
    const entries = [
      { index: 1, pageToken: 't1', pageUrl: 'https://e-hentai.org/s/t1/1-1' },
      { index: 2, pageToken: 't2', pageUrl: 'https://e-hentai.org/s/t2/1-2' },
    ]
    const galleries = { getPages: async () => ({ entries, totalPages: 2 }) }
    const images = {
      resolvePage: async (_gallery: any, entry: any) => ({
        url: `https://hath.network/${entry.index}.jpg`,
        referer: entry.pageUrl,
        resized: true,
      }),
      invalidatePage: () => undefined,
    }
    const http = { downloadMedia: async () => { throw new Error('network down') } }
    const manager = new DownloadManager(config, http as any, galleries as any, images as any)
    const options = { format: 'img' as const, quality: 'resized' as const, concurrency: 2 }
    const store = new TaskStore()
    const taskDir = join(dir, '1-test')
    const task = store.start('scope', detail, options, taskDir)
    const outcome = await manager.download(task)
    assert.equal(outcome.successCount, 0)
    assert.deepEqual(outcome.failedIndexes, [1, 2])
    assert.equal(fs.existsSync(join(taskDir, 'pages')), false, '全失败后应清理 pages 目录')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 登录错误立即终止且不会被改写成“任务已取消”', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-auth-fail-'))
  try {
    const config = normalizeConfig({ downloadRetries: 2, retryDelay: 0, downloadConcurrency: 1 } as any)
    const detail = { ...gallery(1), site: 'e-hentai', pages: 2, archiverAvailable: false } as any
    const entries = [
      { index: 1, pageToken: 't1', pageUrl: 'https://e-hentai.org/s/t1/1-1' },
      { index: 2, pageToken: 't2', pageUrl: 'https://e-hentai.org/s/t2/1-2' },
    ]
    let mediaCalls = 0
    const galleries = { getPages: async () => ({ entries, totalPages: 2 }) }
    const images = {
      resolvePage: async (_gallery: any, entry: any) => ({ url: `https://hath.network/${entry.index}.jpg`, referer: entry.pageUrl }),
      invalidatePage: () => undefined,
    }
    const http = {
      downloadMedia: async () => {
        mediaCalls++
        throw new SiteAuthError('需要登录')
      },
    }
    const manager = new DownloadManager(config, http as any, galleries as any, images as any)
    const store = new TaskStore()
    const task = store.start('scope', detail, { format: 'img', quality: 'resized', concurrency: 1 }, join(dir, 'task'))
    await assert.rejects(() => manager.download(task), (error: any) => error instanceof SiteAuthError)
    assert.equal(task.cancelled, false)
    assert.equal(mediaCalls, 1, '登录错误不应被当作普通单页故障重试')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 部分页成功不会清掉同画廊未被本次范围覆盖的失败页', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-merge-failed-'))
  try {
    const config = normalizeConfig({ menuStyle: 'text' } as any)
    const { session } = fakeSession([])
    const tasks = new TaskStore()
    const scope = 'test:g:u'
    const detail = { ...gallery(1), site: 'e-hentai', pages: 5, archiverAvailable: false } as any
    const oldOptions = { format: 'img' as const, quality: 'resized' as const, concurrency: 1 }
    tasks.setFailed(scope, { gallery: detail, options: oldOptions, dir: 'old', indexes: [4] })

    const makePlugin = (outcomeOptions: any) => ({
      config,
      tasks,
      downloads: {
        dirFor: () => join(dir, 'task'),
        download: async (_task: any, _callbacks: any) => ({
          gallery: detail,
          options: outcomeOptions,
          imageFiles: [],
          failedIndexes: [],
          total: 1,
          successCount: 1,
          elapsedMs: 1,
        }),
      },
    }) as any

    await executeDownload(
      session,
      makePlugin({ ...oldOptions, indexes: [0] }),
      detail,
      { ...oldOptions, indexes: [0] },
    )
    assert.deepEqual(tasks.peekFailed(scope)?.indexes, [4], '未尝试的第 5 页仍然保留')

    await executeDownload(session, makePlugin(oldOptions), detail, oldOptions)
    assert.equal(tasks.peekFailed(scope), undefined, '整本重新下载成功后才清除旧记录')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH eh.info 回复 Y 触发下载，N 或超时不会', async () => {
  const config = normalizeConfig({ menuStyle: 'text', promptTimeout: 5, showTags: false } as any)
  const detail = { ...gallery(4376750), pages: 2, site: 'e-hentai' } as any
  const createFlow = (answers: string[]) => {
    const { session, sent, executed } = fakeSession(answers)
    const plugin = {
      config,
      ensureReady: () => true,
      galleries: { resolve: async () => detail },
      listings: new ListingStore(),
    } as any
    return {
      session, plugin, executed,
      sentText: () => sent.map(textOf).join('\n'),
    }
  }

  const yes = createFlow(['Y'])
  await handleGalleryInfo(yes.session, yes.plugin, '4376750')
  assert.deepEqual(yes.executed, ['eh.download 4376750'])
  assert.ok(yes.sentText().includes('回复 [Y] 下载 · [N] 取消'), '文字详情也要显示可操作的按键提示')

  const no = createFlow(['N'])
  await handleGalleryInfo(no.session, no.plugin, '4376750')
  assert.deepEqual(no.executed, [])
  assert.ok(no.sentText().includes(MESSAGES.downloadCancelled))

  const timedOut = createFlow([])
  await handleGalleryInfo(timedOut.session, timedOut.plugin, '4376750')
  assert.deepEqual(timedOut.executed, [])
  assert.ok(timedOut.sentText().includes(MESSAGES.promptTimeout))
})

test('EH eh.info 卡片不显示换一个，eh.random 卡片显示并可换一个', async () => {
  const config = normalizeConfig({ menuStyle: 'card', promptTimeout: 5, showTags: false } as any)
  const detail = { ...gallery(111), pages: 2, site: 'e-hentai' } as any
  const randomCalls: Array<{ gid: number, args: any[] }> = []
  let nextGid = 111
  const { session, sent, executed } = fakeSession(['Y', 'F', 'Y'])
  const plugin = {
    config,
    ensureReady: () => true,
    galleries: {
      resolve: async () => detail,
      random: async () => ({ ...detail, gid: nextGid++ }),
    },
    listings: new ListingStore(),
    menu: {
      renderGallery: async (...args: any[]) => {
        const galleryArg = args[0] as GalleryDetail
        randomCalls.push({ gid: galleryArg.gid, args })
        return { buffer: Buffer.from('fake-card'), width: 1, height: 1 }
      },
    },
  } as any

  await handleGalleryInfo(session, plugin, '111')
  assert.equal(executed.length, 1)
  assert.equal(randomCalls[0].args[3], false, 'eh.info 的卡片不应提示可以换一个')

  executed.length = 0
  sent.length = 0
  randomCalls.length = 0
  await handleRandom(session, plugin)
  assert.deepEqual(executed, ['eh.download 112'], 'F 应换一个，随后 Y 下载新画廊')
  assert.equal(randomCalls.length, 2)
  assert.equal(randomCalls[0].args[3], true, 'eh.random 的卡片应提供换一个选项')
  assert.equal(randomCalls[1].args[3], true)
  assert.equal(sent.filter((content: any) => content?.type === 'img').length, 2)
})
