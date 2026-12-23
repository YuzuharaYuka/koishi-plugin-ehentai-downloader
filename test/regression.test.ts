import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { normalizeConfig } from '../src/config'
import { DownloadManager } from '../src/services/download'
import { ImageService } from '../src/services/image'
import { TaskStore } from '../src/services/task'
import { ListingStore } from '../src/services/listing'
import { buildPdf, buildZip } from '../src/services/archive'
import { buildCategoryMask, handleSearch, handleToplist, normalizeLanguage, resolveToplistType, runListing } from '../src/handlers/search'
import { FORMAT_ALIASES, MAX_IMAGE_BYTES, MESSAGES } from '../src/constants'
import { EhHttpClient, MediaTypeError, SiteAuthError, SiteBannedError } from '../src/services/http'
import { GalleryService } from '../src/services/gallery'
import { decodeImage } from '../src/services/image-codec'
import { cleanupWorkDir } from '../src/index'
import { executeDownload, handleGalleryInfo, handleRandom, normalizeQuality, sendImages } from '../src/handlers/download'
import { lookupOwn, sanitizeFilename, sniffImageExtension } from '../src/utils'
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

const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function galleryHtml(indexes: number[], pagerPages = 1): string {
  const thumbs = indexes.map((i) => `<a href="https://e-hentai.org/s/t${i}/1-${i}"><div title="Page ${i}: ${i}.jpg"></div></a>`).join('')
  const pager = Array.from({ length: pagerPages }, (_, p) => `<a href="https://e-hentai.org/g/1/abc/?p=${p}">${p + 1}</a>`).join('')
  return `<div id="gdt">${thumbs}</div><table class="ptt"><tr><td>${pager}</td></tr></table>`
}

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

test('EH headersFor 只按目标 URL 自身 host 发送 Cookie，不泄漏给 H@H', () => {
  const config = normalizeConfig({
    ehentaiMemberId: '1',
    ehentaiPassHash: 'ehhash',
    exhentaiMemberId: '2',
    exhentaiPassHash: 'exhash',
    exhentaiIgneous: 'ign',
  } as any)
  const client = new EhHttpClient({} as any, config)
  const headers = (client as any).headersFor.bind(client) as (url: string, referer?: string) => Record<string, string>

  const third = headers('https://abc.hath.network/h/abc.jpg', 'https://exhentai.org/s/t/1-1')
  assert.equal(third.cookie, undefined, '第三方图片主机不应收到站点 Cookie')
  assert.equal(third.referer, 'https://exhentai.org/s/t/1-1', 'referer 头仍需保留')
  assert.equal(headers('https://hath.network/x.jpg').cookie, undefined)

  const eh = headers('https://e-hentai.org/g/1/abc/', 'https://hath.network/x')
  assert.match(eh.cookie, /ipb_member_id=1/)
  const ex = headers('https://exhentai.org/g/1/abc/', 'https://e-hentai.org/')
  assert.match(ex.cookie, /ipb_member_id=2/)
  assert.match(ex.cookie, /igneous=ign/)
})

