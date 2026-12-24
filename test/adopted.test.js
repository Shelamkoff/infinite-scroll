import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { InfiniteScroll } from '../src/index.js'

test('an adopted feed observes in its new document and an unfinished load cannot recreate its sentinel', async t => {
  const { window } = new JSDOM('<main></main><iframe></iframe>')
  t.after(() => window.close())
  const owner = window.document.querySelector('iframe').contentDocument
  const feed = window.document.querySelector('main')
  owner.body.append(feed)
  let intersect, observed, finish
  owner.defaultView.IntersectionObserver = class {
    constructor(callback) { intersect = () => callback([{ isIntersecting: true }]) }
    observe(element) { observed = element }
    disconnect() { observed = null }
  }
  assert.throws(() => new InfiniteScroll(owner.createElementNS('http://www.w3.org/2000/svg', 'svg'), () => {}), TypeError)
  const scroll = new InfiniteScroll(feed, () => new Promise(resolve => { finish = resolve }))
  const sentinel = observed
  assert.equal(sentinel.ownerDocument, owner)
  assert.equal(feed.lastChild, sentinel)
  intersect()
  scroll.destroy()
  finish(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(observed, null)
  assert.equal(sentinel.isConnected, false)
  assert.equal(feed.childNodes.length, 0)
})
