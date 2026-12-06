import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockVisit = vi.fn()
const mockCall = vi.fn()
const mockAuthenticate = vi.fn(async () => ({
  registerCallback: vi.fn(async () => {}),
  visit: mockVisit,
  call: mockCall,
}))

vi.mock('capnweb', () => ({
  newWebSocketRpcSession: vi.fn(() => ({ authenticate: mockAuthenticate })),
}))

class FakeIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

async function loadClient() {
  vi.resetModules()
  ;(globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__ = true
  ;(globalThis as any).IntersectionObserver = FakeIntersectionObserver
  ;(window as any).scrollTo = vi.fn()
  ;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => {
    cb(0)
    return 1
  }
  const mod = await import('../src/client')
  vi.spyOn(mod.__beamClientInternals.api, 'visit').mockImplementation((...args: any[]) => mockVisit(...args))
  return mod.__beamClientInternals
}

function failingStream(error: unknown): ReadableStream<any> {
  return new ReadableStream({
    start(controller) {
      controller.error(error)
    },
  })
}

function visitResponse(url: string, body: string) {
  return {
    url,
    finalUrl: url,
    status: 200,
    mode: 'visit',
    target: 'body',
    title: 'Page',
    documentHtml: `<html><head><title>Page</title></head><body>${body}</body></html>`,
    assetSignature: '',
    scroll: 'reset',
  }
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function setScrollY(value: number) {
  Object.defineProperty(window, 'scrollY', { value, configurable: true })
}

describe('page-leaving error suppression', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    mockCall.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(async () => {
    window.dispatchEvent(new Event('pageshow'))
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.restoreAllMocks()
  })

  it('shows the toast for a real stream failure', async () => {
    await loadClient()
    mockCall.mockResolvedValue(failingStream(new Error('boom')))
    document.body.innerHTML = '<button id="b" beam-action="submit">Go</button>'

    document.querySelector<HTMLElement>('#b')!.click()
    await flush()

    expect(document.querySelector('.toast-error, [class*="toast"]')).not.toBeNull()
  })

  it('skips the toast and flags the error as leaving after pagehide', async () => {
    await loadClient()
    const detail = vi.fn()
    window.addEventListener('beam:action-error', (e) => detail((e as CustomEvent).detail))
    mockCall.mockResolvedValue(failingStream(new Error('WritableStream RPC stub was disposed')))
    document.body.innerHTML = '<button id="b" beam-action="submit">Go</button>'

    window.dispatchEvent(new Event('pagehide'))
    document.querySelector<HTMLElement>('#b')!.click()
    await flush()

    expect(document.querySelector('[class*="toast"]')).toBeNull()
    expect(detail).toHaveBeenCalledWith(expect.objectContaining({ action: 'submit', leaving: true }))
  })

  it('treats beforeunload as leaving unless the unload is cancelled', async () => {
    await loadClient()
    mockCall.mockResolvedValue(failingStream(new Error('boom')))
    document.body.innerHTML = '<button id="b" beam-action="submit">Go</button>'

    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    document.querySelector<HTMLElement>('#b')!.click()
    await flush()
    expect(document.querySelector('[class*="toast"]')).toBeNull()

    // A dirty-form prompt the user declines: navigation cancelled, errors matter again
    window.dispatchEvent(new Event('pageshow'))
    const cancel = (ev: Event) => ev.preventDefault()
    window.addEventListener('beforeunload', cancel)
    window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    window.removeEventListener('beforeunload', cancel)
    await new Promise((r) => setTimeout(r, 5))
    mockCall.mockResolvedValue(failingStream(new Error('boom')))
    document.querySelector<HTMLElement>('#b')!.click()
    await flush()
    expect(document.querySelector('[class*="toast"]')).not.toBeNull()
  })

  it('shows toasts again after a bfcache restore', async () => {
    await loadClient()
    mockCall.mockResolvedValue(failingStream(new Error('boom')))
    document.body.innerHTML = '<button id="b" beam-action="submit">Go</button>'

    window.dispatchEvent(new Event('pagehide'))
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    document.querySelector<HTMLElement>('#b')!.click()
    await flush()

    expect(document.querySelector('[class*="toast"]')).not.toBeNull()
  })
})

describe('back navigation through visits', () => {
  beforeEach(() => {
    // Listeners from earlier module instances stay attached and log visit fallbacks
    vi.spyOn(console, 'error').mockImplementation(() => {})
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    sessionStorage.clear()
    mockVisit.mockReset()
    history.replaceState(null, '', '/list')
    setScrollY(0)
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.restoreAllMocks()
  })

  it('marks the landing entry as a Beam entry', async () => {
    await loadClient()
    expect(history.state).toMatchObject({ beamVisit: true, target: 'body' })
  })

  it('restores loaded list items and scroll position on a Back visit', async () => {
    const internals = await loadClient()
    document.body.innerHTML = `
      <div id="list"><div beam-item-id="1">Item 1</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `
    // Simulate pages loaded via load-more, then leaving for the detail page
    document.querySelector('#list')!.innerHTML = Array.from({ length: 5 }, (_, i) =>
      `<div beam-item-id="${i + 1}">Item ${i + 1}</div>`).join('')
    setScrollY(480)
    internals.saveScrollState('#list', 'loadMore')

    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/item/1', '<h1>Detail</h1>'))
    await internals.performVisit('http://localhost:3000/item/1', { mode: 'visit', target: 'body', replace: false })
    expect(document.body.textContent).toContain('Detail')

    // Back: server renders the first page of the list again
    history.replaceState({ beamVisit: true, url: '/list', mode: 'visit', target: 'body', scrollY: 480 }, '', '/list')
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', `
      <div id="list"><div beam-item-id="1">Item 1</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `))
    await internals.performVisit('http://localhost:3000/list', {
      mode: 'visit', target: 'body', replace: true, restore: true,
    })

    expect(document.querySelectorAll('#list [beam-item-id]').length).toBe(5)
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 480)
  })

  it('restores the stored scroll position of a plain page on Back', async () => {
    const internals = await loadClient()
    history.replaceState({ beamVisit: true, url: '/plain', mode: 'visit', target: 'body', scrollY: 320 }, '', '/plain')
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/plain', '<h1>Plain</h1>'))

    await internals.performVisit('http://localhost:3000/plain', {
      mode: 'visit', target: 'body', replace: true, restore: true,
    })

    expect(document.body.textContent).toContain('Plain')
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 320)
    expect(history.state.scrollY).toBe(320)
  })

  it('does not restore saved list state on a fresh forward visit', async () => {
    const internals = await loadClient()
    document.body.innerHTML = `
      <div id="list"><div beam-item-id="1">Item 1</div><div beam-item-id="2">Item 2</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `
    internals.saveScrollState('#list', 'loadMore')
    history.replaceState({ beamVisit: true, url: '/home', mode: 'visit', target: 'body' }, '', '/home')
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', `
      <div id="list"><div beam-item-id="1">Item 1</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `))
    history.replaceState(null, '', '/list')

    await internals.performVisit('http://localhost:3000/list', { mode: 'visit', target: 'body', replace: false })

    expect(document.querySelectorAll('#list [beam-item-id]').length).toBe(1)
  })

  it('keeps the loaded pages of the list being left when the next page has the same list', async () => {
    const internals = await loadClient()
    document.body.innerHTML = `
      <div id="list"><div beam-item-id="1">Item 1</div><div beam-item-id="2">Item 2</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `
    internals.saveScrollState('#list', 'loadMore')
    // A filtered view of the same list: the address bar still says /list while it is applied
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list?sort=new', `
      <div id="list"><div beam-item-id="9">Item 9</div></div>
      <button beam-load-more beam-action="loadMore" beam-target="#list"></button>
    `))

    await internals.performVisit('http://localhost:3000/list?sort=new', { mode: 'visit', target: 'body', replace: false })

    expect(sessionStorage.getItem('beam_scroll_/list_loadMore')).not.toBeNull()
  })

  it('handles popstate to the landing entry as a visit', async () => {
    await loadClient()
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', '<h1>First</h1>'))

    history.pushState({ beamVisit: true, url: '/other', mode: 'visit', target: 'body' }, '', '/other')
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
    history.replaceState({ beamVisit: true, url: '/list', mode: 'visit', target: 'body' }, '', '/list')
    mockVisit.mockClear()
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', '<h1>First</h1>'))
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
    await flush()

    expect(mockVisit).toHaveBeenCalled()
    expect(document.body.textContent).toContain('First')
  })
})

describe('revalidating a cached preview', () => {
  const listPage = (count: number) => `
    <main><div id="list">${Array.from({ length: count }, (_, i) => `<div beam-item-id="${i + 1}">Item ${i + 1}</div>`).join('')}
    <button beam-load-more beam-infinite beam-action="loadMore" beam-target="#list" beam-data-offset="${count}"></button></div></main>`

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    document.body.innerHTML = ''
    document.head.innerHTML = ''
    sessionStorage.clear()
    mockVisit.mockReset()
    history.replaceState(null, '', '/list')
    setScrollY(0)
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.restoreAllMocks()
  })

  async function cacheListPage(internals: any) {
    const link = document.createElement('a')
    link.setAttribute('beam-visit', '')
    link.href = 'http://localhost:3000/list'
    document.body.append(link)
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', listPage(1)))
    await internals.prefetchVisit(link)
  }

  it('keeps every loaded page and the scroll position when the fresh Back response arrives', async () => {
    const internals = await loadClient()
    await cacheListPage(internals)
    document.body.innerHTML = listPage(5)
    internals.saveScrollState('#list', 'loadMore')
    history.replaceState({ beamVisit: true, url: '/list', mode: 'visit', target: 'body', scrollY: 480 }, '', '/list')

    let release!: (value: unknown) => void
    mockVisit.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const visit = internals.performVisit('http://localhost:3000/list', {
      mode: 'visit', target: 'body', replace: true, preview: true, restore: true,
    })
    await flush()
    expect(document.querySelectorAll('#list [beam-item-id]').length).toBe(5)

    setScrollY(500) // the reader scrolled a little while the fresh response was on its way
    ;(window.scrollTo as any).mockClear()
    release(visitResponse('http://localhost:3000/list', listPage(1)))
    await visit

    expect(document.querySelectorAll('#list [beam-item-id]').length).toBe(5)
    expect(document.querySelector('#list [beam-load-more]')!.getAttribute('beam-data-offset')).toBe('5')
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 500)
    expect((document.querySelector('#list') as HTMLElement).style.opacity).not.toBe('0')
  })

  it('returns to the saved position when the fresh response lands before the restore frame', async () => {
    const internals = await loadClient()
    await cacheListPage(internals)
    document.body.innerHTML = listPage(5)
    internals.saveScrollState('#list', 'loadMore')
    history.replaceState({ beamVisit: true, url: '/list', mode: 'visit', target: 'body', scrollY: 480 }, '', '/list')

    // Hold every frame until both responses are applied
    const frames: FrameRequestCallback[] = []
    ;(globalThis as any).requestAnimationFrame = (cb: FrameRequestCallback) => { frames.push(cb); return 1 }
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/list', listPage(1)))
    await internals.performVisit('http://localhost:3000/list', {
      mode: 'visit', target: 'body', replace: true, preview: true, restore: true,
    })
    ;(window.scrollTo as any).mockClear()
    while (frames.length) frames.shift()!(0)

    expect(document.querySelectorAll('#list [beam-item-id]').length).toBe(5)
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 480)
  })

  it('keeps the viewport and does not move focus again on a plain page', async () => {
    const internals = await loadClient()
    const link = document.createElement('a')
    link.setAttribute('beam-visit', '')
    link.href = 'http://localhost:3000/page'
    document.body.append(link)
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/page', '<main>Preview</main>'))
    await internals.prefetchVisit(link)

    let release!: (value: unknown) => void
    mockVisit.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const visit = internals.performVisit('http://localhost:3000/page', { mode: 'visit', target: 'body', replace: false, preview: true })
    await flush()
    expect(document.body.textContent).toContain('Preview')

    setScrollY(900)
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    ;(window.scrollTo as any).mockClear()
    release(visitResponse('http://localhost:3000/page', '<main>Fresh</main>'))
    await visit

    expect(document.body.textContent).toContain('Fresh')
    expect(window.scrollTo).toHaveBeenLastCalledWith(0, 900)
    expect(focus).not.toHaveBeenCalled()
  })

  it('focuses the new page without scrolling it', async () => {
    const internals = await loadClient()
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/next', '<main>Next</main>'))
    await internals.performVisit('http://localhost:3000/next', { mode: 'visit', target: 'body', replace: false })
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('observes the infinite-scroll sentinel of a restored list', async () => {
    const observe = vi.spyOn(FakeIntersectionObserver.prototype, 'observe')
    const internals = await loadClient()
    document.body.innerHTML = listPage(3)
    document.querySelector('#list [beam-infinite]')!.setAttribute('beam-observed', '')
    internals.saveScrollState('#list', 'loadMore')
    document.body.innerHTML = listPage(1)
    observe.mockClear()

    expect(internals.restoreScrollState(0)).toBe(true)
    const sentinel = document.querySelector('#list [beam-infinite]')
    expect(sentinel!.getAttribute('beam-data-offset')).toBe('3')
    expect(observe).toHaveBeenCalledWith(sentinel)
  })
})

describe('visit preloads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    document.body.innerHTML = ''
    mockVisit.mockReset()
    history.replaceState(null, '', '/')
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  const linkTo = (path: string) => {
    const link = document.createElement('a')
    link.setAttribute('beam-visit', '')
    link.href = `http://localhost:3000${path}`
    link.textContent = path
    document.body.append(link)
    return link
  }

  it('a click on a link that is still preloading reuses that response', async () => {
    const internals = await loadClient()
    let release!: (value: unknown) => void
    mockVisit.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const preload = internals.prefetchVisit(linkTo('/a'))
    const visit = internals.performVisit('http://localhost:3000/a', { mode: 'visit', target: 'body', replace: false, preview: true })
    release(visitResponse('http://localhost:3000/a', '<main>A</main>'))
    await Promise.all([preload, visit])

    expect(mockVisit).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('A')
  })

  it('runs at most three preloads at once', async () => {
    const internals = await loadClient()
    mockVisit.mockReturnValue(new Promise(() => {}))
    for (const path of ['/1', '/2', '/3', '/4', '/5']) void internals.prefetchVisit(linkTo(path))
    await flush()
    expect(mockVisit).toHaveBeenCalledTimes(3)
  })

  it('preloads a hovered link only after the pointer rests on it', async () => {
    vi.useFakeTimers()
    await loadClient()
    mockVisit.mockReturnValue(new Promise(() => {}))
    const passing = linkTo('/passing')
    const resting = linkTo('/resting')
    passing.dispatchEvent(new MouseEvent('mouseenter'))
    passing.dispatchEvent(new MouseEvent('mouseleave', { relatedTarget: resting }))
    resting.dispatchEvent(new MouseEvent('mouseenter'))
    vi.advanceTimersByTime(59)
    expect(mockVisit).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(mockVisit).toHaveBeenCalledTimes(1)
    expect(mockVisit.mock.calls[0][0]).toBe('http://localhost:3000/resting')
  })
})

describe('modal and drawer focus', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    document.body.className = ''
    mockVisit.mockReset()
    history.replaceState(null, '', '/')
  })

  afterEach(async () => {
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.restoreAllMocks()
  })

  it('names the modal from its heading and keeps Tab inside it', async () => {
    const internals = await loadClient()
    internals.openModal('<h2>Choose a size</h2><button id="a">A</button><button id="b">B</button>')
    const dialog = document.getElementById('modal-content')!
    expect(dialog.getAttribute('aria-labelledby')).toBe(dialog.querySelector('h2')!.id)

    document.getElementById('b')!.focus()
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    document.getElementById('b')!.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(true)
    expect(document.activeElement!.id).toBe('a')

    const back = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    document.getElementById('a')!.dispatchEvent(back)
    expect(document.activeElement!.id).toBe('b')
  })

  it('returns focus to the control that opened it', async () => {
    const internals = await loadClient()
    document.body.innerHTML = '<button id="open">Open</button>'
    const opener = document.getElementById('open')!
    opener.focus()
    internals.openModal('<p>Hi</p><button>Close</button>')
    expect(document.activeElement).not.toBe(opener)
    internals.closeModal()
    expect(document.activeElement).toBe(opener)
  })

  it('keeps the original launcher when a drawer replaces a modal', async () => {
    const internals = await loadClient()
    document.body.innerHTML = '<button id="open">Open</button>'
    const opener = document.getElementById('open')!
    opener.focus()
    internals.openModal('<button>In modal</button>')
    internals.openDrawer('<button>In drawer</button>')
    internals.closeDrawer()
    expect(document.activeElement).toBe(opener)
  })

  it('a page visit drops an open modal and its body lock', async () => {
    const internals = await loadClient()
    internals.openModal('<a href="/next">Next</a>')
    expect(document.body.classList.contains('modal-open')).toBe(true)
    let release!: (value: unknown) => void
    mockVisit.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const visit = internals.performVisit('http://localhost:3000/next', { mode: 'visit', target: 'body', replace: false })
    // closed as soon as the visit starts, not when the next page arrives
    expect(document.body.classList.contains('modal-open')).toBe(false)
    expect(document.getElementById('modal-backdrop')).toBeNull()
    release(visitResponse('http://localhost:3000/next', '<main>Next page</main>'))
    await visit
    expect(document.body.classList.contains('modal-open')).toBe(false)
    expect(document.getElementById('modal-backdrop')).toBeNull()
    expect(document.body.textContent).toContain('Next page')
  })
})

describe('beam:visit-applied', () => {
  afterEach(async () => {
    document.body.innerHTML = ''
    await flush()
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    vi.restoreAllMocks()
  })

  it('fires when the cached preview is on screen and again for the fresh page', async () => {
    const internals = await loadClient()
    mockVisit.mockReset()
    history.replaceState(null, '', '/')
    const link = document.createElement('a')
    link.setAttribute('beam-visit', '')
    link.href = 'http://localhost:3000/p'
    document.body.append(link)
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/p', '<main>Preview</main>'))
    await internals.prefetchVisit(link)

    const applied: any[] = []
    const onApplied = (e: Event) => applied.push({ ...(e as CustomEvent).detail, text: document.body.textContent })
    window.addEventListener('beam:visit-applied', onApplied)
    mockVisit.mockResolvedValueOnce(visitResponse('http://localhost:3000/p', '<main>Fresh</main>'))
    await internals.performVisit('http://localhost:3000/p', { mode: 'visit', target: 'body', replace: false, preview: true })
    window.removeEventListener('beam:visit-applied', onApplied)

    expect(applied.map((d) => [d.cached, d.text])).toEqual([[true, 'Preview'], [false, 'Fresh']])
  })
})
