/** Optional raw transport warm-up. This module must not import the UI runtime. */
import { BEAM_VERSION } from './version'

const KEY = Symbol.for('@benqoder/beam/connection-bootstrap/v1')
const LIFETIME_MS = 10_000
const REFRESH_SKEW_MS = 15_000

type State = 'pending' | 'adopting' | 'adopted' | 'discarded'
interface Preconnection {
  document: Document
  version: string
  url: string
  token: string
  socket: WebSocket
  state: State
  detach(keepOpen?: boolean): void
  discard(): void
}
type Terminal = Pick<Preconnection, 'document' | 'version' | 'discard'> & { state: 'adopted' | 'discarded' }
type Host = { [key: symbol]: Preconnection | Terminal | undefined }
function retire(record: Preconnection, state: 'adopted' | 'discarded'): void {
  if (host()[KEY] === record) host()[KEY] = { document: record.document, version: record.version, state, discard() {} }
}
const host = () => globalThis as unknown as Host

function mark(phase: 'start' | 'open' | 'adopt' | 'discard'): void {
  try { performance.mark(`beam:bootstrap:${phase}`) } catch { /* Optional diagnostics. */ }
}

function enabled(): boolean {
  const flags = globalThis as typeof globalThis & {
    __BEAM_DISABLE_AUTO_CONNECT__?: boolean
    __BEAM_AUTO_CONNECT__?: boolean
  }
  if (flags.__BEAM_DISABLE_AUTO_CONNECT__) return false
  if (typeof flags.__BEAM_AUTO_CONNECT__ === 'boolean') return flags.__BEAM_AUTO_CONNECT__
  return ['1', 'true', 'yes', 'on'].includes(
    document.querySelector('meta[name="beam-auto-connect"]')?.getAttribute('content')?.trim().toLowerCase() ?? '',
  )
}

function configuration(): { url: string; token: string } | null {
  const endpoint = document.querySelector('meta[name="beam-endpoint"]')?.getAttribute('content') ?? '/beam'
  const token = document.querySelector('meta[name="beam-token"]')?.getAttribute('content') ?? ''
  if (!token || !endpoint.startsWith('/') || endpoint.startsWith('//')) return null
  const url = new URL(endpoint, location.origin)
  if (url.origin !== location.origin || url.hash || url.username || url.password) return null
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return { url: url.href, token }
}

function needsRefresh(token: string): boolean {
  try {
    const payload = JSON.parse(atob(token.split('.')[0])) as { exp?: unknown }
    return typeof payload.exp === 'number' &&
      (!Number.isFinite(payload.exp) || payload.exp - Date.now() <= REFRESH_SKEW_MS)
  } catch { return false } // Preserve opaque-token compatibility; authentication remains in the client.
}

/**
 * Explicitly imported bootstrap entry can overlap the native handshake with
 * application loading. It sends no RPC messages, authenticates no user and
 * installs no UI handlers. Cookies are captured now, as with eager connection.
 */
export function bootstrapBeamConnection(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined' ||
      typeof WebSocket === 'undefined') return false
  const prior = host()[KEY]
  // This entry belongs before the full client. A late import must not open
  // another transport alongside the client-owned connection.
  if ((window as Window & { beam?: { runtime?: unknown } }).beam?.runtime) {
    prior?.discard()
    return false
  }
  if (prior?.document === document && prior.state !== 'pending') return false
  let config: ReturnType<typeof configuration>
  try { config = configuration() } catch { config = null }
  if (!enabled() || navigator.onLine === false || document.visibilityState === 'hidden' ||
      !['http:', 'https:'].includes(location.protocol) || !config || needsRefresh(config.token)) {
    prior?.discard()
    return false
  }
  if (prior?.document === document && prior.state === 'pending') {
    if (prior.version === BEAM_VERSION && prior.url === config.url && prior.token === config.token) return true
    prior.discard()
    return false
  }
  prior?.discard()
  let socket: WebSocket
  try { socket = new WebSocket(config.url) } catch { return false }
  mark('start')
  const ownerDocument = document, ownerWindow = window
  let timer: ReturnType<typeof setTimeout>
  const onOpen = () => { if (record.state !== 'discarded') mark('open') }
  const onInvalidate = () => record.discard()
  const onVisibility = () => { if (ownerDocument.visibilityState === 'hidden') record.discard() }
  const record: Preconnection = {
    document, version: BEAM_VERSION, ...config, socket, state: 'pending',
    detach(keepOpen = false) {
      clearTimeout(timer)
      if (!keepOpen) socket.removeEventListener('open', onOpen)
      socket.removeEventListener('message', onInvalidate)
      socket.removeEventListener('error', onInvalidate)
      socket.removeEventListener('close', onInvalidate)
      ownerWindow.removeEventListener('pagehide', onInvalidate)
      ownerWindow.removeEventListener('offline', onInvalidate)
      ownerDocument.removeEventListener('visibilitychange', onVisibility)
    },
    discard() {
      if (record.state === 'adopted' || record.state === 'discarded') return
      record.state = 'discarded'
      record.detach()
      retire(record, 'discarded')
      mark('discard')
      try { socket.close(1000, 'Unused bootstrap') } catch { /* Already closed. */ }
    },
  }
  host()[KEY] = record
  socket.addEventListener('open', onOpen, { once: true })
  // A server frame arriving before CapnWeb owns the socket must never be lost.
  // Retire this warm-up instead of buffering or interpreting RPC messages.
  socket.addEventListener('message', onInvalidate)
  socket.addEventListener('error', onInvalidate)
  socket.addEventListener('close', onInvalidate)
  ownerWindow.addEventListener('pagehide', onInvalidate)
  ownerWindow.addEventListener('offline', onInvalidate)
  ownerDocument.addEventListener('visibilitychange', onVisibility)
  timer = setTimeout(onInvalidate, LIFETIME_MS)
  return true
}

/** Internal synchronous handoff; the normal client owns auth and all effects. */
export function withBootstrappedSocket<T>(
  url: string, token: string, createSession: (transport: string | WebSocket) => T,
): T {
  const record = host()[KEY]
  if (!record || record.state !== 'pending') return createSession(url)
  let config: ReturnType<typeof configuration>
  try { config = configuration() } catch { config = null }
  if (record.document !== document || record.version !== BEAM_VERSION || !enabled() ||
      record.url !== url || record.token !== token || config?.url !== url || config.token !== token ||
      navigator.onLine === false || document.visibilityState === 'hidden' ||
      needsRefresh(token) || (record.socket.readyState !== WebSocket.CONNECTING && record.socket.readyState !== WebSocket.OPEN)) {
    record.discard()
    return createSession(url)
  }
  record.state = 'adopting'
  try {
    // No await: attach CapnWeb before removing the temporary observers.
    const session = createSession(record.socket)
    if (record.state !== 'adopting') throw new Error('Bootstrap invalidated during adoption')
    record.state = 'adopted'
    record.detach(record.socket.readyState === WebSocket.CONNECTING)
    retire(record, 'adopted')
    mark('adopt')
    return session
  } catch {
    record.discard()
    return createSession(url)
  }
}
