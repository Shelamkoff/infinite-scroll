// Leave room for browsers that store pixel margins as signed 32-bit integers.
const MAX_ROOT_MARGIN = 2 ** 30

// Older observer polyfills parse decimal CSS lengths but reject exponents.
function bottomMargin(threshold) {
  const [digits, exponent] = String(Math.min(threshold, MAX_ROOT_MARGIN)).split('e-')
  if (exponent === undefined) return `${digits}px`
  return `0.${'0'.repeat(Number(exponent) - 1)}${digits.replace('.', '')}px`
}

// Adoption changes ownerDocument without changing the original prototype.
// An HTMLElement-specific native accessor recognizes nodes across realms.
function hasHTMLElementBrand(value, view) {
  const prototype = view.HTMLElement?.prototype ?? globalThis.HTMLElement?.prototype
  const getTitle = prototype && Object.getOwnPropertyDescriptor(prototype, 'title')?.get
  if (!getTitle) return false
  try {
    Reflect.apply(getTitle, value, [])
    return true
  } catch {
    return false
  }
}

// Resolve authored minima only after the sentinel is attached to its initial
// containing block. Keep larger resolved pixel declarations untouched; for
// relative lengths preserve their expression while enforcing the 1px floor.
function applySentinelMinimum(sentinel, view) {
  let minWidth, minHeight
  try {
    const computed = view.getComputedStyle?.(sentinel)
    minWidth = computed?.minWidth
    minHeight = computed?.minHeight
  } catch {
    // A detached document or a partial DOM polyfill may not provide CSSOM.
  }
  for (const [property, cssProperty, minimum] of [
    ['minWidth', 'min-width', minWidth],
    ['minHeight', 'min-height', minHeight],
  ]) {
    if (minimum?.endsWith('px') && Number.parseFloat(minimum) >= 1) continue
    const relative = minimum && !minimum.endsWith('px') ? `max(1px, ${minimum})` : null
    sentinel.style[property] = relative && view.CSS?.supports?.(cssProperty, relative) ? relative : '1px'
  }
}

// Observe native promises directly, including foreign promises and ones
// with an overridden then. Only custom thenables need assimilation.
function observeNotification(result, onFailure) {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return
  try {
    Reflect.apply(Promise.prototype.then, result, [() => {}, onFailure])
  } catch {
    Promise.resolve(result).then(() => {}, onFailure)
  }
}

/** @param {string} message @param {unknown} error */
function reportError(message, error) {
  try {
    const result = console.error(message, error)
    observeNotification(result, () => {})
  } catch {
    // A host logger must not reject the observer task.
  }
}

/**
 * Infinite-scroll controller backed by IntersectionObserver.
 *
 * The controller appends an invisible sentinel to the container and invokes
 * the callback when that sentinel approaches the viewport.
 */
export class InfiniteScroll {
  /** @type {HTMLElement | null} */
  #container

  /** @type {HTMLElement | null} */
  #sentinel

  /** @type {IntersectionObserver | null} */
  #observer

  /** @type {boolean} */
  #inFlight = false

  /** @type {boolean} */
  #paused = false

  /** @type {boolean} */
  #resumePending = false

  #refreshing = false

  #intersecting = false

  /** @type {boolean} */
  #destroyed = false

  /** @type {((this: InfiniteScroll) => boolean | void | Promise<boolean | void>) | null} */
  #callback

  /** @type {((this: InfiniteScroll, error: unknown) => void) | undefined} */
  #onError

