export interface InfiniteScrollOptions {
  /** Pixels from the bottom to trigger callback. Default: 200. */
  threshold?: number
  /** CSS class for the sentinel element. Default: 'infinite-scroll-sentinel'. */
  sentinel?: string
  /** Receives callback errors. Errors are logged when this handler is omitted. */
  onError?: (this: InfiniteScroll, error: unknown) => void
}

export class InfiniteScroll {
  constructor(
    container: HTMLElement,
    callback: (this: InfiniteScroll) => boolean | void | Promise<boolean | void>,
    options?: InfiniteScrollOptions,
  )
  updateSentinelPosition(top: number): void
  setLoading(value: boolean): void
  destroy(): void
}
