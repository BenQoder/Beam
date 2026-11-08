import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootstrapBeamConnection, withBootstrappedSocket } from '../src/connection-bootstrap'
import { BEAM_VERSION } from '../src/version'

const registry = Symbol.for('@benqoder/beam/connection-bootstrap/v1')
const state = () => (globalThis as any)[registry]
const endpoint = 'ws://localhost:3000/beam'
const token = 'opaque-token-A'
const page = () => `<meta name="beam-auto-connect" content="true"><meta name="beam-endpoint" content="/beam"><meta name="beam-token" content="${token}">`
const expiry = (milliseconds: number) => btoa(JSON.stringify({ exp: Date.now() + milliseconds })) + '.signature'
let online = true, visibility: DocumentVisibilityState = 'visible'
let constructorFailure = false
let marks: ReturnType<typeof vi.fn>

class LocalSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  static sockets: LocalSocket[] = []
  static constructions: string[] = []
  readonly url: string
  readyState = LocalSocket.CONNECTING
  send = vi.fn()
  close = vi.fn((_code?: number, _reason?: string) => { this.readyState = LocalSocket.CLOSED })
  constructor(url: string | URL) {
    super()
    this.url = String(url)
    LocalSocket.constructions.push(this.url)
    if (constructorFailure) throw new Error('Synthetic constructor failure: private configuration')
    LocalSocket.sockets.push(this)
  }
  emit(type: string) {
    if (type === 'open') this.readyState = LocalSocket.OPEN
    if (type === 'close') this.readyState = LocalSocket.CLOSED
    this.dispatchEvent(new Event(type))
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(100_000)
  vi.stubGlobal('WebSocket', LocalSocket)
  marks = vi.fn()
  vi.stubGlobal('performance', { mark: marks, now: () => Date.now() })
  online = true; visibility = 'visible'; constructorFailure = false
  LocalSocket.sockets = []; LocalSocket.constructions = []
  delete (globalThis as any)[registry]
  delete (globalThis as any).__BEAM_AUTO_CONNECT__
  delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
  delete (window as any).beam
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  document.head.innerHTML = page()
  document.body.innerHTML = '<form beam-action="mutate"><input name="draft" value="preserved"><button>Submit</button></form><div id="result">Original UI</div>'
})
afterEach(() => {
  // Restore the current browser globals before disposing a test-owned record.
  vi.unstubAllGlobals()
  state()?.discard()
  delete (globalThis as any)[registry]
  delete (globalThis as any).__BEAM_AUTO_CONNECT__
  delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
  vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks()
  document.head.innerHTML = ''; document.body.innerHTML = ''
})

