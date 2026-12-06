import test from 'node:test'
import assert from 'node:assert/strict'
import { TaskStore } from '../src/services/task'
import { normalizeConfig } from '../src/config'

const gallery = (gid: number) => ({ gid, pages: 1, site: 'e-hentai', title: 't', token: 'x' } as any)
const options = { format: 'img' as const, quality: 'resized' as const, concurrency: 1 }

test('EH TaskStore 允许不同画廊并行，只取消同一画廊', () => {
  const store = new TaskStore()
  const a = store.start('onebot:g:u', gallery(111), options, 'd1')
  const b = store.start('onebot:g:u', gallery(222), options, 'd2')
  assert.equal(a.cancelled, false)
  assert.equal(b.cancelled, false)

  const c = store.start('onebot:g:u', gallery(111), options, 'd1')
  assert.equal(a.cancelled, true)
  assert.equal(b.cancelled, false)
  assert.equal(c.cancelled, false)

  store.finish(c.key, c)
  const cancelled = store.cancelScope('onebot:g:u')
  assert.deepEqual(cancelled.map((task) => task.gallery.gid), [222])
  assert.equal(b.cancelled, true)
})

test('EH normalizeConfig 应用并发/间隔/超时夹逼', () => {
  const config = normalizeConfig({
    downloadConcurrency: 10,
    requestInterval: 100,
    downloadTimeout: 45,
    imageCompression: {},
    cache: {},
  } as any)
  assert.equal(config.downloadConcurrency, 10)
  assert.equal(config.requestInterval, 100)
  assert.equal(config.downloadTimeout, 45)
  assert.equal(config.retryDelay, 2)
})
