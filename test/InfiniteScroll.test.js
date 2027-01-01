import assert from 'node:assert/strict'
import { test } from 'node:test'
import { InfiniteScroll } from '../src/index.js'

class FakeElement {
  constructor() {
    this.ownerDocument = globalThis.document
    this.nodeType = 1
    this.attributes = new Map()
    this.childNodes = []
    this.className = ''
    this.parentNode = null
    this.style = {}
  }

  appendChild(child) {
    if (child.parentNode) child.remove()
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  get lastElementChild() {
    return this.children.at(-1) ?? null
  }

  get children() {
    return this.childNodes.filter(node => node.nodeType === 1)
  }

  get lastChild() {
    return this.childNodes.at(-1) ?? null
  }

  remove() {
    if (!this.parentNode) return
    const index = this.parentNode.childNodes.indexOf(this)
    if (index >= 0) this.parentNode.childNodes.splice(index, 1)
    this.parentNode = null
  }

  setAttribute(name, value) {
    this.attributes.set(name, value)
  }
}

class FakeIntersectionObserver {
  static instances = []

  constructor(callback, options) {
    this.callback = callback
    this.options = options
    this.observed = []
    this.unobserved = []
    this.disconnectCalls = 0
    this.records = []
    FakeIntersectionObserver.instances.push(this)
  }

  observe(element) {
    this.observed.push(element)
  }

  unobserve(element) {
    this.unobserved.push(element)
  }

  disconnect() {
    this.disconnectCalls += 1
  }

  intersect(value = true) {
    this.queueIntersection(value)
    this.deliver()
  }

  queueIntersection(value) {
    this.records.push({ isIntersecting: value })
  }

  takeRecords() {
    return this.records.splice(0)
  }