describe('explicit raw-socket bootstrap', () => {
  it.each(['missing', 'false', 'unknown'])('does not start without a true opt-in (%s)', mode => {
    if (mode === 'missing') document.querySelector('[name="beam-auto-connect"]')!.remove()
    else document.querySelector('[name="beam-auto-connect"]')!.setAttribute('content', mode)
    expect(bootstrapBeamConnection()).toBe(false)
    expect(LocalSocket.constructions).toEqual([])
  })
  it.each(['1', 'true', 'yes', 'on', ' TRUE '])('honors the original explicit meta boolean %s', value => {
    document.querySelector('[name="beam-auto-connect"]')!.setAttribute('content', value)
    expect(bootstrapBeamConnection()).toBe(true)
    expect(LocalSocket.constructions).toEqual([endpoint])
  })
  it('global disable/false flags override opt-in and a true global flag can opt in', () => {
    ;(globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__ = true
    ;(globalThis as any).__BEAM_AUTO_CONNECT__ = true
    expect(bootstrapBeamConnection()).toBe(false)
    delete (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__
    ;(globalThis as any).__BEAM_AUTO_CONNECT__ = false
    expect(bootstrapBeamConnection()).toBe(false)
    document.querySelector('[name="beam-auto-connect"]')!.remove()
    ;(globalThis as any).__BEAM_AUTO_CONNECT__ = true
    expect(bootstrapBeamConnection()).toBe(true)
    expect(LocalSocket.constructions).toHaveLength(1)
  })
  it.each(['window', 'document', 'WebSocket'])('is inert without browser primitive %s', name => {
    vi.stubGlobal(name, undefined)
    expect(bootstrapBeamConnection()).toBe(false)
    expect(LocalSocket.constructions).toHaveLength(0)
  })
  it('standalone entry installs no UI handlers, sends no RPC/fetch, and does not expose the full client', async () => {
    const head = document.head.innerHTML, body = document.body.innerHTML
    const add = vi.spyOn(document, 'addEventListener'), fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await import('../src/bootstrap')
    expect(LocalSocket.sockets).toHaveLength(1)
    const socket = LocalSocket.sockets[0]
    socket.emit('open')
    expect(socket.send).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled()
    expect((window as any).beam).toBeUndefined()
    expect(document.head.innerHTML).toBe(head); expect(document.body.innerHTML).toBe(body)
    expect(add.mock.calls.filter(([type]) => ['click', 'submit', 'input', 'change', 'keydown', 'DOMContentLoaded'].includes(type))).toEqual([])
  })
  it('deduplicates repeated imports/calls for the same pending document and transport', () => {
    expect(bootstrapBeamConnection()).toBe(true)
    const first = state()
    expect(bootstrapBeamConnection()).toBe(true); expect(bootstrapBeamConnection()).toBe(true)
    expect(state()).toBe(first); expect(LocalSocket.constructions).toEqual([endpoint])
    expect(first.socket.send).not.toHaveBeenCalled()
  })
  it('does not start after the full runtime is present and never probes dynamic action methods', () => {
    const reads: PropertyKey[] = [], runtime = {}
    ;(window as any).beam = new Proxy({ runtime }, { get(target, key) {
      reads.push(key)
      if (key !== 'runtime') throw Error('Bootstrap must not probe an unknown action method')
      return target.runtime
    } })
    expect(bootstrapBeamConnection()).toBe(false)
    expect(reads).toEqual(['runtime'])
    expect(LocalSocket.constructions).toEqual([])
    expect(state()).toBeUndefined()
  })
  it.each(['', '//remote.test/beam', 'https://remote.test/beam', '/\\remote.test/beam', '/beam#fragment'])('rejects invalid or cross-origin endpoint %s', value => {
    document.querySelector('[name="beam-endpoint"]')!.setAttribute('content', value)
    expect(bootstrapBeamConnection()).toBe(false); expect(LocalSocket.constructions).toHaveLength(0)
  })
  it('does not start for empty token, hidden document, or offline browser', () => {
    document.querySelector('[name="beam-token"]')!.setAttribute('content', '')
    expect(bootstrapBeamConnection()).toBe(false)
    document.querySelector('[name="beam-token"]')!.setAttribute('content', token)
    visibility = 'hidden'; expect(bootstrapBeamConnection()).toBe(false)
    visibility = 'visible'; online = false; expect(bootstrapBeamConnection()).toBe(false)
    expect(LocalSocket.constructions).toHaveLength(0)
  })
  it.each([-1, 0, 14_999, 15_000])('skips a token inside refresh skew at %sms without refreshing/authenticating', milliseconds => {
    document.querySelector('[name="beam-token"]')!.setAttribute('content', expiry(milliseconds))
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
    expect(bootstrapBeamConnection()).toBe(false); expect(fetch).not.toHaveBeenCalled(); expect(LocalSocket.constructions).toHaveLength(0)
  })
  it('permits token outside skew and discards it if adoption crosses the skew boundary', () => {
    const current = expiry(15_001)
    document.querySelector('[name="beam-token"]')!.setAttribute('content', current)
    expect(bootstrapBeamConnection()).toBe(true)
    vi.advanceTimersByTime(1)
    const create = vi.fn(() => 'normal')
    expect(withBootstrappedSocket(endpoint, current, create)).toBe('normal')
    expect(create).toHaveBeenCalledExactlyOnceWith(endpoint)
    expect(LocalSocket.sockets[0].close).toHaveBeenCalledOnce()
  })
  it('does not log tokens, endpoint values or constructor errors; performance marks use fixed labels', () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    constructorFailure = true; expect(bootstrapBeamConnection()).toBe(false)
    constructorFailure = false; expect(bootstrapBeamConnection()).toBe(true)
    LocalSocket.sockets[0].emit('open'); state().discard()
    for (const log of logs) expect(log).not.toHaveBeenCalled()
    expect(marks.mock.calls.every(([value]) => /^beam:bootstrap:(start|open|adopt|discard)$/.test(value))).toBe(true)
  })
})

describe('synchronous native transport ownership handoff', () => {
  it.each(['adopted', 'discarded'])('retires %s state without retaining socket, token or endpoint configuration', terminalState => {
    bootstrapBeamConnection()
    const pending = state(), socket = LocalSocket.sockets[0]
    if (terminalState === 'adopted') withBootstrappedSocket(endpoint, token, () => ({}))
    else pending.discard()
    const terminal = state()
    expect(terminal).not.toBe(pending)
    expect(Object.getOwnPropertyNames(terminal).sort()).toEqual(['discard', 'document', 'state', 'version'])
    expect(Object.getOwnPropertySymbols(terminal)).toEqual([])
    expect(terminal.document).toBe(document); expect(terminal.version).toBe(BEAM_VERSION)
    expect(terminal.state).toBe(terminalState)
    for (const name of ['socket', 'token', 'url']) expect(Object.hasOwn(terminal, name)).toBe(false)
    const closes = socket.close.mock.calls.length
    terminal.discard(); terminal.discard(); vi.advanceTimersByTime(30_000)
    expect(socket.close).toHaveBeenCalledTimes(closes)
    expect(bootstrapBeamConnection()).toBe(false); expect(LocalSocket.constructions).toHaveLength(1)
  })
  it('records one eventual open after CONNECTING adoption without taking back lifecycle ownership', () => {
    bootstrapBeamConnection()
    const socket = LocalSocket.sockets[0]
    expect(socket.readyState).toBe(LocalSocket.CONNECTING)
    withBootstrappedSocket(endpoint, token, () => ({}))
    expect(marks.mock.calls.map(([value]) => value)).toEqual(['beam:bootstrap:start', 'beam:bootstrap:adopt'])
    socket.emit('open'); socket.emit('open')
    expect(marks.mock.calls.map(([value]) => value)).toEqual(['beam:bootstrap:start', 'beam:bootstrap:adopt', 'beam:bootstrap:open'])
    window.dispatchEvent(new Event('pagehide')); socket.emit('message'); vi.advanceTimersByTime(30_000)
    expect(socket.close).not.toHaveBeenCalled()
    expect(state().state).toBe('adopted'); expect(Object.hasOwn(state(), 'socket')).toBe(false)
  })
  it.each([LocalSocket.CONNECTING, LocalSocket.OPEN])('adopts readyState%s once without closing or sending messages', readyState => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]; socket.readyState = readyState
    const session = {}, create = vi.fn(() => session)
    expect(withBootstrappedSocket(endpoint, token, create)).toBe(session)
    expect(create).toHaveBeenCalledExactlyOnceWith(socket)
    expect(socket.close).not.toHaveBeenCalled(); expect(socket.send).not.toHaveBeenCalled()
    expect(state().state).toBe('adopted')
    expect(bootstrapBeamConnection()).toBe(false); expect(LocalSocket.constructions).toHaveLength(1)
  })
  it.each(['token', 'endpoint', 'version', 'document', 'disabled', 'hidden', 'offline'])('retires mismatched %s and uses the original factory URL exactly once', mismatch => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]
    if (mismatch === 'token') document.querySelector('[name="beam-token"]')!.setAttribute('content', 'opaque-token-B')
    if (mismatch === 'endpoint') document.querySelector('[name="beam-endpoint"]')!.setAttribute('content', '/other-beam')
    if (mismatch === 'version') state().version = BEAM_VERSION + '-other'
    if (mismatch === 'document') state().document = document.implementation.createHTMLDocument('different')
    if (mismatch === 'disabled') (globalThis as any).__BEAM_DISABLE_AUTO_CONNECT__ = true
    if (mismatch === 'hidden') visibility = 'hidden'
    if (mismatch === 'offline') online = false
    const create = vi.fn(() => 'fallback')
    expect(withBootstrappedSocket(endpoint, token, create)).toBe('fallback')
    expect(create).toHaveBeenCalledExactlyOnceWith(endpoint); expect(socket.close).toHaveBeenCalledOnce()
    expect(state().state).toBe('discarded')
  })
  it.each([LocalSocket.CLOSING, LocalSocket.CLOSED])('rejects stale readyState%s transport', readyState => {
    bootstrapBeamConnection(); LocalSocket.sockets[0].readyState = readyState
    const create = vi.fn(() => 'fallback')
    expect(withBootstrappedSocket(endpoint, token, create)).toBe('fallback')
    expect(create).toHaveBeenCalledExactlyOnceWith(endpoint)
  })
  it.each(['message', 'error', 'close', 'pagehide', 'offline', 'hidden'])('discards pending transport on %s and never reopens from another bootstrap call', reason => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]
    if (reason === 'pagehide' || reason === 'offline') window.dispatchEvent(new Event(reason))
    else if (reason === 'hidden') { visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')) }
    else socket.emit(reason)
    expect(socket.close).toHaveBeenCalledOnce(); expect(state().state).toBe('discarded')
    visibility = 'visible'; expect(bootstrapBeamConnection()).toBe(false); expect(LocalSocket.constructions).toHaveLength(1)
    const create = vi.fn(() => 'fallback'); withBootstrappedSocket(endpoint, token, create)
    expect(create).toHaveBeenCalledExactlyOnceWith(endpoint)
  })
  it('bounds unused sockets to ten seconds without an automatic reconnect', () => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]
    vi.advanceTimersByTime(9_999); expect(socket.close).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1); expect(socket.close).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(30_000); expect(LocalSocket.constructions).toHaveLength(1)
  })
  it('does not invalidate or close a transport after ownership transfers', () => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0], owner = vi.fn()
    withBootstrappedSocket(endpoint, token, value => { expect(value).toBe(socket); socket.addEventListener('message', owner); return {} })
    socket.emit('message'); socket.emit('error'); window.dispatchEvent(new Event('pagehide')); window.dispatchEvent(new Event('offline'))
    visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(30_000)
    expect(owner).toHaveBeenCalledOnce(); expect(socket.close).not.toHaveBeenCalled()
    expect(state().state).toBe('adopted')
  })
  it('closes an abandoned constructor handoff and retries only the original URL once', () => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]
    const create = vi.fn(value => { if (value === socket) throw Error('Synthetic CapnWeb constructor failure'); return 'fallback' })
    expect(withBootstrappedSocket(endpoint, token, create)).toBe('fallback')
    expect(create.mock.calls.map(([value]) => value)).toEqual([socket, endpoint])
    expect(socket.close).toHaveBeenCalledOnce(); expect(state().state).toBe('discarded')
  })
  it('does not recursively retry if the original URL factory also fails', () => {
    bootstrapBeamConnection()
    const create = vi.fn(() => { throw Error('Synthetic factory failure') })
    expect(() => withBootstrappedSocket(endpoint, token, create)).toThrow('Synthetic factory failure')
    expect(create).toHaveBeenCalledTimes(2)
    expect(state().state).toBe('discarded')
  })
  it('rejects invalidation during synchronous constructor attachment before it can be adopted', () => {
    bootstrapBeamConnection(); const socket = LocalSocket.sockets[0]
    const create = vi.fn(value => { if (value === socket) socket.emit('message'); return { value } })
    expect(withBootstrappedSocket(endpoint, token, create)).toEqual({ value: endpoint })
    expect(create).toHaveBeenCalledTimes(2); expect(socket.close).toHaveBeenCalledOnce()
  })
  it('removes temporary listeners from the document that originally owned them when Document changes', () => {
    const original = document, remove = vi.spyOn(original, 'removeEventListener')
    bootstrapBeamConnection()
    const replacement = original.implementation.createHTMLDocument('replacement')
    replacement.head.innerHTML = page()
    vi.stubGlobal('document', replacement)
    const create = vi.fn(() => 'fallback')
    expect(withBootstrappedSocket(endpoint, token, create)).toBe('fallback')
    expect(create).toHaveBeenCalledExactlyOnceWith(endpoint)
    expect(remove.mock.calls.some(([type]) => type === 'visibilitychange')).toBe(true)
  })
})
