import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { chromium, firefox, webkit } from 'playwright'

const browsers = { chromium, firefox, webkit }
const names = (process.env.INFINITE_SCROLL_BROWSERS ?? 'chromium').split(',')
let server
let url

before(async () => {
  const routes = new Map(await Promise.all([
    ['/browser-tests/fixture.html', 'text/html'],
    ['/demo.html', 'text/html'],
    ['/browser-tests/fixture.js', 'text/javascript'],
    ['/src/index.js', 'text/javascript'],
    ['/src/InfiniteScroll.js', 'text/javascript'],
  ].map(async ([path, type]) => [path, { type, body: await readFile(new URL(`..${path}`, import.meta.url)) }])))
  server = createServer((request, response) => {
    const route = routes.get(request.url)
    response.writeHead(route ? 200 : 404, {
      'Content-Type': route?.type ?? 'text/plain',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    })
    response.end(route?.body ?? 'Not found')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = `http://127.0.0.1:${server.address().port}/browser-tests/fixture.html`
})

after(async () => {
  if (server?.listening) {
    const closed = once(server, 'close')
    server.close()
    await closed
  }
})

for (const name of names) {
  if (!browsers[name]) throw new Error(`Unknown browser: ${name}`)
  describe(name, () => {
    let browser

    before(async () => {
      const options = { headless: true }
      if (name === 'chromium' && process.env.INFINITE_SCROLL_CHROMIUM_EXECUTABLE) {
        options.executablePath = process.env.INFINITE_SCROLL_CHROMIUM_EXECUTABLE
        options.args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
      }
      if (name === 'firefox' && process.env.INFINITE_SCROLL_FIREFOX_DISABLE_SANDBOX === '1') {
        options.env = { ...process.env, MOZ_DISABLE_CONTENT_SANDBOX: '1' }
      }
      if (name === 'webkit' && process.env.INFINITE_SCROLL_WEBKIT_EXECUTABLE) {
        options.executablePath = process.env.INFINITE_SCROLL_WEBKIT_EXECUTABLE
        const bin = dirname(options.executablePath)
        options.env = {
          ...process.env,
          WEBKIT_EXEC_PATH: bin,
          WEBKIT_INJECTED_BUNDLE_PATH: resolve(bin, '../lib'),
          WEBKIT_INSPECTOR_RESOURCES_PATH: resolve(bin, '../share'),
          LD_LIBRARY_PATH: process.env.INFINITE_SCROLL_WEBKIT_LIBRARY_PATH ?? process.env.LD_LIBRARY_PATH ?? '',
        }
      }
      browser = await browsers[name].launch(options)
      console.log(`Browser under test: ${name} ${browser.version()}`)
    })

    after(async () => { await browser?.close() })

    async function check(run) {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } })
      page.setDefaultTimeout(5000)
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      try {
        await page.goto(url)
        await page.waitForFunction(() => typeof globalThis.InfiniteScroll === 'function')
        await run(page)
        await page.evaluate(() => nextFrames())
        assert.deepEqual(errors, [], 'No uncaught browser errors or promise rejections')
        assert.deepEqual(await page.evaluate(() => policyViolations), [])
      } finally {
        await page.close()
      }
    }

    test('demo keeps its paused status when a pending batch finishes', async () => {
      const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
      try {
        await page.goto(new URL('/demo.html', url).href)
        await page.waitForFunction(() => document.body.dataset.status === 'pass')
        await page.evaluate(() => {
          const status = document.querySelector('#status')
          // Pause as soon as the real observer starts loading, before its timer settles.
          const watcher = new MutationObserver(() => {
            if (status.textContent !== 'Loading next batch…') return
            watcher.disconnect()
            document.querySelector('#toggle').click()
          })
          watcher.observe(status, { childList: true })
          window.scrollTo(0, document.documentElement.scrollHeight)
        })
        await page.waitForFunction(() => document.querySelectorAll('#feed article').length === 20)
        assert.equal(await page.locator('#toggle').textContent(), 'Resume')
        assert.equal(await page.locator('#status').textContent(), 'Loading paused')
        await page.locator('#toggle').click()
        assert.equal(await page.locator('#toggle').textContent(), 'Pause')
        assert.equal(await page.locator('#status').textContent(), '20 items loaded')
      } finally {
        await page.close()
      }
    })

    test('regular load and error callbacks receive the controller, not the options object', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          const marker = new Error('test load failure')
          let loadReceiver
          globalThis.controller = new InfiniteScroll(feed, function () {
            loadReceiver = this
            throw marker
          }, { onError(error) {
            globalThis.receivers = [loadReceiver === controller, this === controller, error === marker]
          } })
        })
        try {
          await page.waitForFunction(() => Array.isArray(globalThis.receivers))
          assert.deepEqual(await page.evaluate(() => receivers), [true, true, true])
        } finally {
          await page.evaluate(() => controller.destroy())
        }
      })
    })

    test('a very large finite threshold still loads an item below the viewport', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            return false
          }, { threshold: 1e21 })
        })
        try {
          await page.waitForFunction(() => loads === 1)
        } finally {
          await page.evaluate(() => controller.destroy())
        }
      })
    })

    test('scrolling loads successive pages, keeps the sentinel last and stops at the end', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          document.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            addItem(feed, 900)
            return loads < 3
          }, { threshold: 100 })
          watchSentinel(feed)
        })
        await page.waitForFunction(() => intersections.at(-1) === false)
        for (let expected = 1; expected <= 3; expected += 1) {
          await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
          await page.waitForFunction(count => loads === count, expected)
          assert.equal(await page.evaluate(() => feed.lastElementChild.className), 'infinite-scroll-sentinel')
          await page.waitForFunction(() => intersections.at(-1) === false)
        }
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
        await page.waitForFunction(() => intersections.at(-1) === true)
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 3)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('keeps the sentinel after text-only content appended by the callback', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          feed.style.cssText = 'width:320px;font:16px/20px monospace'
          document.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.textNode = document.createTextNode('Text-only page content. '.repeat(100))
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            feed.appendChild(textNode)
            return false
          }, { threshold: 100 })
          globalThis.sentinel = feed.lastElementChild
          watchSentinel(feed)
        })
        await page.waitForFunction(() => intersections.at(-1) === false)
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
        await page.waitForFunction(() => loads === 1)
        const result = await page.evaluate(() => {
          const range = document.createRange()
          range.selectNodeContents(textNode)
          return {
            sentinelLast: feed.lastChild === sentinel,
            sentinelTop: sentinel.getBoundingClientRect().top,
            textBottom: range.getBoundingClientRect().bottom,
          }
        })
        assert.equal(result.sentinelLast, true, 'The sentinel must follow all content, including text nodes')
        assert.ok(result.sentinelTop >= result.textBottom, 'The sentinel must be below the rendered text')
        await page.evaluate(() => controller.destroy())
      })
    })

    test('a sentinel that stays visible does not create an automatic request loop', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          document.body.appendChild(feed)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            addItem(feed, 10)
          })
        })
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('repeated intersections during a pending load never start concurrent requests', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.activeLoads = 0
          globalThis.maxActiveLoads = 0
          globalThis.release = undefined
          globalThis.controller = new InfiniteScroll(feed, async () => {
            loads += 1
            activeLoads += 1
            maxActiveLoads = Math.max(maxActiveLoads, activeLoads)
            if (loads === 1) await new Promise(resolve => { globalThis.release = resolve })
            activeLoads -= 1
            return loads < 2
          }, { threshold: 100 })
          watchSentinel(feed)
        })
        await page.waitForFunction(() => intersections.at(-1) === false)
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
        await page.waitForFunction(() => loads === 1 && intersections.at(-1) === true)
        for (let crossing = 0; crossing < 8; crossing += 1) {
          await page.evaluate(() => scrollTo(0, 0))
          await page.waitForFunction(() => intersections.at(-1) === false)
          await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
          await page.waitForFunction(() => intersections.at(-1) === true)
        }
        await page.evaluate(() => release())
        await page.waitForFunction(() => activeLoads === 0)
        await page.evaluate(() => nextFrames())
        assert.deepEqual(await page.evaluate(() => ({ loads, maxActiveLoads })), { loads: 1, maxActiveLoads: 1 })
        await page.evaluate(() => scrollTo(0, 0))
        await page.waitForFunction(() => intersections.at(-1) === false)
        await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
        await page.waitForFunction(() => loads === 2)
        assert.equal(await page.evaluate(() => maxActiveLoads), 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('a real exit during a load is retained when appended content moves the sentinel', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          document.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.release = undefined
          globalThis.controller = new InfiniteScroll(feed, async () => {
            loads += 1
            if (loads === 1) {
              await new Promise(resolve => { globalThis.release = resolve })
              addItem(feed, 900)
            }
            return loads < 2
          }, { threshold: 100 })
          globalThis.sentinel = feed.lastElementChild
          watchSentinel(feed)
        })
        try {
          await page.waitForFunction(() => intersections.at(-1) === false)
          await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
          await page.waitForFunction(() => loads === 1 && intersections.at(-1) === true)
          await page.evaluate(() => scrollTo(0, 0))
          await page.waitForFunction(() => intersections.at(-1) === false)
          await page.evaluate(() => nextFrames())
          await page.evaluate(async () => {
            release()
            // The async callback and controller settle in microtasks before
            // the next observation; scroll only after sentinel restoration.
            await Promise.resolve()
            await Promise.resolve()
            if (feed.children.length !== 3 || feed.lastChild !== sentinel) {
              throw new Error('Expected the settled layout before scrolling')
            }
            scrollTo(0, document.body.scrollHeight)
          })
          await page.waitForFunction(() => loads === 2)
          await page.evaluate(() => nextFrames())
          assert.equal(await page.evaluate(() => loads), 2)
        } finally {
          await page.evaluate(() => controller.destroy())
        }
      })
    })

    test('an explicit pause and resume during a pending load is honored after it settles', async () => {
      await check(async page => {
        await page.evaluate(() => {
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          globalThis.loads = 0
          globalThis.release = undefined
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            if (loads === 1) return new Promise(resolve => { globalThis.release = resolve })
            return false
          })
        })
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => {
          controller.setLoading(true)
          controller.setLoading(false)
        })
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 1, 'Pending loads must not overlap')
        await page.evaluate(() => release())
        await page.waitForFunction(() => loads === 2)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('destroying a pending load removes its sentinel and cannot reattach it on rejection', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          document.body.appendChild(feed)
          addItem(feed, 20)
          globalThis.errors = []
          globalThis.rejectLoad = undefined
          globalThis.controller = new InfiniteScroll(feed, () => new Promise((resolve, reject) => {
            globalThis.rejectLoad = reject
          }), { onError: error => errors.push(error.message) })
        })
        await page.waitForFunction(() => typeof rejectLoad === 'function')
        await page.evaluate(() => {
          controller.destroy()
          controller.destroy()
          rejectLoad(new Error('late load failure'))
        })
        await page.waitForFunction(() => errors.length === 1)
        assert.deepEqual(await page.evaluate(() => ({
          errors, items: feed.children.length, sentinels: document.querySelectorAll('.infinite-scroll-sentinel').length,
        })), { errors: ['late load failure'], items: 1, sentinels: 0 })
      })
    })

    for (const asynchronous of [false, true]) {
      test(`${asynchronous ? 'rejected' : 'throwing'} error handlers do not leak unhandled rejections`, async () => {
        await check(async page => {
          await page.evaluate(asyncHandler => {
            const feed = document.createElement('section')
            document.body.appendChild(feed)
            globalThis.handled = []
            const fail = error => {
              handled.push(error.message)
              throw new Error('error handler failure')
            }
            globalThis.controller = new InfiniteScroll(feed, () => {
              throw new Error('load failure')
            }, { onError: asyncHandler ? async error => fail(error) : fail })
          }, asynchronous)
          await page.waitForFunction(() => handled.length === 1)
          assert.deepEqual(await page.evaluate(() => handled), ['load failure'])
          await page.evaluate(() => controller.destroy())
        })
      })
    }

    test('accepts an HTMLElement from a same-origin iframe and observes its viewport', async () => {
      await check(async page => {
        await page.evaluate(async () => {
          const frame = document.createElement('iframe')
          frame.style.cssText = 'width:400px;height:240px;border:0'
          const loaded = new Promise(resolve => { frame.onload = resolve })
          frame.src = 'about:blank'
          document.body.appendChild(frame)
          await loaded
          globalThis.frameWindow = frame.contentWindow
          const feed = frame.contentDocument.createElement('section')
          frame.contentDocument.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => { loads += 1; return false }, { threshold: 0 })
          globalThis.sentinelDocumentMatches = feed.lastElementChild.ownerDocument === frame.contentDocument
        })
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 0)
        assert.equal(await page.evaluate(() => sentinelDocumentMatches), true)
        await page.evaluate(() => frameWindow.scrollTo(0, frameWindow.document.body.scrollHeight))
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('an HTML feed in an SVG document can load, position and remove its sentinel', async () => {
      await check(async page => {
        await page.route('**/feed.svg', route => route.fulfill({
          contentType: 'image/svg+xml',
          body: `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150">
            <foreignObject width="300" height="150">
              <section xmlns="http://www.w3.org/1999/xhtml" id="feed" style="position:relative"/>
            </foreignObject>
          </svg>`,
        }))
        await page.evaluate(async () => {
          const frame = document.createElement('iframe')
          const loaded = new Promise(resolve => { frame.onload = resolve })
          frame.src = '/feed.svg'
          document.body.appendChild(frame)
          await loaded
          globalThis.feed = frame.contentDocument.getElementById('feed')
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => { loads += 1; return false }, { threshold: 0 })
          controller.updateSentinelPosition(10)
        })
        await page.waitForFunction(() => loads === 1)
        assert.deepEqual(await page.evaluate(() => {
          const marker = feed.lastElementChild
          const position = marker.getBoundingClientRect().top - feed.getBoundingClientRect().top
          controller.destroy()
          return [position, feed.childElementCount]
        }), [10, 0])
      })
    })

    test('accepts an HTMLElement adopted into a same-origin iframe and observes its current viewport', async () => {
      await check(async page => {
        await page.evaluate(async () => {
          const frame = document.createElement('iframe')
          frame.style.cssText = 'width:400px;height:240px;border:0'
          const loaded = new Promise(resolve => { frame.onload = resolve })
          frame.src = 'about:blank'
          document.body.appendChild(frame)
          await loaded
          globalThis.frameWindow = frame.contentWindow
          const feed = document.createElement('section')
          frame.contentDocument.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => { loads += 1; return false }, { threshold: 0 })
          globalThis.sentinelDocumentMatches = feed.lastElementChild.ownerDocument === frame.contentDocument
        })
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 0)
        assert.equal(await page.evaluate(() => sentinelDocumentMatches), true)
        await page.evaluate(() => frameWindow.scrollTo(0, frameWindow.document.body.scrollHeight))
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('accepts finite fractional and large preloading distances', async () => {
      await check(async page => {
        const errors = await page.evaluate(() => {
          const errors = []
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          for (const threshold of [1e-7, 1e21]) {
            try {
              new InfiniteScroll(feed, () => false, { threshold }).destroy()
            } catch (error) {
              errors.push({ threshold, message: error.message })
            }
          }
          return errors
        })
        assert.deepEqual(errors, [])
      })
    })

    test('observes an HTMLElement adopted between sibling frames in its destination viewport', async () => {
      await check(async page => {
        await page.evaluate(async () => {
          async function makeFrame() {
            const frame = document.createElement('iframe')
            frame.style.cssText = 'width:400px;height:240px;border:0'
            const loaded = new Promise(resolve => { frame.onload = resolve })
            frame.src = 'about:blank'
            document.body.appendChild(frame)
            await loaded
            return frame
          }
          const [source, destination] = await Promise.all([makeFrame(), makeFrame()])
          const feed = source.contentDocument.createElement('section')
          destination.contentDocument.body.appendChild(feed)
          addItem(feed, 1400)
          globalThis.frameWindow = destination.contentWindow
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => { loads += 1; return false }, { threshold: 0 })
          globalThis.sentinelDocumentMatches = feed.lastElementChild.ownerDocument === destination.contentDocument
        })
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 0)
        assert.equal(await page.evaluate(() => sentinelDocumentMatches), true)
        await page.evaluate(() => frameWindow.scrollTo(0, frameWindow.document.body.scrollHeight))
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('rejects an SVG container without inserting a sentinel', async () => {
      await check(async page => {
        const result = await page.evaluate(() => {
          const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
          document.body.appendChild(svg)
          let rejected = false
          try {
            new InfiniteScroll(svg, () => false).destroy()
          } catch (error) {
            rejected = error instanceof TypeError
          }
          return { rejected, children: svg.childElementCount }
        })
        assert.deepEqual(result, { rejected: true, children: 0 })
      })
    })

    test('absolute-positioned sentinels follow updated layout heights', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.feed = document.createElement('section')
          feed.style.cssText = 'position:relative;height:1400px'
          document.body.appendChild(feed)
          globalThis.loads = 0
          globalThis.height = 1400
          globalThis.controller = new InfiniteScroll(feed, () => {
            loads += 1
            height += 900
            feed.style.height = `${height}px`
            controller.updateSentinelPosition(height)
            return loads < 2
          }, { threshold: 100 })
          controller.updateSentinelPosition(height)
          watchSentinel(feed)
        })
        await page.waitForFunction(() => intersections.at(-1) === false)
        for (let expected = 1; expected <= 2; expected += 1) {
          await page.evaluate(() => scrollTo(0, document.body.scrollHeight))
          await page.waitForFunction(count => loads === count, expected)
          await page.waitForFunction(() => intersections.at(-1) === false)
        }
        assert.equal(await page.evaluate(() => feed.lastElementChild.style.top), '3200px')
        await page.evaluate(() => controller.destroy())
      })
    })

    for (const mode of ['normal', 'absolute']) {
      test(`fractional ${mode} sentinel remains reachable at the true scroll bottom`, async () => {
        await check(async page => {
          const receipts = await page.evaluate(async mode => {
            const reports = []
            const settle = async () => { await nextFrames(); await nextFrames() }
            for (const inFrame of [false, true]) for (const direction of ['ltr', 'rtl']) {
              for (const height of [640.25, 640, 640.484375, 640.5, 640.75, 641.25]) {
                const frame = inFrame ? document.createElement('iframe') : null
                if (frame) { frame.style.cssText = 'width:600px;height:400px;border:0'; document.body.append(frame) }
                const doc = frame?.contentDocument ?? document
                const scroller = doc.createElement('div'), feed = doc.createElement('section')
                scroller.style.cssText = 'width:320px;height:120px;overflow:auto;overflow-anchor:none'
                feed.style.position = 'relative'
                feed.dir = direction
                scroller.append(feed)
                doc.body.append(scroller)
                const item = addItem(feed, height)
                if (mode === 'absolute') {
                  feed.style.height = `${height}px`
                  item.style.position = 'absolute'
                }
                const original = item.getBoundingClientRect()
                const previousExtent = scroller.scrollHeight
                let calls = 0, visible = null
                const threshold = direction === 'rtl' ? 200 : 0
                const controller = new InfiniteScroll(feed, () => { calls++; return calls < 2 }, { threshold })
                if (mode === 'absolute') controller.updateSentinelPosition(height)
                const sentinel = feed.lastElementChild
                const observer = new doc.defaultView.IntersectionObserver(entries => {
                  visible = entries.at(-1).isIntersecting
                }, { rootMargin: `0px 0px ${threshold}px 0px` })
                observer.observe(sentinel)
                try {
                  await settle()
                  const retained = item.getBoundingClientRect()
                  const contentUnchanged = original.top === retained.top && original.left === retained.left
                    && original.width === retained.width && original.height === retained.height
                  const extentAdded = scroller.scrollHeight - previousExtent
                  const start = calls
                  scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 4
                  await settle()
                  const beforeBottom = calls
                  scroller.scrollTop = scroller.scrollHeight
                  await settle()
                  const box = sentinel.getBoundingClientRect(), feedBox = feed.getBoundingClientRect()
                  const boundary = scroller.getBoundingClientRect().top + scroller.clientHeight
                  const atBottom = calls
                  const intersected = visible
                  await settle()
                  const afterStable = calls
                  if (calls === 1) {
                    controller.setLoading(true)
                    controller.setLoading(false)
                    await settle()
                  }
                  reports.push({ inFrame, direction, mode, height, start, beforeBottom, atBottom,
                    afterStable, afterResume: calls, intersected, extentAdded, contentUnchanged,
                    top: box.top - feedBox.top, gapToBoundary: box.top - boundary,
                    width: box.width, heightActual: box.height,
                    noHorizontalOverflow: scroller.scrollWidth === scroller.clientWidth,
                    position: sentinel.style.top })
                } finally {
                  controller.destroy()
                  observer.disconnect()
                  scroller.remove()
                  frame?.remove()
                }
              }
            }
            return reports
          }, mode)
          assert.equal(receipts.length, 24)
          for (const result of receipts) {
            assert.equal(result.start, 0, JSON.stringify(result))
            assert.equal(result.beforeBottom, 0, JSON.stringify(result))
            assert.equal(result.intersected, true, JSON.stringify(result))
            assert.equal(result.atBottom, 1, JSON.stringify(result))
            assert.equal(result.afterStable, 1, JSON.stringify(result))
            assert.equal(result.afterResume, 2, JSON.stringify(result))
            assert.ok(result.width >= 1 && result.heightActual >= 1, JSON.stringify(result))
            assert.ok(result.extentAdded >= 0 && result.extentAdded <= 1, JSON.stringify(result))
            assert.ok(result.contentUnchanged && result.noHorizontalOverflow, JSON.stringify(result))
            assert.ok(Math.abs(result.top - result.height) < .02, JSON.stringify(result))
            if (mode === 'absolute') assert.ok(Math.abs(parseFloat(result.position) - result.height) < .001, JSON.stringify(result))
          }
        })
      })
    }

    test('the default sentinel extent does not override a larger custom CSS box', async () => {
      await check(async page => {
        const result = await page.evaluate(async () => {
          const style = document.createElement('style')
          style.textContent = '.custom-sentinel { width: 8px; height: 7px; }'
          document.head.append(style)
          const scroller = document.createElement('div'), feed = document.createElement('section')
          scroller.style.cssText = 'width:320px;height:120px;overflow:auto'
          scroller.append(feed)
          document.body.append(scroller)
          feed.style.cssText = 'position:relative;height:640.25px;direction:rtl'
          let calls = 0
          const controller = new InfiniteScroll(feed, () => { calls++; return false }, { threshold: 0, sentinel: 'custom-sentinel' })
          controller.updateSentinelPosition(640.25)
          try {
            await nextFrames()
            scroller.scrollTop = scroller.scrollHeight
            await nextFrames()
            await nextFrames()
            const sentinel = feed.lastElementChild, box = sentinel.getBoundingClientRect()
            return { width: box.width, height: box.height, calls, top: sentinel.style.top,
              noHorizontalOverflow: scroller.scrollWidth === scroller.clientWidth }
          } finally { controller.destroy(); scroller.remove(); style.remove() }
        })
        assert.deepEqual(result, { width: 8, height: 7, calls: 1, top: '640.25px', noHorizontalOverflow: true })
      })
    })


    for (const inFrame of [false, true]) for (const mode of ['flow', 'absolute']) {
      test(`authored sentinel minima and one-pixel floor survive reflow (${inFrame ? 'iframe' : 'main'}, ${mode})`, async () => {
        await check(async page => {
          const rows = await page.evaluate(async ({ inFrame, mode }) => {
            const frame = inFrame ? document.createElement('iframe') : null
            if (frame) {
              frame.style.cssText = 'width:300px;height:220px;border:0'
              document.body.append(frame)
              await nextFrames()
            }
            const doc = frame?.contentDocument ?? document
            const results = []
            const waitFor = async predicate => {
              for (let attempt = 0; attempt < 30; attempt++) {
                if (predicate()) return true
                await nextFrames()
              }
              return false
            }
            try {
              for (const [kind, declarations] of [
                ['fixed-min', 'min-width:8px;min-height:7px'],
                ['percentage-min', 'min-width:10%;min-height:10%'],
                ['calculated-min', 'min-width:calc(10% - 5px);min-height:calc(10% - 5px)'],
                ['subpixel-min', 'min-width:.25px;min-height:.75px'],
                ['zero-min', 'min-width:0;min-height:0'],
                ['invalid-negative-min', 'min-width:-4px;min-height:-3px'],
                ['auto-min', 'min-width:auto;min-height:auto'],
                ['larger-box', 'width:8px;height:7px'],
              ]) {
                const style = doc.head.appendChild(doc.createElement('style'))
                style.textContent = '.authored-sentinel {width:0;height:0;' + declarations + '}'
                const feed = doc.body.appendChild(doc.createElement('section'))
                feed.style.cssText = 'box-sizing:content-box;position:relative;width:120px;height:100px;overflow:auto'
                addItem(feed, 420.7)
                let calls = 0
                const controller = new InfiniteScroll(feed, () => { calls++; return false }, {
                  threshold: 0, sentinel: 'authored-sentinel',
                })
                const sentinel = feed.lastChild
                const size = () => {
                  const box = sentinel.getBoundingClientRect()
                  return [box.width, box.height]
                }
                try {
                  if (mode === 'absolute') controller.updateSentinelPosition(420.7)
                  const initial = size()
                  await nextFrames()
                  const before = calls
                  feed.scrollTop = feed.scrollHeight
                  const reached = await waitFor(() => calls === 1)
                  // Resize the same containing block, not the sentinel or its
                  // authored stylesheet. Percentage minima must follow it.
                  feed.style.width = '220px'; feed.style.height = '160px'
                  const expanded = size()
                  feed.style.width = '5px'; feed.style.height = '5px'
                  const contracted = size()
                  feed.style.width = '120px'; feed.style.height = '100px'
                  feed.scrollTop = feed.scrollHeight
                  await nextFrames()
                  const paused = calls
                  controller.setLoading(false)
                  const retried = await waitFor(() => calls === 2)
                  results.push({ kind, initial, expanded, contracted, before, reached, paused, retried,
                    owner: sentinel.ownerDocument === doc, last: feed.lastChild === sentinel })
                } finally {
                  controller.destroy()
                  if (feed.children.length !== 1) throw Error('Sentinel was not removed')
                  feed.remove(); style.remove()
                }
              }
              return results
            } finally { frame?.remove() }
          }, { inFrame, mode })
          const dimensions = {
            'fixed-min': [[8, 7], [8, 7], [8, 7]],
            'percentage-min': [[12, 10], [22, 16], [1, 1]],
            'calculated-min': [[7, 5], [17, 11], [1, 1]],
            'subpixel-min': [[1, 1], [1, 1], [1, 1]],
            'zero-min': [[1, 1], [1, 1], [1, 1]],
            'invalid-negative-min': [[1, 1], [1, 1], [1, 1]],
            'auto-min': [[1, 1], [1, 1], [1, 1]],
            'larger-box': [[8, 7], [8, 7], [8, 7]],
          }
          for (const row of rows) {
            assert.deepEqual(row, {
              kind: row.kind, initial: dimensions[row.kind][0], expanded: dimensions[row.kind][1],
              contracted: dimensions[row.kind][2], before: 0, reached: true, paused: 1, retried: true,
              owner: true, last: true,
            }, row.kind)
          }
        })
      })
    }

    test('loads at the visible boundary of a nested scroll container', async () => {
      await check(async page => {
        await page.evaluate(() => {
          globalThis.scroller = document.createElement('div')
          scroller.style.cssText = 'height:320px;overflow:auto'
          const feed = document.createElement('section')
          scroller.appendChild(feed)
          document.body.appendChild(scroller)
          addItem(feed, 800)
          globalThis.loads = 0
          globalThis.controller = new InfiniteScroll(feed, () => { loads += 1; return false })
        })
        await page.evaluate(() => nextFrames())
        assert.equal(await page.evaluate(() => loads), 0)
        await page.evaluate(() => { scroller.scrollTop = scroller.scrollHeight })
        await page.waitForFunction(() => loads === 1)
        await page.evaluate(() => controller.destroy())
      })
    })

    test('repeated teardown disconnects observers and preserves content under strict CSP', async context => {
      await check(async page => {
        const result = await page.evaluate(() => {
          const feed = document.createElement('section')
          document.body.appendChild(feed)
          const content = document.createElement('article')
          content.textContent = '<img src=x onerror=alert(1)>'
          feed.appendChild(content)
          const activeObservers = new Set()
          const NativeObserver = IntersectionObserver
          globalThis.IntersectionObserver = class extends NativeObserver {
            constructor(...args) { super(...args); activeObservers.add(this) }
            disconnect() { super.disconnect(); activeObservers.delete(this) }
          }
          const started = performance.now()
          for (let cycle = 0; cycle < 500; cycle += 1) {
            const controller = new InfiniteScroll(feed, () => false, { sentinel: '<img src=x onerror=alert(1)>' })
            controller.destroy()
            controller.destroy()
          }
          const elapsedMilliseconds = performance.now() - started
          globalThis.IntersectionObserver = NativeObserver
          return {
            children: feed.children.length,
            content: feed.textContent,
            images: feed.querySelectorAll('img').length,
            observers: activeObservers.size,
            elapsedMilliseconds,
          }
        })
        const { elapsedMilliseconds, ...state } = result
        assert.deepEqual(state, {
          children: 1, content: '<img src=x onerror=alert(1)>', images: 0, observers: 0,
        })
        context.diagnostic(`500 create/destroy cycles: ${elapsedMilliseconds.toFixed(1)} ms; no remaining sentinels or observers`)
      })
    })
  })
}