  deliver() {
    const records = this.takeRecords()
    if (records.length) this.callback(records)
  }
}

globalThis.HTMLElement = FakeElement
globalThis.document = { createElementNS: () => new FakeElement() }
globalThis.IntersectionObserver = FakeIntersectionObserver

const flush = () => new Promise(resolve => setImmediate(resolve))

function setup(callback = () => {}, options) {
  FakeIntersectionObserver.instances = []
  const container = new FakeElement()
  const controller = new InfiniteScroll(container, callback, options)
  return {
    container,
    controller,
    observer: FakeIntersectionObserver.instances[0],
    sentinel: container.children[0],
  }
}

test('creates and observes a configured sentinel', () => {
  const { observer, sentinel } = setup(() => {}, {
    threshold: 480,
    sentinel: 'feed-sentinel',
  })

  assert.equal(sentinel.className, 'feed-sentinel')
  assert.equal(sentinel.attributes.get('aria-hidden'), 'true')
  assert.equal(sentinel.style.minWidth, '1px')
  assert.equal(sentinel.style.minHeight, '1px')
  assert.equal(observer.options.rootMargin, '0px 0px 480px 0px')
  assert.deepEqual(observer.observed, [sentinel])
})

test('guards against concurrent callback runs without forcing another intersection', async () => {
  let resolveCallback
  let calls = 0
  const pending = new Promise(resolve => {
    resolveCallback = resolve
  })
  const { observer } = setup(async () => {
    calls += 1
    await pending
  })

  observer.intersect()
  observer.intersect()
  await flush()
  assert.equal(calls, 1)

  resolveCallback()
  await flush()
  assert.deepEqual(observer.unobserved, [])
  assert.equal(observer.observed.length, 1)
})

test('pauses permanently when the callback reports the end of the list', async () => {
  let calls = 0
  const { controller, observer } = setup(() => {
    calls += 1
    return false
  })

  observer.intersect()
  await flush()
  observer.intersect()
  await flush()
  assert.equal(calls, 1)

  controller.setLoading(false)
  observer.intersect()
  await flush()
  assert.equal(calls, 2)
})

test('moves the sentinel behind content appended by the callback', async () => {
  let container
  const item = new FakeElement()
  const result = setup(() => {
    container.appendChild(item)
  })
  container = result.container

  result.observer.intersect()
  await flush()

  assert.deepEqual(container.children, [item, result.sentinel])
  assert.equal(container.lastElementChild, result.sentinel)
})

test('moves the sentinel behind text appended by the callback', async () => {
  const text = {
    nodeType: 3,
    parentNode: null,
    remove: FakeElement.prototype.remove,
  }
  const { controller, observer, container, sentinel } = setup(() => {
    container.appendChild(text)
  })

  observer.intersect()
  await flush()

  assert.deepEqual(container.childNodes, [text, sentinel])
  assert.equal(container.lastChild, sentinel)
  controller.destroy()
  assert.deepEqual(container.childNodes, [text])
})

test('pauses and resumes observation without invoking while paused', async () => {
  let calls = 0
  const { controller, observer } = setup(() => {
    calls += 1
  })

  controller.setLoading(true)
  observer.intersect()
  await flush()
  assert.equal(calls, 0)

  controller.setLoading(false)
  observer.intersect()
  await flush()
  assert.equal(calls, 1)
})

test('resuming waits for a new intersection instead of consuming a queued old one', async () => {
  let calls = 0
  const { controller, observer } = setup(() => { calls += 1 })

  observer.queueIntersection(true)
  controller.setLoading(true)
  controller.setLoading(false)
  observer.deliver()
  observer.intersect(false)
  await flush()
  assert.equal(calls, 0)

  observer.intersect(true)
  await flush()
  assert.equal(calls, 1)
  controller.destroy()
})

test('does not reconnect after destroy during an in-flight callback', async () => {
  let resolveCallback
  const pending = new Promise(resolve => {
    resolveCallback = resolve
  })
  const { container, controller, observer } = setup(() => pending)

  observer.intersect()
  await flush()
  controller.destroy()
  controller.destroy()
  resolveCallback()
  await flush()

  assert.equal(container.children.length, 0)
  assert.equal(observer.disconnectCalls, 1)
  assert.equal(observer.observed.length, 1)
})

test('routes callback failures to onError and remains usable', async () => {
  const expected = new Error('network')
  const errors = []
  const { observer } = setup(
    () => {
      throw expected
    },
    { onError: error => errors.push(error) },
  )

  observer.intersect()
  await flush()
  assert.deepEqual(errors, [expected])
  assert.equal(observer.observed.length, 1)

  observer.intersect()
  await flush()
  assert.deepEqual(errors, [expected], 'A duplicate visible record cannot retry a failure')
  observer.intersect(false)
  observer.intersect()
  await flush()
  assert.deepEqual(errors, [expected, expected])
})

test('reports a rejected load without onError and allows another load', async t => {
  const expected = new Error('network')
  const logged = t.mock.method(console, 'error', () => {})
  let attempts = 0
  const { controller, observer } = setup(async () => {
    attempts += 1
    if (attempts === 1) throw expected
  })

  observer.intersect()
  await flush()
  assert.deepEqual(logged.mock.calls.map(call => call.arguments), [
    ['InfiniteScroll callback failed', expected],
  ])
  observer.intersect(false)
  observer.intersect()
  await flush()
  assert.equal(attempts, 2)
  controller.destroy()
})

test('positions the sentinel and rejects invalid public input', () => {
  const { controller, sentinel } = setup()
  controller.updateSentinelPosition(320.5)
  assert.equal(sentinel.style.position, 'absolute')
  assert.equal(sentinel.style.top, '320.5px')

  assert.throws(() => controller.updateSentinelPosition(Number.NaN), RangeError)
  assert.throws(() => controller.setLoading('yes'), TypeError)
  controller.destroy()
  assert.throws(() => controller.updateSentinelPosition(0), /destroyed/)
  assert.throws(() => controller.setLoading(false), /destroyed/)
})

test('validates constructor arguments and environment support', () => {
  assert.throws(() => new InfiniteScroll({}, () => {}), TypeError)
  assert.throws(() => new InfiniteScroll(new FakeElement(), null), TypeError)
  assert.throws(() => setup(() => {}, null), TypeError)
  assert.throws(() => setup(() => {}, []), TypeError)
  assert.throws(() => setup(() => {}, { threshold: -1 }), RangeError)
  assert.throws(() => setup(() => {}, { threshold: Infinity }), RangeError)
  assert.throws(() => setup(() => {}, { sentinel: ' ' }), TypeError)
  assert.throws(() => setup(() => {}, { onError: true }), TypeError)

  const orphan = new FakeElement()
  orphan.ownerDocument = null
  assert.throws(() => new InfiniteScroll(orphan, () => {}), /browser document/)

  const Observer = globalThis.IntersectionObserver
  delete globalThis.IntersectionObserver
  assert.throws(
    () => new InfiniteScroll(new FakeElement(), () => {}),
    /IntersectionObserver/,
  )
  globalThis.IntersectionObserver = Observer
})

test('defers an explicit resume until the current callback settles', async () => {
  let resolveCallback
  let calls = 0
  const pending = new Promise(resolve => { resolveCallback = resolve })
  const { controller, observer, sentinel } = setup(() => {
    calls += 1
    return calls === 1 ? pending : undefined
  })

  observer.intersect()
  controller.setLoading(true)
  controller.setLoading(false)
  observer.intersect()
  assert.equal(calls, 1)
  assert.equal(observer.observed.length, 1)

  resolveCallback()
  await flush()
  assert.deepEqual(observer.unobserved, [sentinel])
  assert.equal(observer.observed.length, 2)
  observer.intersect()
  await flush()
  assert.equal(calls, 2)
  controller.destroy()
})

for (const stop of ['pause', 'end', 'destroy']) {
  test(`does not apply a deferred resume after ${stop}`, async () => {
    let resolveCallback
    const pending = new Promise(resolve => { resolveCallback = resolve })
    const { controller, observer } = setup(() => pending)
    observer.intersect()
    controller.setLoading(true)
    controller.setLoading(false)
    if (stop === 'pause') controller.setLoading(true)
    if (stop === 'destroy') controller.destroy()

    resolveCallback(stop === 'end' ? false : undefined)
    await flush()
    assert.deepEqual(observer.unobserved, [])
    assert.equal(observer.observed.length, 1)
    controller.destroy()
  })
}

for (const deferred of [false, true]) {
  test(`a failed ${deferred ? 'deferred' : 'immediate'} resume allows a later retry`, async t => {
    const failure = new Error('observe failed once')
    const log = t.mock.method(console, 'error', () => {})
    let loads = 0
    const { observer, controller, sentinel } = setup(() => { loads++ })
    t.after(() => controller.destroy())
    const observe = observer.observe.bind(observer)
    observer.observe = () => {
      observer.observe = observe
      throw failure
    }
    if (deferred) observer.intersect()
    controller.setLoading(true)
    if (deferred) {
      controller.setLoading(false)
      await flush()
      assert.equal(log.mock.callCount(), 1)
      assert.equal(log.mock.calls[0].arguments[1], failure)
    } else {
      assert.throws(() => controller.setLoading(false), error => error === failure)
    }
    controller.setLoading(false)
    assert.deepEqual(observer.observed, [sentinel, sentinel])
    observer.intersect()
    await flush()
    assert.equal(loads, deferred ? 2 : 1)
  })
}

test('honors an explicit retry requested by onError', async () => {
  let calls = 0
  const { controller, observer, sentinel } = setup(() => {
    calls += 1
    if (calls === 1) throw new Error('load failed')
  }, {
    onError() {
      controller.setLoading(true)
      controller.setLoading(false)
    },
  })

  observer.intersect()
  await flush()
  assert.deepEqual(observer.unobserved, [sentinel])
  observer.intersect()
  await flush()
  assert.equal(calls, 2)
  controller.destroy()
})

for (const asynchronous of [false, true]) {
  test(`contains ${asynchronous ? 'asynchronous' : 'synchronous'} onError failures and releases the load guard`, async t => {
    const loadError = new Error('load failed')
    const handlerError = new Error('error handler failed')
    const logged = t.mock.method(console, 'error', () => {})
    let calls = 0
    const { controller, observer } = setup(() => {
      calls += 1
      if (calls === 1) throw loadError
    }, {
      onError(error) {
        assert.equal(error, loadError)
        if (asynchronous) return Promise.reject(handlerError)
        throw handlerError
      },
    })

    observer.intersect()
    await flush()
    assert.equal(logged.mock.callCount(), 1)
    assert.equal(logged.mock.calls[0].arguments[1], handlerError)
    observer.intersect(false)
    observer.intersect()
    await flush()
    assert.equal(calls, 2)
    controller.destroy()
  })
}

test('does not let a pending error notification block later loads', async () => {
  let resolveNotification
  const notification = new Promise(resolve => { resolveNotification = resolve })
  let calls = 0
  const { controller, observer } = setup(() => {
    calls += 1
    if (calls === 1) throw new Error('load failed')
  }, { onError: () => notification })

  observer.intersect()
  await flush()
  observer.intersect(false)
  observer.intersect()
  await flush()
  assert.equal(calls, 2)
  resolveNotification()
  controller.destroy()
})

for (const phase of ['constructor', 'observe', 'observe and disconnect']) {
  test(`rolls back DOM and observation when observer ${phase} fails`, t => {
    const expected = new Error(`observer ${phase} failed`)
    const failsDisconnect = phase === 'observe and disconnect'
    const cleanupError = new Error('observer cleanup failed')
    const logger = failsDisconnect ? t.mock.method(console, 'error', () => {}) : undefined
    const originalObserver = globalThis.IntersectionObserver
    t.after(() => { globalThis.IntersectionObserver = originalObserver })
    FakeIntersectionObserver.instances = []
    globalThis.IntersectionObserver = class extends FakeIntersectionObserver {
      constructor(...args) {
        super(...args)
        if (phase === 'constructor') throw expected
      }

      observe(element) {
        super.observe(element)
        throw expected
      }

      disconnect() {
        super.disconnect()
        if (failsDisconnect) throw cleanupError
      }
    }
    const container = new FakeElement()
    const existingItem = new FakeElement()
    container.appendChild(existingItem)

    assert.throws(() => new InfiniteScroll(container, () => {}), error => error === expected)
    assert.deepEqual(container.children, [existingItem])
    if (phase !== 'constructor') {
      assert.equal(FakeIntersectionObserver.instances[0].disconnectCalls, 1)
    }
    if (logger) {
      assert.equal(logger.mock.callCount(), 1)
      assert.equal(logger.mock.calls[0].arguments[1], cleanupError)
    }
  })
}

test('destroy removes the sentinel when a supported observer polyfill fails to disconnect', t => {
  const disconnectError = new Error('observer disconnect failed')
  const originalObserver = globalThis.IntersectionObserver
  t.after(() => { globalThis.IntersectionObserver = originalObserver })
  globalThis.IntersectionObserver = class extends FakeIntersectionObserver {
    disconnect() {
      super.disconnect()
      throw disconnectError
    }
  }

  let callbacks = 0
  const { controller, container, observer, sentinel } = setup(() => { callbacks++ })
  const existingItem = new FakeElement()
  container.appendChild(existingItem)

  assert.ok(container.children.includes(sentinel))
  assert.throws(() => controller.destroy(), error => error === disconnectError)
  assert.deepEqual(container.children, [existingItem])
  assert.doesNotThrow(() => controller.destroy())
  assert.equal(observer.disconnectCalls, 1)
  observer.intersect()
  assert.equal(callbacks, 0)
})

test('uses the container document and browser realm', () => {
  class OtherElement {
    constructor() {
      this.ownerDocument = otherDocument
      this.nodeType = 1
      this.attributes = new Map()
      this.childNodes = []
      this.parentNode = null
      this.style = {}
    }
  }
  for (const property of ['appendChild', 'remove', 'setAttribute', 'children', 'lastChild', 'lastElementChild']) {
    Object.defineProperty(OtherElement.prototype, property,
      Object.getOwnPropertyDescriptor(FakeElement.prototype, property))
  }
  class OtherObserver extends FakeIntersectionObserver {}
  const otherDocument = {
    defaultView: { HTMLElement: OtherElement, IntersectionObserver: OtherObserver },
    createElementNS: () => new OtherElement(),
  }
  const container = new OtherElement()
  const controller = new InfiniteScroll(container, () => {})

  assert.equal(container.children.length, 1)
  assert.equal(container.children[0].ownerDocument, otherDocument)
  assert.ok(FakeIntersectionObserver.instances.at(-1) instanceof OtherObserver)
  controller.destroy()
  assert.equal(container.children.length, 0)
})

test('supports a global observer polyfill when the container window has none', () => {
  const ownerDocument = {
    defaultView: { HTMLElement: FakeElement },
    createElementNS() {
      const element = new FakeElement()
      element.ownerDocument = ownerDocument
      return element
    },
  }
  const container = ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'section')
  const controller = new InfiniteScroll(container, () => {})

  assert.equal(container.lastChild.ownerDocument, ownerDocument)
  assert.ok(FakeIntersectionObserver.instances.at(-1) instanceof FakeIntersectionObserver)
  controller.destroy()
  assert.equal(container.children.length, 0)
})