test('EH 工作目录使用专用前缀，清理不误删无关目录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-clean-'))
  try {
    const config = normalizeConfig({ downloadPath: dir } as any)
    const manager = new DownloadManager(config, {} as any, {} as any, {} as any)
    const pluginDir = manager.dirFor({ ...gallery(123), title: 'test' } as any)
    const pluginName = pluginDir.split(/[\\/]/).pop() as string
    assert.match(pluginName, /^\.ehentai-123-test-[0-9a-f]{8}$/)

    const unrelated = ['123-notes', '2024-报告', '.ehentai-123-test-zzzzzzzz']
    const fresh = '.ehentai-456-test-0123abcd'
    await mkdir(pluginDir, { recursive: true })
    for (const name of [...unrelated, fresh]) await mkdir(join(dir, name), { recursive: true })
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    for (const target of [pluginDir, ...unrelated.map((name) => join(dir, name))]) {
      await utimes(target, old, old)
    }
    await cleanupWorkDir(dir)
    const remaining = await readdir(dir)
    assert.ok(!remaining.includes(pluginName), '过期插件目录应被删除')
    assert.ok(remaining.includes('123-notes'), '无关的 123-notes 不应被删除')
    assert.ok(remaining.includes('2024-报告'), '无关的 2024-报告 不应被删除')
    assert.ok(remaining.includes('.ehentai-123-test-zzzzzzzz'), '不匹配 8 位十六进制后缀的目录不应删除')
    assert.ok(remaining.includes(fresh), '未过期插件目录不应删除')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH PDF 跳过页记入 skippedIndexes，下载结果扣减成功数并标记失败页', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-pdf-skip-'))
  try {
    const bad = join(dir, 'bad.webp')
    const good = join(dir, 'good.png')
    const invalid = Buffer.from('5249464610000000574542506e6f742d612d7265616c2d77656270', 'hex')
    await writeFile(bad, invalid)
    await writeFile(good, TINY_PNG)
    const pages = [
      { index: 1, path: bad, extension: 'webp', size: invalid.length },
      { index: 2, path: good, extension: 'png', size: TINY_PNG.length },
    ]
    const directOut = join(dir, 'direct.pdf')
    const result = await buildPdf(pages, directOut, { maxEdge: 0, compression: { enabled: false, quality: 90, threshold: 0 } })
    assert.equal(result.pages, 1)
    assert.deepEqual(result.skippedIndexes, [1])
    assert.ok(fs.existsSync(directOut))

    const config = normalizeConfig({ downloadRetries: 0, imageCompression: { enabled: false, maxEdge: 0 } } as any)
    const detail = { ...gallery(7), site: 'e-hentai', pages: 2, archiverAvailable: false } as any
    const entries = [
      { index: 1, pageToken: 't1', pageUrl: 'https://e-hentai.org/s/t1/7-1' },
      { index: 2, pageToken: 't2', pageUrl: 'https://e-hentai.org/s/t2/7-2' },
    ]
    const galleries = { getPages: async () => ({ entries, totalPages: 2 }) }
    const images = {
      resolvePage: async (_gallery: any, entry: any) => ({
        url: entry.index === 1 ? 'https://hath.network/1.webp' : 'https://hath.network/2.png',
        referer: entry.pageUrl,
      }),
      invalidatePage: () => undefined,
    }
    const http = {
      downloadMedia: async (url: string, destBase: string) => {
        const isBad = url.endsWith('.webp')
        const extension = isBad ? 'webp' : 'png'
        const buffer = isBad ? invalid : TINY_PNG
        const target = destBase + '.' + extension
        await writeFile(target, buffer)
        return { path: target, extension, size: buffer.length, contentType: isBad ? 'image/webp' : 'image/png' }
      },
    }
    const manager = new DownloadManager(config, http as any, galleries as any, images as any)
    const store = new TaskStore()
    const options = { format: 'pdf' as const, quality: 'resized' as const, concurrency: 1 }
    const task = store.start('scope', detail, options, join(dir, 'task'))
    const outcome = await manager.download(task)
    assert.equal(outcome.successCount, 1)
    assert.deepEqual(outcome.failedIndexes, [1])
    assert.ok(outcome.filePath && fs.existsSync(outcome.filePath))

    const allBadOut = join(dir, 'all-bad.pdf')
    await assert.rejects(
      () => buildPdf([{ index: 1, path: bad, extension: 'webp', size: invalid.length }], allBadOut, {
        maxEdge: 0,
        compression: { enabled: false, quality: 90, threshold: 0 },
      }),
      /没有可写入 PDF 的页面/,
    )
    assert.equal(fs.existsSync(allBadOut), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH sniffImageExtension 识别常见图片并拒绝 svg/html', () => {
  assert.equal(sniffImageExtension(Buffer.from('ffd8ffe0', 'hex'), 'image/jpeg'), 'jpg')
  assert.equal(sniffImageExtension(Buffer.from('89504e470d0a1a0a', 'hex')), 'png')
  assert.equal(sniffImageExtension(Buffer.from('474946383961', 'hex')), 'gif')
  assert.equal(sniffImageExtension(Buffer.from('52494646000000005745425056503820', 'hex')), 'webp')
  assert.equal(sniffImageExtension(Buffer.from('424d00', 'hex')), 'bmp')
  assert.equal(sniffImageExtension(Buffer.from('000000186674797061766966000000006d696631', 'hex'), 'image/avif'), 'avif')
  assert.equal(sniffImageExtension(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">'), 'image/svg+xml'), undefined)
  assert.equal(sniffImageExtension(Buffer.from('<html><body>login</body></html>'), 'text/html'), undefined)
  assert.equal(sniffImageExtension(Buffer.from('<html><body>login</body></html>'), 'image/jpeg'), undefined)
  assert.equal(sniffImageExtension(Buffer.from('not an image'), 'application/octet-stream'), undefined)
})

test('EH downloadMedia 流式落盘、按魔数嗅探扩展名并清理临时文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-media-'))
  try {
    const config = normalizeConfig({} as any)
    let contentType = 'image/png'
    let body: BodyInit = TINY_PNG
    let extraHeaders: Record<string, string> = {}
    let streamFactory: (() => ReadableStream<Uint8Array>) | undefined
    const ctx = {
      http: async (url: string, options: any) => {
        const init = { headers: { 'content-type': contentType, ...extraHeaders } }
        const raw = streamFactory ? new Response(streamFactory(), init) : new Response(body, init)
        const data = await options.responseType(raw)
        return { data, url }
      },
    } as any
    const client = new EhHttpClient(ctx, config)

    const destBase = join(dir, 'page')
    const result = await client.downloadMedia('https://hath.network/x', destBase)
    assert.equal(result.extension, 'png')
    assert.equal(result.path, destBase + '.png')
    assert.equal(result.size, TINY_PNG.length)
    assert.equal(result.contentType, 'image/png')
    assert.deepEqual(await readdir(dir), ['page.png'])
    assert.deepEqual(await readFile(result.path), TINY_PNG)

    contentType = 'text/html; charset=utf-8'
    body = '<html>login</html>'
    await assert.rejects(
      () => client.downloadMedia('https://e-hentai.org/x', join(dir, 'login')),
      (error: any) => error instanceof SiteAuthError,
    )

    contentType = 'image/jpeg'
    body = 'not an image'
    await assert.rejects(
      () => client.downloadMedia('https://hath.network/bad', join(dir, 'bad')),
      (error: any) => error instanceof MediaTypeError,
    )

    // 流读取中途失败也要清理 .part
    contentType = 'image/png'
    streamFactory = () => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(TINY_PNG.subarray(0, 8))
      },
      pull() {
        return Promise.reject(new Error('stream broken'))
      },
    })
    await assert.rejects(() => client.downloadMedia('https://hath.network/broken', join(dir, 'broken')))
    streamFactory = undefined

    extraHeaders = { 'content-length': String(MAX_IMAGE_BYTES + 1) }
    await assert.rejects(
      () => client.downloadMedia('https://hath.network/big', join(dir, 'big')),
      (error: any) => error instanceof MediaTypeError,
    )
    const names = await readdir(dir)
    assert.deepEqual(names, ['page.png'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH PDF/ZIP abort 时快速 reject 且输出文件不残留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-abort-pack-'))
  try {
    const pages = []
    for (let i = 1; i <= 20; i++) {
      const file = join(dir, `p${i}.png`)
      await writeFile(file, TINY_PNG)
      pages.push({ index: i, path: file, extension: 'png', size: TINY_PNG.length })
    }
    for (const kind of ['pdf', 'zip'] as const) {
      const out = join(dir, `out.${kind}`)
      const controller = new AbortController()
      controller.abort(new Error('任务已取消'))
      const started = Date.now()
      await assert.rejects(
        () => kind === 'pdf'
          ? buildPdf(pages, out, { signal: controller.signal, maxEdge: 0, compression: { enabled: false, quality: 90, threshold: 0 } })
          : buildZip(pages, out, { signal: controller.signal }),
        /任务已取消/,
      )
      assert.ok(Date.now() - started < 2500, `${kind} abort 应快速返回`)
      assert.equal(fs.existsSync(out), false, `${kind} 输出文件不应残留`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 摘要发送失败时保留输出文件并 best-effort 提示路径', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-keep-'))
  try {
    const config = normalizeConfig({ menuStyle: 'text' } as any)
    const filePath = join(dir, 'gallery.pdf')
    await writeFile(filePath, 'pdf-data')
    const tasks = new TaskStore()
    const detail = { ...gallery(9), site: 'e-hentai', pages: 1, archiverAvailable: false } as any
    const options = { format: 'pdf' as const, quality: 'resized' as const, concurrency: 1 }
    const sent: string[] = []
    let sendCalls = 0
    const session = {
      platform: 'test',
      guildId: 'g',
      channelId: 'g',
      userId: 'u',
      messageId: 'm',
      send: async (content: any) => {
        sendCalls++
        if (sendCalls === 1) throw new Error('summary send failed')
        sent.push(textOf(content))
      },
    } as any
    const plugin = {
      config,
      tasks,
      downloads: {
        dirFor: () => dir,
        download: async () => ({
          gallery: detail,
          options,
          filePath,
          imageFiles: [],
          failedIndexes: [],
          total: 1,
          successCount: 1,
          elapsedMs: 1,
        }),
      },
    } as any
    await executeDownload(session, plugin, detail, options)
    assert.ok(fs.existsSync(filePath), '摘要发送失败后输出文件应保留')
    assert.equal(tasks.peekFailed('test:g:u'), undefined)
    assert.ok(sent.some((text) => text.includes('文件已保留') && text.includes(filePath)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 页面请求瞬时失败会重试，所有 SiteBannedError 不重试', async () => {
  const config = normalizeConfig({ downloadRetries: 2, retryDelay: 0 } as any)
  let calls = 0
  const ctx = {
    http: async () => {
      calls++
      if (calls === 1) throw new Error('temporary ECONNRESET')
      return { data: '<html></html>', url: 'https://e-hentai.org/?f_search=x' }
    },
  } as any
  const http = new EhHttpClient(ctx, config)
  const cache = { memoryGet: () => undefined, memorySet: () => undefined } as any
  const service = new GalleryService(http, config, cache)
  const result = await service.searchUrl('https://e-hentai.org/?f_search=x', 'e-hentai')
  assert.equal(calls, 2, '瞬时错误后第二次成功应返回')
  assert.deepEqual(result.items, [])

  let banCalls = 0
  await assert.rejects(
    () => http.withRetry(async () => {
      banCalls++
      throw new SiteBannedError('temporary ban without 509 code')
    }, { retries: 3, delayMs: 0 }),
    (error: any) => error instanceof SiteBannedError,
  )
  assert.equal(banCalls, 1, '任何 SiteBannedError 都不应重试')
})

test('EH getPages 某分页失败时中止其他分页请求并等待它们结束', async () => {
  const config = normalizeConfig({ downloadRetries: 0, retryDelay: 0 } as any)
  const firstHtml = galleryHtml([1, 2], 6)
  const started: string[] = []
  const aborted: number[] = []
  const http = {
    withRetry: async (run: any) => run(),
    fetchText: async (url: string, opts: any) => {
      started.push(url)
      if (url === 'https://e-hentai.org/g/1/abc/') return { html: firstHtml, finalUrl: url }
      const page = Number(/[?&]p=(\d+)/.exec(url)?.[1] ?? -1)
      if (page === 1) return { html: galleryHtml([], 1), finalUrl: url }
      return await new Promise((_resolve, reject) => {
        const onAbort = () => {
          aborted.push(page)
          reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('aborted'))
        }
        if (opts.signal.aborted) {
          onAbort()
          return
        }
        opts.signal.addEventListener('abort', onAbort, { once: true })
      })
    },
  } as any
  const service = new GalleryService(http, config, { memoryGet: () => undefined, memorySet: () => undefined } as any)
  const detail = { gid: 1, token: 'abc', url: 'https://e-hentai.org/g/1/abc/', site: 'e-hentai', pages: 12, title: 't', category: 'Misc', tags: [] } as any
  await assert.rejects(() => service.getPages(detail, 12), /第 2 页为空/)
  assert.ok(aborted.length >= 1, '其他在途分页应被 abort')
  assert.ok(started.length <= 5, '首个 + 最多 4 个并发分页')
  assert.ok(!started.some((url) => url.includes('p=5')), '失败后不应继续启动剩余分页')
})

test('EH getPages 按首页实际条数推断 pageSize，并对空页/缺页显式失败', async () => {
  const config = normalizeConfig({ downloadRetries: 0, retryDelay: 0 } as any)
  const detail = { gid: 1, token: 'abc', url: 'https://e-hentai.org/g/1/abc/', site: 'e-hentai', pages: 6, title: 't', category: 'Misc', tags: [] } as any
  const createService = (fetchText: (url: string, opts: any) => Promise<{ html: string; finalUrl: string }>) => new GalleryService(
    { withRetry: async (run: any) => run(), fetchText } as any,
    config,
    { memoryGet: () => undefined, memorySet: () => undefined } as any,
  )

  const pages: Record<number, string> = {
    0: galleryHtml([1, 2, 3], 2),
    1: galleryHtml([4, 5, 6], 2),
  }
  const full = await createService(async (url) => {
    const page = Number(/[?&]p=(\d+)/.exec(url)?.[1] ?? 0)
    return { html: pages[page], finalUrl: url }
  }).getPages(detail, 6)
  assert.deepEqual(full.entries.map((entry) => entry.index), [1, 2, 3, 4, 5, 6], '首页 3 条时应按 pageSize=3 请求第二页')

  const emptySecond = createService(async (url) => {
    const page = Number(/[?&]p=(\d+)/.exec(url)?.[1] ?? 0)
    return { html: page === 0 ? galleryHtml([1, 2, 3], 2) : galleryHtml([], 2), finalUrl: url }
  })
  await assert.rejects(() => emptySecond.getPages(detail, 6), /第 2 页为空/)

  const missingSecond = createService(async (url) => {
    const page = Number(/[?&]p=(\d+)/.exec(url)?.[1] ?? 0)
    return { html: page === 0 ? galleryHtml([1, 2, 3], 2) : galleryHtml([4, 5], 2), finalUrl: url }
  })
  await assert.rejects(() => missingSecond.getPages(detail, 6), /缺少页码.*6/)
})

test('EH decodeImage 解码失败立即返回 undefined，不留下悬挂计时器', async () => {
  const started = Date.now()
  const image = await decodeImage(Buffer.from('not-an-image'))
  assert.equal(image, undefined)
  assert.ok(Date.now() - started < 2000)
})

test('EH 逐张合并转发按页数/总字节动态组批并顺序读取', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eh-forward-'))
  try {
    const config = normalizeConfig({ imageSendMode: 'forward', imageSendDelay: 0 } as any)
    const batches: any[] = []
    const session = { platform: 'qq', send: async (content: any) => { batches.push(content) } } as any
    const files = []
    for (let i = 1; i <= 21; i++) {
      const file = join(dir, `${i}.png`)
      await writeFile(file, TINY_PNG)
      files.push({ index: i, path: file, extension: 'png', size: TINY_PNG.length })
    }
    const countImages = (content: any): number => Array.isArray(content?.children)
      ? content.children.filter((child: any) => child?.type === 'img' || child?.type === 'image').length
      : 0
    await sendImages(session, config, files)
    assert.equal(batches.length, 2, '21 张应拆成 20 + 1 两批')
    assert.equal(countImages(batches[0]), 20)
    assert.equal(countImages(batches[1]), 1)
    assert.equal(batches[0].attrs?.forward, true)

    // 超过 32MiB 的文件应单独成批，且已有节点时不会把当前文件硬塞进上一批
    batches.length = 0
    const small = join(dir, 'small.png')
    await writeFile(small, TINY_PNG)
    const huge = join(dir, 'huge.png')
    const handle = await fs.promises.open(huge, 'w')
    await handle.write(TINY_PNG, 0, TINY_PNG.length, 0)
    await handle.truncate(33 * 1024 * 1024)
    await handle.close()
    const hugeFiles = [
      { index: 1, path: small, extension: 'png', size: TINY_PNG.length },
      { index: 2, path: huge, extension: 'png', size: 33 * 1024 * 1024 },
    ]
    await sendImages(session, config, hugeFiles)
    assert.equal(batches.length, 2)
    assert.equal(countImages(batches[0]), 1)
    assert.equal(countImages(batches[1]), 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('EH 别名表不受原型链键污染，非法分类/语言/排行/质量安全处理', async () => {
  for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'unknown']) {
    const result = buildCategoryMask(bad)
    assert.ok(result.error && result.error.includes('无法识别'), `分类 ${bad} 应报错`)
    assert.equal(result.mask, undefined)
  }
  const all = Object.values({ misc: 1, doujinshi: 2, manga: 4, 'artist-cg': 8, 'game-cg': 16, 'image-set': 32, cosplay: 64, 'asian-porn': 128, 'non-h': 256, western: 512 }).reduce((a, b) => a | b, 0)
  assert.deepEqual(buildCategoryMask('doujinshi'), { mask: all & ~2 })

  assert.equal(normalizeLanguage('constructor'), 'all')
  assert.equal(normalizeLanguage('__proto__'), 'all')
  assert.equal(normalizeLanguage('zh'), 'chinese')
  assert.equal(resolveToplistType('constructor'), undefined)
  assert.equal(resolveToplistType('__proto__'), undefined)
  assert.equal(resolveToplistType('month'), 'past-month')
  assert.equal(normalizeQuality('constructor'), undefined)
  assert.equal(normalizeQuality('__proto__'), undefined)
  assert.equal(normalizeQuality('ORIGINAL'), 'original')
  assert.equal(lookupOwn({ a: 1 }, 'constructor'), undefined)
  assert.equal((FORMAT_ALIASES as any).constructor, undefined)

  const config = normalizeConfig({ menuStyle: 'text', searchLanguage: 'all' } as any)
  const toplistFlow = fakeSession([])
  const toplistPlugin = {
    config,
    listings: new ListingStore(),
    galleries: { toplist: async () => { throw new Error('不应调用') } },
  } as any
  await handleToplist(toplistFlow.session, toplistPlugin, 'constructor', 1)
  assert.ok(toplistFlow.sent.map(textOf).join('\n').includes('无法识别的排行榜类型'))

  const queries: string[] = []
  const searchFlow = fakeSession(['N'])
  const searchPlugin = {
    config,
    listings: new ListingStore(),
    galleries: {
      search: async (query: string) => {
        queries.push(query)
        return { items: [item(1)], total: 1, site: 'e-hentai', pageUrl: 'https://e-hentai.org/' }
      },
    },
  } as any
  await handleSearch(searchFlow.session, searchPlugin, { query: 'x', category: 'constructor' }, { menuStyle: 'text' })
  assert.equal(queries.length, 0)
  assert.ok(searchFlow.sent.map(textOf).join('\n').includes('无法识别的分类'))
})

test('EH sanitizeFilename 防护 Windows 保留设备名', () => {
  for (const name of ['CON', 'con.txt', 'Prn.log', 'AUX', 'nul.tar.gz', 'COM1.jpg', 'com9', 'LPT1', 'lpt9.txt', 'CON .txt']) {
    const safe = sanitizeFilename(name)
    assert.ok(safe.startsWith('_'), `${name} 应被改写，实际为 ${safe}`)
  }
  assert.equal(sanitizeFilename('CONSOLE.txt'), 'CONSOLE.txt')
  assert.equal(sanitizeFilename('COM10.txt'), 'COM10.txt')
  assert.equal(sanitizeFilename('normal-title'), 'normal-title')
})