  /**
   * @param {HTMLElement} container
   * @param {(this: InfiniteScroll) => boolean | void | Promise<boolean | void>} callback
   * @param {{
   *   threshold?: number,
   *   sentinel?: string,
   *   onError?: (this: InfiniteScroll, error: unknown) => void
   * }} [options]
   */
  constructor(container, callback, options = {}) {
    const ownerDocument = container?.ownerDocument
    const view = ownerDocument?.defaultView ?? globalThis
    const isOwnerElement = typeof view.HTMLElement === 'function' && container instanceof view.HTMLElement
    const isGlobalElement = typeof globalThis.HTMLElement === 'function' && container instanceof globalThis.HTMLElement
    if (!isOwnerElement && !isGlobalElement && !hasHTMLElementBrand(container, view)) {
      throw new TypeError('InfiniteScroll container must be an HTMLElement')
    }
    if (typeof callback !== 'function') {
      throw new TypeError('InfiniteScroll callback must be a function')
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('InfiniteScroll options must be an object')
    }
    if (!ownerDocument) {
      throw new Error('InfiniteScroll requires a browser document')
    }
    const Observer = view.IntersectionObserver ?? globalThis.IntersectionObserver
    if (typeof Observer !== 'function') {
      throw new Error('InfiniteScroll requires IntersectionObserver support')
    }

    const {
      threshold = 200,
      sentinel = 'infinite-scroll-sentinel',
      onError,
    } = options

    if (!Number.isFinite(threshold) || threshold < 0) {
      throw new RangeError('InfiniteScroll threshold must be a finite number greater than or equal to 0')
    }
    if (typeof sentinel !== 'string' || sentinel.trim() === '') {
      throw new TypeError('InfiniteScroll sentinel must be a non-empty CSS class name')
    }
    if (onError !== undefined && typeof onError !== 'function') {
      throw new TypeError('InfiniteScroll onError must be a function')
    }

    this.#callback = callback
    this.#onError = onError
    this.#container = container
    // XML documents can host HTML feeds, but createElement() there has no HTML namespace.
    this.#sentinel = ownerDocument.createElementNS('http://www.w3.org/1999/xhtml', 'div')
    this.#sentinel.className = sentinel.trim()
    this.#sentinel.setAttribute('aria-hidden', 'true')
    this.#observer = new Observer(
      entries => {
        if (this.#refreshing) return
        if (this.#recordIntersection(entries)) {
          void this.#trigger().catch(error => {
            reportError('InfiniteScroll observer update failed', error)
          })
        }
      },
      { rootMargin: `0px 0px ${bottomMargin(threshold)} 0px` },
    )
    try {
      container.appendChild(this.#sentinel)
      // A zero-area marker can sit beyond the rounded maximum scroll
      // offset of a fractional-height feed. Preserve larger authored minima.
      applySentinelMinimum(this.#sentinel, view)
      this.#observe(this.#observer)
    } catch (error) {
      try {
        this.destroy()
      } catch (cleanupError) {
        reportError('InfiniteScroll rollback failed', cleanupError)
      }
      throw error
    }
  }

  /**
   * Move the sentinel in an absolute-positioned layout.
   * @param {number} top
   */
  updateSentinelPosition(top) {
    this.#assertActive()
    if (!Number.isFinite(top) || top < 0) {
      throw new RangeError('Sentinel position must be a finite number greater than or equal to 0')
    }
    this.#sentinel.style.position = 'absolute'
    this.#sentinel.style.top = `${top}px`
  }

  /**
   * Pause or resume automatic callback invocation.
   * @param {boolean} value
   */
  setLoading(value) {
    this.#assertActive()
    if (typeof value !== 'boolean') {
      throw new TypeError('Loading state must be a boolean')
    }

    const wasPaused = this.#paused
    this.#paused = value
    if (value) {
      this.#resumePending = false
    } else if (wasPaused) {
      if (this.#inFlight) {
        this.#resumePending = true
      } else {
        this.#refreshObserver()
      }
    }
  }

  /** Disconnect the observer and remove its sentinel. Idempotent. */
  destroy() {
    if (this.#destroyed) return
    this.#destroyed = true
    this.#resumePending = false
    const observer = this.#observer
    const sentinel = this.#sentinel
    this.#observer = null
    this.#sentinel = null
    this.#container = null
    this.#callback = null
    this.#onError = undefined
    try {
      observer.disconnect()
    } finally {
      sentinel.remove()
    }
  }

  async #trigger() {
    if (this.#destroyed || this.#paused || this.#inFlight) return
    this.#inFlight = true
    // An in-flight callback owns its error notification even after destroy().
    const onError = this.#onError

    try {
      const shouldContinue = await this.#callback()
      if (shouldContinue === false) {
        this.#paused = true
      }
    } catch (error) {
      if (onError) {
        try {
          // Discard fulfillment; these callbacks only report failures.
          observeNotification(Reflect.apply(onError, this, [error]), handlerError => {
            reportError('InfiniteScroll onError failed', handlerError)
          })
        } catch (handlerError) {
          reportError('InfiniteScroll onError failed', handlerError)
        }
      } else {
        reportError('InfiniteScroll callback failed', error)
      }
      // A synchronous throw skips the await above. Let observe() unwind
      // before a retry requested by onError can synchronously notify again.
      if (this.#resumePending) await Promise.resolve()
    } finally {
      // A polyfill can report an intersection synchronously when the
      // sentinel moves. Keep this load active until the move is complete.
      try {
        if (!this.#destroyed && (!this.#resumePending || this.#paused)) {
          if (!this.#paused && this.#container.lastChild !== this.#sentinel) {
            // Reparenting can make an observer report a synthetic exit and
            // entry. Observe the settled layout without starting a new episode.
            this.#refreshObserver(false)
          } else {
            this.#restoreSentinel()
            if (!this.#destroyed && !this.#paused && !this.#resumePending) {
              try {
                // Record visibility, but do not load from entries queued
                // while the previous callback was running.
                this.#recordIntersection(this.#observer.takeRecords?.() ?? [])
              } catch (error) {
                // A failed drain leaves visibility from the old load unknown.
                // Discard any resume requested by the failing host hook and
                // require an explicit retry, as for a failed refresh.
                this.#resumePending = false
                this.#paused = true
                reportError('InfiniteScroll observer update failed', error)
              }
            }
          }
        }
      } finally {
        this.#inFlight = false
      }
      const shouldResume = this.#resumePending
      this.#resumePending = false
      if (shouldResume && !this.#destroyed && !this.#paused) {
        this.#refreshObserver()
      }
    }
  }

  /** @param {IntersectionObserverEntry[]} entries */
  #recordIntersection(entries) {
    if (entries.length === 0) return false
    // Prefer observation time. For ties or untimed polyfill records,
    // keep the last entry in delivery order. A batch that ends inside after
    // an exit is a new episode, even if the previous delivery ended inside.
    let latest = entries[0]
    let exited = !latest.isIntersecting
    for (let i = 1; i < entries.length; i++) {
      if (!(entries[i].time < latest.time)) latest = entries[i]
      if (!entries[i].isIntersecting) exited = true
    }
    const entered = latest.isIntersecting && (!this.#intersecting || exited)
    this.#intersecting = latest.isIntersecting
    return entered
  }

  #restoreSentinel() {
    try {
      const container = this.#container
      const sentinel = this.#sentinel
      if (container.lastChild === sentinel || this.#destroyed) return
      try {
        container.appendChild(sentinel)
      } finally {
        // The host can finish appending after a synchronous destroy().
        if (this.#destroyed && sentinel.parentNode) sentinel.remove()
      }
    } catch (error) {
      // A retry after this failed move must not inherit a resume requested
      // by the host while the append was still in progress.
      this.#resumePending = false
      this.#paused = true
      throw error
    }
  }

  /** @param {IntersectionObserver} observer */
  #observe(observer) {
    try {
      observer.observe(this.#sentinel)
    } finally {
      // A synchronous polyfill may finish registration after destroy().
      if (this.#destroyed) {
        try {
          observer.disconnect()
        } catch (error) {
          reportError('InfiniteScroll rollback failed', error)
        }
      }
    }
  }

  #refreshObserver(restartEpisode = true) {
    if (this.#refreshing) return
    this.#refreshing = true
    try {
      const observer = this.#observer
      if (!restartEpisode) {
        // Preserve the last real visibility before moving the sentinel.
        // Queued exits during loading re-arm the next post-load entry.
        this.#recordIntersection(observer.takeRecords?.() ?? [])
        if (this.#destroyed) return
      }
      observer.unobserve(this.#sentinel)
      if (this.#destroyed) return
      // Unobserving does not remove entries queued before the pause.
      observer.takeRecords?.()
      if (this.#destroyed) return
      // A render while paused may have replaced all the container children.
      this.#restoreSentinel()
      if (this.#destroyed || this.#paused) return
      // Discard any records from the detached sentinel before observing the
      // settled layout. Only an explicit resume re-arms a visible sentinel.
      observer.takeRecords?.()
      if (this.#destroyed || this.#paused) return
      if (restartEpisode) this.#intersecting = false
      this.#refreshing = false
      this.#observe(observer)
    } catch (error) {
      // A failed refresh cancels any resume requested during that attempt.
      // Keep the observer paused so a later explicit resume can retry it.
      this.#resumePending = false
      this.#paused = true
      throw error
    } finally {
      this.#refreshing = false
    }
  }

  #assertActive() {
    if (this.#destroyed) {
      throw new Error('InfiniteScroll instance has been destroyed')
    }
  }
}