test('accepts a container created globally and adopted into another document', () => {
  class OwnerElement extends FakeElement {}
  class OwnerObserver extends FakeIntersectionObserver {}
  const ownerDocument = {
    defaultView: { HTMLElement: OwnerElement, IntersectionObserver: OwnerObserver },
    createElementNS() {
      const element = new OwnerElement()
      element.ownerDocument = ownerDocument
      return element
    },
  }
  const container = new FakeElement()
  container.ownerDocument = ownerDocument
  const controller = new InfiniteScroll(container, () => {})

  assert.equal(container.lastChild.ownerDocument, ownerDocument)
  assert.ok(FakeIntersectionObserver.instances.at(-1) instanceof OwnerObserver)
  controller.destroy()
  assert.equal(container.children.length, 0)
})

for (const producer of ['onError', 'default logger', 'onError failure logger']) {
  test(`a fulfilled ${producer} result is ignored without re-inspecting its value`, async t => {
    const loadError = new Error('ordinary load failed')
    const handlerError = new Error('error callback failed')
    const notifications = []
    const reports = []
    let loads = 0
    let reads = 0
    const result = Promise.resolve({
      get then() {
        if (++reads !== 1) throw new Error('ignored error notification value was re-inspected')
        return undefined
      },
    })
    t.mock.method(console, 'error', (...args) => {
      reports.push(args)
      if (producer !== 'onError') return result
    })
    const options = producer === 'default logger' ? {} : {
      onError(error) {
        notifications.push([this, error])
        if (producer === 'onError failure logger') return Promise.reject(handlerError)
        return result
      },
    }
    const { controller, observer } = setup(function () {
      assert.equal(this, controller)
      if (++loads === 1) throw loadError
      return false
    }, options)
    try {
      observer.intersect()
      await flush()
      assert.equal(reads, 1)
      assert.deepEqual(notifications, producer === 'default logger' ? [] : [[controller, loadError]])
      assert.deepEqual(reports, producer === 'default logger'
        ? [['InfiniteScroll callback failed', loadError]]
        : producer === 'onError failure logger' ? [['InfiniteScroll onError failed', handlerError]] : [])
      observer.intersect(false)
      observer.intersect()
      await flush()
      assert.equal(loads, 2)
    } finally {
      controller.destroy()
    }
  })
}

for (const mode of ['throw', 'reject']) test('failing console reporter keeps loading after ' + mode, async t => {
  const loadError = new Error('load failed')
  const handlerError = new Error('error callback failed')
  const logger = t.mock.method(console, 'error', () => {
    const failure = new Error('error logger failed')
    if (mode === 'reject') return Promise.reject(failure)
    throw failure
  })
  let calls = 0
  const { controller, observer } = setup(() => {
    calls += 1
    if (calls === 1) throw loadError
  }, {
    async onError(error) {
      assert.equal(error, loadError)
      throw handlerError
    },
  })

  try {
    observer.intersect()
    await flush()
    assert.equal(logger.mock.callCount(), 1)
    assert.equal(logger.mock.calls[0].arguments[1], handlerError)
    observer.intersect(false)
    observer.intersect()
    await flush()
    assert.equal(calls, 2)
  } finally {
    controller.destroy()
  }
})

test('moving an in-flight sentinel preserves its pending load and the last valid fractional position', async () => {
  let complete
  let calls = 0
  const { observer, controller, sentinel } = setup(() => {
    calls++
    return new Promise(resolve => { complete = resolve })
  })
  observer.intersect()
  await flush()
  controller.updateSentinelPosition(123.5)
  assert.throws(() => controller.updateSentinelPosition(NaN), RangeError)
  assert.equal(sentinel.style.top, '123.5px')
  observer.intersect()
  await flush()
  assert.equal(calls, 1)
  complete(false)
  await flush()
  controller.updateSentinelPosition(0)
  assert.equal(sentinel.style.top, '0px')
  observer.intersect()
  await flush()
  assert.equal(calls, 1)
  controller.destroy()
})

test('a failed observe during resume can be retried without another pause', () => {
  const { controller, observer, sentinel } = setup()
  const original = observer.observe
  const cause = new Error('observe failed')
  controller.setLoading(true)
  observer.observe = () => { throw cause }
  assert.throws(() => controller.setLoading(false), error => error === cause)
  observer.observe = original
  controller.setLoading(false)
  assert.deepEqual(observer.observed, [sentinel, sentinel])
  controller.destroy()
})

test('a deferred observer failure is reported once and leaves resume retryable', async t => {
  const { controller, observer, sentinel } = setup()
  const original = observer.observe
  const cause = new Error('observe failed')
  const errors = []
  t.mock.method(console, 'error', (message, error) => errors.push(error))
  observer.intersect()
  controller.setLoading(true)
  controller.setLoading(false)
  observer.observe = () => { throw cause }
  await flush()
  assert.deepEqual(errors, [cause])
  observer.observe = original
  controller.setLoading(false)
  assert.deepEqual(observer.observed, [sentinel, sentinel])
  controller.destroy()
})

test('a queued entry followed by an exit in the same delivery does not start a stale load', async () => {
  let calls = 0
  const { controller, observer } = setup(() => { calls++ })
  observer.queueIntersection(true)
  observer.queueIntersection(false)
  observer.deliver()
  await flush()
  assert.equal(calls, 0)
  observer.queueIntersection(false)
  observer.queueIntersection(true)
  observer.deliver()
  await flush()
  assert.equal(calls, 1)
  controller.destroy()
})

test('resume restores a sentinel removed or displaced by a paused list render', () => {
  for (const removed of [true, false]) {
    const { controller, observer, container, sentinel } = setup()
    controller.setLoading(true)
    if (removed) sentinel.remove()
    const content = new FakeElement()
    container.appendChild(content)
    controller.setLoading(false)
    assert.deepEqual(container.children, [content, sentinel])
    assert.equal(observer.observed.at(-1), sentinel)
    controller.destroy()
    assert.deepEqual(container.children, [content])
  }
})

test('a failed sentinel move after a load can be retried by resuming', async t => {
  const { controller, observer, container, sentinel } = setup()
  const original = container.appendChild
  const cause = new Error('render failed')
  const errors = []
  t.mock.method(console, 'error', (message, error) => errors.push(error))
  observer.intersect()
  sentinel.remove()
  container.appendChild = () => { throw cause }
  await flush()
  assert.deepEqual(errors, [cause])
  container.appendChild = original
  controller.setLoading(false)
  assert.equal(container.lastChild, sentinel)
  assert.deepEqual(observer.observed, [sentinel, sentinel])
  controller.destroy()
})

test('a rejected asynchronous console report does not escape or block later loads', async t => {
  const logger = t.mock.method(console, 'error', async () => { throw new Error('offline') })
  let calls = 0
  const { controller, observer } = setup(async () => {
    if (++calls === 1) throw new Error('load failed')
  })
  t.after(() => controller.destroy())

  observer.intersect()
  await flush()
  observer.intersect(false)
  observer.intersect()
  await flush()

  assert.equal(logger.mock.callCount(), 1)
  assert.equal(calls, 2)
})

test('destroy during sentinel restoration cannot leave a node in the feed', () => {
  const { controller, container, sentinel } = setup()
  controller.setLoading(true)
  sentinel.remove()
  const append = container.appendChild.bind(container)
  container.appendChild = node => {
    controller.destroy()
    return append(node)
  }
  controller.setLoading(false)
  assert.equal(sentinel.parentNode, null)
})

test('destroy during a polyfill refresh releases even a late observation', () => {
  for (const stage of ['unobserve', 'takeRecords', 'observe']) {
    const { controller, observer, sentinel } = setup()
    let observed = sentinel
    observer.disconnect = () => { observed = null }
    observer[stage] = node => {
      controller.destroy()
      if (stage === 'observe') observed = node
    }
    controller.setLoading(true)
    controller.setLoading(false)
    assert.equal(observed, null, stage)
    assert.equal(sentinel.parentNode, null)
  }
})

test('intersections queued during a load cannot start another load on late delivery', async () => {
  let finish
  let calls = 0
  const { observer, controller } = setup(() => {
    calls++
    if (calls === 1) return new Promise(resolve => { finish = resolve })
  })

  observer.intersect()
  observer.queueIntersection(false)
  observer.queueIntersection(true)
  finish()
  await flush()
  observer.deliver()
  assert.equal(calls, 1)
  observer.intersect(false)
  observer.intersect()
  assert.equal(calls, 2)
  await flush()
  controller.destroy()
})

test('the most recent timestamp wins in a batched delivery, with stable ties', async () => {
  let calls = 0
  const { observer, controller } = setup(() => { calls++ })
  const entry = (time, isIntersecting) => ({ time, isIntersecting })
  try {
    observer.callback([entry(20, false), entry(10, true)])
    await flush()
    assert.equal(calls, 0)
    observer.callback([entry(30, true), entry(25, false)])
    await flush()
    assert.equal(calls, 1)
    observer.callback([entry(40, true), entry(40, false)])
    await flush()
    assert.equal(calls, 1)
  } finally { controller.destroy() }
})

test('resume ignores paused records delivered during unobserve but accepts a fresh synchronous entry', async () => {
  let calls = 0
  const { observer, controller } = setup(() => { calls++ })
  controller.setLoading(true)
  observer.queueIntersection(true)
  const counts = []
  observer.unobserve = () => { observer.deliver(); counts.push(calls) }
  observer.observe = () => { observer.intersect(); counts.push(calls) }
  try {
    controller.setLoading(false)
    await flush()
    assert.deepEqual(counts, [0, 1])
  } finally { controller.destroy() }
})

test('a synchronous observer cannot start a second page during sentinel restoration', async () => {
  let loads = 0
  const { container, controller, observer, sentinel } = setup(() => {
    loads++
    if (loads === 1) container.appendChild(new FakeElement())
  })
  const append = container.appendChild.bind(container)
  container.appendChild = node => {
    if (node === sentinel) observer.intersect()
    return append(node)
  }
  try {
    observer.intersect()
    await flush()
    assert.equal(loads, 1)
    assert.equal(container.lastChild, sentinel)
    observer.intersect(false)
    observer.intersect()
    await flush()
    assert.equal(loads, 2)
  } finally { controller.destroy() }
})

test('synchronous retries cannot recursively reenter a polyfill during observe', async () => {
  let calls = 0
  let observing = false
  let reentered = false
  const { controller, observer } = setup(() => {
    if (++calls < 4) throw new Error('retry')
  }, {
    onError() {
      controller.setLoading(true)
      controller.setLoading(false)
    },
  })
  observer.observe = () => {
    if (observing) reentered = true
    observing = true
    try { observer.intersect() }
    finally { observing = false }
  }
  try {
    observer.intersect()
    await flush()
    assert.equal(calls, 4)
    assert.equal(reentered, false)
  } finally { controller.destroy() }
})

test('late delivery of an intersection queued while restoring the sentinel cannot load twice', async t => {
  let loads = 0
  const { container, controller, observer, sentinel } = setup(() => {
    loads++
    container.appendChild(new FakeElement())
  })
  t.after(() => controller.destroy())
  const append = container.appendChild.bind(container)
  container.appendChild = node => {
    const child = append(node)
    if (node === sentinel) {
      observer.queueIntersection(false)
      observer.queueIntersection(true)
    }
    return child
  }

  observer.intersect()
  await flush()
  observer.deliver()
  assert.equal(loads, 1)
  observer.intersect(false)
  observer.intersect()
  await flush()
  assert.equal(loads, 2)
})

test('destroy during the initial synchronous intersection releases a late registration', async () => {
  const targets = new Set()
  class ImmediateObserver extends FakeIntersectionObserver {
    observe(node) {
      this.intersect()
      targets.add(node)
    }
    disconnect() { targets.clear() }
  }
  const container = new FakeElement()
  container.ownerDocument = { ...document, defaultView: { IntersectionObserver: ImmediateObserver } }
  new InfiniteScroll(container, function () { this.destroy() })

  await flush()
  assert.equal(container.children.length, 0)
  assert.equal(targets.size, 0)
})

test('late disconnect failure cannot mask the initial observation error', t => {
  const registration = new Error('registration failed')
  const cleanup = new Error('late disconnect failed')
  const logger = t.mock.method(console, 'error', () => {})
  class FailingObserver extends FakeIntersectionObserver {
    observe() {
      this.intersect()
      throw registration
    }
    disconnect() {
      super.disconnect()
      if (this.disconnectCalls > 1) throw cleanup
    }
  }
  const container = new FakeElement()
  container.ownerDocument = { ...document, defaultView: { IntersectionObserver: FailingObserver } }
  assert.throws(() => new InfiniteScroll(container, function () { this.destroy() }), error => error === registration)
  assert.equal(logger.mock.calls[0].arguments[1], cleanup)
  assert.equal(container.children.length, 0)
})

test('a failed sentinel move discards a resume requested by the failing host hook', async t => {
  let loads = 0
  const { controller, observer, container, sentinel } = setup(() => { loads++ })
  t.after(() => controller.destroy())
  const errors = []
  t.mock.method(console, 'error', (message, error) => errors.push(error))
  const failure = new Error('insertion failed')
  const append = container.appendChild
  container.appendChild = () => {
    controller.setLoading(true)
    controller.setLoading(false)
    throw failure
  }
  observer.intersect()
  sentinel.remove()
  await flush()
  assert.deepEqual(errors, [failure])

  container.appendChild = append
  observer.observe = () => observer.intersect()
  controller.setLoading(false)
  await flush()
  assert.equal(container.lastChild, sentinel)
  assert.equal(loads, 2, 'one explicit retry should load just one more page')
})

for (const stage of ['takeRecords', 'unobserve', 'observe']) {
  test(`a failed post-load observer refresh discards a resume requested during ${stage}`, async t => {
    let finish
    let loads = 0
    const { controller, observer, container, sentinel } = setup(() => {
      if (++loads === 1) return new Promise(resolve => { finish = resolve })
    })
    t.after(() => controller.destroy())
    const failure = new Error('observer refresh failed')
    const errors = []
    t.mock.method(console, 'error', (message, error) => errors.push(error))

    observer.intersect()
    container.appendChild(new FakeElement())
    const original = observer[stage]
    observer[stage] = () => {
      controller.setLoading(true)
      controller.setLoading(false)
      throw failure
    }
    finish()
    await flush()
    assert.equal(loads, 1)
    assert.deepEqual(errors, [failure])

    observer[stage] = original
    const observe = observer.observe.bind(observer)
    observer.observe = node => { observe(node); observer.intersect() }
    // A single, explicit retry must not inherit the failed refresh's resume.
    controller.setLoading(false)
    await flush()
    assert.equal(container.lastChild, sentinel)
    assert.equal(loads, 2)
  })
}

test('subpixel thresholds use decimal CSS lengths accepted by observer polyfills', () => {
  for (const threshold of [1e-7, 2.75e-9, Number.MIN_VALUE, 0.125]) {
    const { observer, controller } = setup(() => {}, { threshold })
    try {
      // intersection-observer 0.12.2 accepts decimal px values, without exponents.
      const margin = observer.options.rootMargin.split(' ')[2]
      assert.match(margin, /^\d+(?:\.\d+)?px$/)
      assert.equal(Number.parseFloat(margin), threshold)
    } finally { controller.destroy() }
  }
})

test('reattaching a still-visible sentinel does not restart loading until a new visibility episode', async t => {
  let loads = 0
  const { container, controller, observer, sentinel } = setup(() => {
    loads++
    container.appendChild(new FakeElement())
  })
  t.after(() => controller.destroy())
  const entry = (time, isIntersecting) => ({ time, isIntersecting })

  observer.callback([entry(10, true)])
  await flush()
  assert.equal(loads, 1)
  assert.equal(container.lastChild, sentinel)
  // Native implementations can emit fresh true records on reinsertion even
  // though the sentinel never left the visible viewport.
  observer.callback([entry(20, true)])
  observer.callback([entry(30, true)])
  await flush()
  assert.equal(loads, 1)

  // A real exit and reentry (even in a timestamp-reordered batch) must load.
  observer.callback([entry(50, true), entry(40, false)])
  await flush()
  assert.equal(loads, 2)
  observer.callback([entry(60, true)])
  await flush()
  assert.equal(loads, 2)

  // Resume explicitly requests a new observation, even if still visible.
  controller.setLoading(true)
  controller.setLoading(false)
  observer.callback([entry(70, true)])
  await flush()
  assert.equal(loads, 3)
})


for (const append of [false, true]) {
  for (const pendingVisibility of ['inside', 'delivered exit', 'queued exit', 'exit and entry', 'queued exit and entry']) {
    test(`a fresh entry after pending visibility '${pendingVisibility}' ${append ? 'with' : 'without'} sentinel restoration`, async t => {
      let finish
      let loads = 0
      const { container, controller, observer, sentinel } = setup(() => {
        if (++loads === 1) return new Promise(resolve => { finish = resolve })
      })
      t.after(() => controller.destroy())

      observer.intersect(true)
      if (pendingVisibility === 'delivered exit') observer.intersect(false)
      if (pendingVisibility === 'queued exit') observer.queueIntersection(false)
      if (pendingVisibility === 'exit and entry') {
        observer.intersect(false)
        observer.intersect(true)
      }
      if (pendingVisibility === 'queued exit and entry') {
        observer.queueIntersection(false)
        observer.queueIntersection(true)
      }
      if (append) container.appendChild(new FakeElement())
      finish()
      await flush()
      assert.equal(loads, 1, 'no new load before the first post-settlement record')
      assert.equal(container.lastChild, sentinel)
      assert.equal(observer.observed.length, append ? 2 : 1)
      observer.deliver()
      assert.equal(loads, 1, 'a pending record must not start another load')

      observer.intersect(true)
      await flush()
      const hadExited = pendingVisibility === 'delivered exit' || pendingVisibility === 'queued exit'
      assert.equal(loads, hadExited ? 2 : 1, 'only a new observed episode may load')
      observer.intersect(true)
      await flush()
      assert.equal(loads, hadExited ? 2 : 1)
    })
  }
}

test('an exit queued during a pending load re-arms a later real intersection', async t => {
  let finish
  let loads = 0
  const { controller, observer } = setup(() => {
    if (++loads === 1) return new Promise(resolve => { finish = resolve })
  })
  t.after(() => controller.destroy())
  observer.intersect()
  observer.queueIntersection(false)
  finish()
  await flush()
  observer.deliver()
  assert.equal(loads, 1)
  observer.intersect()
  await flush()
  assert.equal(loads, 2)
})

for (const append of [false, true]) {
  for (const reenter of [false, true]) {
    for (const fail of [false, true]) {
      test(`post-load drain ${fail ? 'failure' : 'success'} (${append ? 'moved' : 'unchanged'} sentinel, reentry=${reenter}) isolates independent feeds`, async t => {
        let finishA, finishB
        let loadsA = 0, loadsB = 0
        const a = setup(() => {
          if (++loadsA === 1) return new Promise(resolve => { finishA = resolve })
        })
        const secondContainer = new FakeElement()
        const secondController = new InfiniteScroll(secondContainer, () => {
          if (++loadsB === 1) return new Promise(resolve => { finishB = resolve })
        })
        const secondObserver = FakeIntersectionObserver.instances[1]
        const secondSentinel = secondContainer.lastChild
        t.after(() => { a.controller.destroy(); secondController.destroy() })
        const failure = new Error('one failed host record drain')
        const errors = []
        t.mock.method(console, 'error', (message, error) => errors.push(error))

        a.observer.intersect()
        secondObserver.intersect()
        for (const observer of [a.observer, secondObserver]) {
          observer.queueIntersection(false)
          observer.queueIntersection(true)
        }
        if (append) a.container.appendChild(new FakeElement())

        // A supported observer polyfill can fail once while discarding
        // records produced by the still-running callback.
        if (fail) {
          const takeRecords = a.observer.takeRecords
          a.observer.takeRecords = function () {
            this.takeRecords = takeRecords
            if (reenter) {
              a.controller.setLoading(true)
              a.controller.setLoading(false)
            }
            throw failure
          }
        }
        const observe = a.observer.observe.bind(a.observer)
        if (reenter) a.observer.observe = node => { observe(node); a.observer.intersect() }

        finishA()
        finishB()
        await flush()
        assert.deepEqual(errors, fail ? [failure] : [])
        assert.deepEqual([loadsA, loadsB], [1, 1], 'no resume requested by the failing drain may start a load')

        // These observations belong to the previous in-flight loads,
        // even if the failed drain could not consume them.
        a.observer.deliver()
        secondObserver.deliver()
        await flush()
        assert.deepEqual([loadsA, loadsB], [1, 1], 'late delivery cannot load a stale second page')

        a.observer.observe = node => { observe(node); a.observer.intersect() }
        a.controller.setLoading(false)
        await flush()
        if (!fail) {
          assert.deepEqual([loadsA, loadsB], [1, 1], 'an already active feed needs a genuine new episode')
          a.observer.intersect(false)
          a.observer.intersect(true)
          await flush()
        }
        assert.deepEqual([loadsA, loadsB], [2, 1], 'exactly one retry or new episode for the affected feed')
        assert.equal(a.container.lastChild, a.sentinel)
        assert.equal(secondContainer.lastChild, secondSentinel)
        assert.equal(a.sentinel.style.minHeight, '1px')
        assert.equal(a.sentinel.style.minWidth, '1px')

        secondObserver.intersect(false)
        secondObserver.intersect(true)
        await flush()
        assert.deepEqual([loadsA, loadsB], [2, 2], 'the independent feed remains usable')
        assert.deepEqual(errors, fail ? [failure] : [])
      })
    }
  }
}

test('post-load drain failure is paused before the logger requests an explicit retry', async t => {
  let finish
  let loads = 0
  const { controller, observer } = setup(() => {
    if (++loads === 1) return new Promise(resolve => { finish = resolve })
  })
  t.after(() => controller.destroy())
  const failure = new Error('one failed host record drain')
  const errors = []
  t.mock.method(console, 'error', (message, error) => {
    errors.push(error)
    // An explicit retry requested after the failure was reported is not
    // the invalid pending resume from inside the failing observer hook.
    controller.setLoading(false)
  })

  observer.intersect()
  const takeRecords = observer.takeRecords
  observer.takeRecords = function () {
    this.takeRecords = takeRecords
    throw failure
  }
  const observe = observer.observe.bind(observer)
  observer.observe = node => { observe(node); observer.intersect() }
  finish()
  await flush()

  assert.deepEqual(errors, [failure])
  assert.equal(loads, 2)
})

test('captures initial sentinel minima in its owner realm after append and before observing', () => {
  const calls = []
  const container = new FakeElement()
  const ownerDocument = {
    createElementNS() {
      const element = new FakeElement()
      element.ownerDocument = ownerDocument
      return element
    },
    defaultView: {
      HTMLElement: FakeElement,
      IntersectionObserver: FakeIntersectionObserver,
      getComputedStyle(element) {
        calls.push(['style', this === ownerDocument.defaultView, element === container.lastChild,
          FakeIntersectionObserver.instances.at(-1).observed.length])
        return { minWidth: '8px', minHeight: '10%' }
      },
      CSS: { supports: (property, value) => property === 'min-height' && value === 'max(1px, 10%)' },
    },
  }
  container.ownerDocument = ownerDocument
  const controller = new InfiniteScroll(container, () => false)
  const sentinel = container.lastChild
  try {
    assert.deepEqual(calls, [['style', true, true, 0]])
    assert.equal(sentinel.style.minWidth, undefined, 'preserve a larger authored pixel minimum')
    assert.equal(sentinel.style.minHeight, 'max(1px, 10%)', 'retain relative minimum and one-pixel floor')
    assert.deepEqual(FakeIntersectionObserver.instances.at(-1).observed, [sentinel])
  } finally { controller.destroy() }
  assert.equal(container.lastChild, null)
})

test('an unavailable computed-style read still uses the default sentinel floor', () => {
  const container = new FakeElement()
  container.ownerDocument = {
    ...document, defaultView: {
      HTMLElement: FakeElement, IntersectionObserver: FakeIntersectionObserver,
      getComputedStyle() { throw new Error('Style is unavailable') },
    },
  }
  const controller = new InfiniteScroll(container, () => false)
  const sentinel = container.lastChild
  try {
    assert.equal(sentinel.style.minWidth, '1px')
    assert.equal(sentinel.style.minHeight, '1px')
    assert.deepEqual(FakeIntersectionObserver.instances.at(-1).observed, [sentinel])
  } finally { controller.destroy() }
})

test('reports the original onError rejection even if its native promise shadows then', async t => {
  const reported = []
  t.mock.method(console, 'error', (...args) => reported.push(args))
  const failure = new Error('notification failed')
  const { observer, controller } = setup(() => { throw new Error('load failed') }, {
    onError: () => Object.assign(Promise.reject(failure), { then: undefined }),
  })

  t.after(() => controller.destroy())
  observer.intersect()
  await flush()
  assert.deepEqual(reported, [['InfiniteScroll onError failed', failure]])
})

test('a custom error notification can report a nested rejection without blocking a retry', async t => {
  const reported = []
  const failure = new Error('delivery failed')
  t.mock.method(console, 'error', (...args) => reported.push(args))
  let loads = 0
  const { observer, controller } = setup(() => {
    if (++loads === 1) throw new Error('load failed')
    return false
  }, {
    onError: () => ({ then(resolve) { resolve(Promise.reject(failure)) } }),
  })
  t.after(() => controller.destroy())

  observer.intersect()
  await flush()
  observer.intersect(false)
  observer.intersect()
  await flush()
  assert.deepEqual(reported, [['InfiniteScroll onError failed', failure]])
  assert.equal(loads, 2)
})
