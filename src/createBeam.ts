import { Hono } from 'hono'
import type { Context, Env as HonoEnv, MiddlewareHandler } from 'hono'
import { getSignedCookie, setSignedCookie } from 'hono/cookie'
import { parseSigned } from 'hono/utils/cookie'
import { RpcTarget, newWorkersRpcResponse } from 'capnweb'
import type {
  ActionHandler,
  ActionResponse,
  VisitMode,
  VisitOptions,
  VisitResponse,
  BeamConfig,
  BeamInstance,
  BeamContext,
  BeamVariables,
  BeamSession,
  SessionConfig,
  RenderOptions,
  AuthTokenPayload,
  BeamResolvedRequest,
} from './types'
import {
  BEAM_ACTION_MULTIPART_PARAMS_FIELD,
  BEAM_ACTION_REQUEST_HEADER,
  BEAM_ACTION_STREAM_CONTENT_TYPE,
  BEAM_ACTION_TRANSPORT_HEADER,
  decodeBeamActionStream,
  encodeBeamActionStream,
  getBeamActionBasePath,
} from './actionStream'

/** Default token lifetime: 5 minutes */
const DEFAULT_TOKEN_LIFETIME = 5 * 60 * 1000
const DEFAULT_MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB

/** Same-origin refresh path for the short-lived WS auth token. */
export function tokenRefreshPath(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, '')}-token`
}

function isAllowedOrigin(
  requestUrl: string,
  originHeader: string | undefined,
  allowedOrigins?: string[] | '*'
): boolean {
  if (allowedOrigins === '*') return true
  if (!originHeader) return true
  if (allowedOrigins) return allowedOrigins.includes(originHeader)
  try {
    return new URL(originHeader).origin === new URL(requestUrl).origin
  } catch {
    return false
  }
}

class PayloadTooLargeError extends Error {}
class InvalidMultipartError extends Error {}

async function readRequestBodyWithLimit(
  request: Request,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer>> {
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null) {
    const declaredLength = Number(contentLength)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError('Payload too large')
    }
  }

  if (!request.body) return new Uint8Array()

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        throw new PayloadTooLargeError('Payload too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

interface MultipartPart {
  name: string
  filename?: string
  contentType: string
  bytes: Uint8Array<ArrayBuffer>
}

function createMultipartBlob(part: MultipartPart): Blob {
  const bytes = part.bytes.slice()
  const blob = new Blob([bytes], { type: part.contentType })
  const compatible = blob as Blob & {
    arrayBuffer?: () => Promise<ArrayBuffer>
    bytes?: () => Promise<Uint8Array<ArrayBuffer>>
    stream?: () => ReadableStream<Uint8Array<ArrayBuffer>>
    text?: () => Promise<string>
  }

  // jsdom's Blob intentionally implements less of the modern Blob API than
  // Node/Workers. Fill those methods from the already bounded byte buffer.
  if (typeof compatible.arrayBuffer !== 'function') {
    Object.defineProperty(compatible, 'arrayBuffer', {
      value: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  }
  if (typeof compatible.bytes !== 'function') {
    Object.defineProperty(compatible, 'bytes', { value: async () => bytes.slice() })
  }
  if (typeof compatible.stream !== 'function') {
    Object.defineProperty(compatible, 'stream', {
      value: () => new ReadableStream<Uint8Array<ArrayBuffer>>({
        start(controller) {
          controller.enqueue(bytes.slice())
          controller.close()
        },
      }),
    })
  }
  if (typeof compatible.text !== 'function') {
    Object.defineProperty(compatible, 'text', {
      value: async () => new TextDecoder().decode(bytes),
    })
  }
  return compatible
}

function findBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.byteLength === 0) return from <= haystack.byteLength ? from : -1
  const lastStart = haystack.byteLength - needle.byteLength
  for (let start = from; start <= lastStart; start += 1) {
    let matches = true
    for (let offset = 0; offset < needle.byteLength; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false
        break
      }
    }
    if (matches) return start
  }
  return -1
}

function findMultipartBoundary(
  body: Uint8Array,
  marker: Uint8Array,
  from = 0,
): number {
  let candidate = findBytes(body, marker, from)
  while (candidate >= 0) {
    const suffix = candidate + marker.byteLength
    const isClosing = body[suffix] === 45 && body[suffix + 1] === 45
    const isPart = body[suffix] === 13 && body[suffix + 1] === 10
    if (isClosing || isPart) return candidate
    candidate = findBytes(body, marker, candidate + 1)
  }
  return -1
}

function getMultipartBoundary(contentType: string): string {
  const match = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = match?.[1] ?? match?.[2]
  if (!boundary || boundary.length > 70 || /[\r\n]/.test(boundary)) {
    throw new InvalidMultipartError('Invalid multipart boundary')
  }
  return boundary
}

function unquoteHeaderValue(value: string): string {
  const trimmed = value.trim()
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed
  return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1')
}

function getDispositionParam(disposition: string, name: string): string | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `(?:^|;)\\s*${escapedName}\\s*=\\s*("(?:\\\\.|[^"])*"|[^;]*)`,
    'i',
  ).exec(disposition)
  return match ? unquoteHeaderValue(match[1]) : undefined
}

/**
 * Small fallback for runtimes where the native fetch and DOM File classes come
 * from different realms (notably Node + jsdom). Boundaries are matched as raw
 * bytes so file contents are never decoded and re-encoded.
 */
function parseMultipartBytes(body: Uint8Array<ArrayBuffer>, contentType: string): MultipartPart[] {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const boundary = encoder.encode(`--${getMultipartBoundary(contentType)}`)
  const nextBoundary = encoder.encode(`\r\n--${getMultipartBoundary(contentType)}`)
  const headerEnd = encoder.encode('\r\n\r\n')
  const crlf = encoder.encode('\r\n')
  const parts: MultipartPart[] = []

  let cursor = findMultipartBoundary(body, boundary)
  if (cursor < 0) throw new InvalidMultipartError('Multipart boundary not found')

  while (cursor >= 0) {
    cursor += boundary.byteLength
    if (body[cursor] === 45 && body[cursor + 1] === 45) return parts
    if (findBytes(body, crlf, cursor) !== cursor) {
      throw new InvalidMultipartError('Invalid multipart boundary separator')
    }
    cursor += crlf.byteLength

    const headersEndAt = findBytes(body, headerEnd, cursor)
    if (headersEndAt < 0) throw new InvalidMultipartError('Invalid multipart headers')
    const rawHeaders = decoder.decode(body.subarray(cursor, headersEndAt))
    const headers = new Map<string, string>()
    for (const line of rawHeaders.split('\r\n')) {
      const separator = line.indexOf(':')
      if (separator <= 0) throw new InvalidMultipartError('Invalid multipart header')
      headers.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim())
    }

    const disposition = headers.get('content-disposition')
    if (!disposition || !/^form-data(?:;|$)/i.test(disposition)) {
      throw new InvalidMultipartError('Missing multipart content disposition')
    }
    const name = getDispositionParam(disposition, 'name')
    if (!name) throw new InvalidMultipartError('Missing multipart field name')
    const filename = getDispositionParam(disposition, 'filename')

    const contentStart = headersEndAt + headerEnd.byteLength
    const boundaryAt = findMultipartBoundary(body, nextBoundary, contentStart)
    if (boundaryAt < 0) throw new InvalidMultipartError('Unterminated multipart field')
    parts.push({
      name,
      filename,
      contentType: headers.get('content-type') ?? 'application/octet-stream',
      bytes: body.slice(contentStart, boundaryAt),
    })
    cursor = boundaryAt + crlf.byteLength
  }

  throw new InvalidMultipartError('Unterminated multipart body')
}

async function parseMultipartActionData(
  body: Uint8Array<ArrayBuffer>,
  contentType: string,
): Promise<Record<string, unknown>> {
  try {
    const form = await new Response(body, {
      headers: { 'content-type': contentType },
    }).formData()
    const data: Record<string, unknown> = Object.create(null)
    const paramsJson = form.get(BEAM_ACTION_MULTIPART_PARAMS_FIELD)
    if (typeof paramsJson === 'string' && paramsJson.trim()) {
      const parsed = JSON.parse(paramsJson) as unknown
      if (!isActionData(parsed)) throw new InvalidMultipartError('Invalid Beam action payload')
      Object.assign(data, parsed)
    }
    form.forEach((value, key) => {
      if (key !== BEAM_ACTION_MULTIPART_PARAMS_FIELD && typeof value !== 'string') {
        data[key] = value
      }
    })
    return data
  } catch (nativeError) {
    try {
      const parts = parseMultipartBytes(body, contentType)
      const data: Record<string, unknown> = Object.create(null)
      const params = parts.find((part) => part.name === BEAM_ACTION_MULTIPART_PARAMS_FIELD)
      if (params) {
        const raw = new TextDecoder().decode(params.bytes)
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as unknown
          if (!isActionData(parsed)) throw new InvalidMultipartError('Invalid Beam action payload')
          Object.assign(data, parsed)
        }
      }

      for (const part of parts) {
        if (part.name === BEAM_ACTION_MULTIPART_PARAMS_FIELD || part.filename === undefined) continue
        const blob = createMultipartBlob(part)
        try {
          Object.defineProperty(blob, 'name', { value: part.filename, enumerable: true })
        } catch {
          // A Blob is sufficient for Beam action params when name is not extensible.
        }
        data[part.name] = blob
      }
      return data
    } catch (fallbackError) {
      if (fallbackError instanceof InvalidMultipartError) throw fallbackError
      throw new InvalidMultipartError('Invalid multipart action body', { cause: nativeError })
    }
  }
}

/**
 * Sign an auth token payload using HMAC-SHA256
 */
async function signToken(payload: AuthTokenPayload, secret: string): Promise<string> {
  const encoder = new TextEncoder()
  const data = JSON.stringify(payload)
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data))
  const sigBase64 = btoa(String.fromCharCode(...new Uint8Array(signature)))
  return `${btoa(data)}.${sigBase64}`
}

/**
 * Verify and decode an auth token
 */
async function verifyToken(token: string, secret: string): Promise<AuthTokenPayload | null> {
  try {
    const [dataBase64, sigBase64] = token.split('.')
    if (!dataBase64 || !sigBase64) return null

    const data = atob(dataBase64)
    const encoder = new TextEncoder()
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    )

    const signature = Uint8Array.from(atob(sigBase64), c => c.charCodeAt(0))
    const valid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(data))
    if (!valid) return null

    const payload = JSON.parse(data) as AuthTokenPayload

    // Validate shape: a well-formed token has a numeric exp and an sid.
    // Reject anything missing them so a malformed-but-signed payload can never
    // become a non-expiring credential.
    if (
      typeof payload !== 'object' || payload === null ||
      typeof payload.exp !== 'number' ||
      typeof payload.sid !== 'string'
    ) {
      return null
    }

    // Check expiration
    if (payload.exp < Date.now()) return null

    return payload
  } catch {
    return null
  }
}

/**
 * Session implementation using KV storage.
 * Exported for users who need custom storage adapter.
 *
 * @example
 * ```typescript
 * // app/session-storage.ts
 * import { KVSession } from '@benqoder/beam'
 * export default (sessionId: string, env: Env) => new KVSession(sessionId, env.KV)
 * ```
 */
export class KVSession implements BeamSession {
  private sessionId: string
  private kv: KVNamespace

  constructor(sessionId: string, kv: KVNamespace) {
    this.sessionId = sessionId
    this.kv = kv
  }

  private key(k: string): string {
    return `beam:${this.sessionId}:${k}`
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    const data = await this.kv.get(this.key(key))
    if (!data) return null
    return JSON.parse(data) as T
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    await this.kv.put(this.key(key), JSON.stringify(value))
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(this.key(key))
  }
}

/**
 * Cookie-based session storage (default).
 * Stores all session data in a signed cookie (~4KB limit).
 * Good for: cart, preferences, small state.
 * For larger data, use KVSession or custom storage.
 */
export class CookieSession implements BeamSession {
  private data: Record<string, unknown>
  private _dirty: boolean = false

  constructor(initialData: Record<string, unknown> = {}) {
    this.data = Object.assign(Object.create(null), initialData) as Record<string, unknown>
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    if (!Object.prototype.hasOwnProperty.call(this.data, key)) return null
    return (this.data[key] as T) ?? null
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    this.data[key] = value
    this._dirty = true
  }

  async delete(key: string): Promise<void> {
    delete this.data[key]
    this._dirty = true
  }

  /** Check if session data has been modified */
  isDirty(): boolean {
    return this._dirty
  }

  /** Get all session data (for serializing to cookie) */
  getData(): Record<string, unknown> {
    return this.data
  }
}

/** Cookie name for session data (separate from session ID) */
const SESSION_DATA_COOKIE = 'beam_data'

/**
 * Parse cookies from raw request (for WebSocket context)
 */
function parseCookies(request: Request): Record<string, string> {
  const cookieHeader = request.headers.get('Cookie')
  if (!cookieHeader) return {}

  return Object.fromEntries(
    cookieHeader.split(';').map((c) => {
      const [key, ...val] = c.trim().split('=')
      return [key, val.join('=')]
    })
  )
}

/**
 * Verify and parse a session ID from raw request cookies (WebSocket context).
 */
async function parseSessionFromRequest(
  request: Request,
  cookieName: string,
  secret: string
): Promise<string | null> {
  const cookieHeader = request.headers.get('Cookie')
  if (!cookieHeader) return null

  const cookies = await parseSigned(cookieHeader, secret, cookieName)
  const value = cookies[cookieName]
  return typeof value === 'string' ? value : null
}

/**
 * Verify and parse session data from raw request cookies (WebSocket context).
 */
async function parseSessionDataFromRequest(
  request: Request,
  secret: string
): Promise<Record<string, unknown>> {
  const cookieHeader = request.headers.get('Cookie')
  if (!cookieHeader) return {}

  const cookies = await parseSigned(cookieHeader, secret, SESSION_DATA_COOKIE)
  const value = cookies[SESSION_DATA_COOKIE]
  if (typeof value !== 'string') return {}

  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/**
 * Helper to convert JSX/Promise/string to HTML string.
 * Handles HonoX HtmlEscapedString, Promises, and plain strings.
 *
 * HonoX async components have `.toString()` that returns a Promise<string>.
 * We need to await that result as well.
 */
async function toHtml(content: unknown): Promise<string> {
  // First, await if content itself is a Promise
  const resolved = await content

  // Plain string - return as-is
  if (typeof resolved === 'string') return resolved

  // Null/undefined - return empty string
  if (resolved == null) return ''

  // HtmlEscapedString or JSX element - call toString()
  // For async components, toString() returns a Promise<string>
  const maybeStringable = resolved as { toString?: () => string | Promise<string> }
  if (typeof maybeStringable.toString === 'function') {
    const str = await maybeStringable.toString()
    // Ensure it's a plain string
    return '' + str
  }

  // Fallback
  return '' + resolved
}

type RouteFetcher<TEnv extends object> = (request: Request, env: TEnv) => Promise<Response>
type ActionFetcher<TEnv extends object> = (request: Request, env: TEnv) => Promise<Response>

const TITLE_RE = /<title[^>]*>([\s\S]*?)<\/title>/i
const HEAD_RE = /<head[^>]*>([\s\S]*?)<\/head>/i
const BODY_RE = /<body[^>]*>([\s\S]*?)<\/body>/i
const META_BEAM_VISIT_RE = /<meta[^>]+name=["']beam-visit["'][^>]+content=["']([^"']+)["'][^>]*>/i
const ASSET_TAG_RE = /<(script|link)\b([^>]*)>/gi
const ASSET_ATTR_RE = /([^\s=]+)=["']([^"']+)["']/gi

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function extractTitle(html: string): string | undefined {
  const match = html.match(TITLE_RE)
  if (!match?.[1]) return undefined
  return decodeHtmlEntities(match[1].trim())
}

function extractHeadHtml(html: string): string {
  return html.match(HEAD_RE)?.[1]?.trim() ?? ''
}

function extractBodyHtml(html: string): string {
  return html.match(BODY_RE)?.[1]?.trim() ?? ''
}

function extractBeamVisitControl(html: string): string | undefined {
  return html.match(META_BEAM_VISIT_RE)?.[1]?.trim().toLowerCase()
}

function computeAssetSignature(headHtml: string): string {
  const assets = new Set<string>()
  for (const match of headHtml.matchAll(ASSET_TAG_RE)) {
    const tagName = match[1]?.toLowerCase()
    const attrsSource = match[2] ?? ''
    const attrs: Record<string, string> = {}

    for (const attrMatch of attrsSource.matchAll(ASSET_ATTR_RE)) {
      attrs[attrMatch[1].toLowerCase()] = decodeHtmlEntities(attrMatch[2]?.trim() ?? '')
    }

    if (tagName === 'script' && attrs.src) {
      assets.add(attrs.src)
      continue
    }

    if (tagName !== 'link' || !attrs.href) continue

    const rel = attrs.rel?.toLowerCase() ?? ''
    if (rel === 'stylesheet' || rel === 'modulepreload') {
      assets.add(attrs.href)
      continue
    }

    if (rel === 'preload' && attrs.as?.toLowerCase() === 'script') {
      assets.add(attrs.href)
    }
  }
  return Array.from(assets).sort().join('|')
}

function isHtmlResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  return contentType.includes('text/html') || contentType.includes('application/xhtml+xml') || contentType === ''
}

function hasSetCookieHeader(response: Response): boolean {
  if (response.headers.has('set-cookie')) return true

  const maybeGetSetCookie = (response.headers as Headers & {
    getSetCookie?: () => string[]
  }).getSetCookie

  if (typeof maybeGetSetCookie === 'function') {
    return maybeGetSetCookie.call(response.headers).length > 0
  }

  return false
}

/**
 * Create a BeamContext with script(), render(), modal(), drawer() helpers
 */
function createBeamContext<TEnv>(base: {
  env: TEnv
  user: import('./types').BeamUser | null
  request: Request
  requestContext?: Context
  session: BeamSession
  /** false: the app has no React islands, so ctx.island()/removeIsland() refuse. */
  islands?: boolean
}): BeamContext<TEnv> {
  const { islands: islandsEnabled = true, ...context } = base
  const islandsDisabled = (): never => {
    throw new Error('[beam] React islands are disabled for this app (createBeam({ islands: false })).')
  }
  return {
    ...context,
    state: (idOrUpdates: string | Record<string, unknown>, value?: unknown): ActionResponse => {
      const state = typeof idOrUpdates === 'string'
        ? { [idOrUpdates]: value }
        : idOrUpdates
      return { state }
    },
    island: (
      idOrUpdates: string | Record<string, Record<string, unknown>>,
      props?: Record<string, unknown>,
      options?: import('./types').IslandMountOptions
    ): ActionResponse => {
      if (!islandsEnabled) islandsDisabled()
      if (typeof idOrUpdates === 'string' && options) {
        // Upsert form: create the island in options.target when missing
        return { islandUpserts: { [idOrUpdates]: { ...options, props: props ?? {} } } }
      }
      const islands = typeof idOrUpdates === 'string'
        ? { [idOrUpdates]: props ?? {} }
        : idOrUpdates
      return { islands }
    },
    removeIsland: (...ids: string[]): ActionResponse => {
      if (!islandsEnabled) islandsDisabled()
      return { removeIslands: ids }
    },
    json: <T,>(value: T): ActionResponse & { json: T } => ({ json: value }),
    event: (name: string, data?: unknown): ActionResponse => ({
      event: data === undefined ? { name } : { name, data },
    }),
    script: (code: string): ActionResponse => ({ script: code }),
    render: (
      content: string | Promise<string> | (string | Promise<string>)[],
      options?: RenderOptions
    ): ActionResponse | Promise<ActionResponse> => {
      // Helper to build response without undefined values
      const buildResponse = (html: string | string[]): ActionResponse => {
        const response: ActionResponse = { html }
        if (options?.script) response.script = options.script
        if (options?.target) response.target = options.target
        if (options?.swap) response.swap = options.swap
        return response
      }

      // Handle array of JSX/strings for multi-target rendering
      if (Array.isArray(content)) {
        return Promise.all(content.map(toHtml)).then(buildResponse)
      }

      // Single content - always convert via toHtml to handle HtmlEscapedString
      return toHtml(content).then(buildResponse)
    },
    redirect: (url: string): ActionResponse => ({ redirect: url }),
    modal: (html: string | Promise<string>, options?: { size?: string; spacing?: number }): ActionResponse | Promise<ActionResponse> => {
      return toHtml(html).then((resolved) => {
        const modalObj: { html: string; size?: string; spacing?: number } = { html: resolved }
        if (options?.size) modalObj.size = options.size
        if (options?.spacing !== undefined) modalObj.spacing = options.spacing
        return { modal: modalObj }
      })
    },
    drawer: (html: string | Promise<string>, options?: { position?: string; size?: string; spacing?: number }): ActionResponse | Promise<ActionResponse> => {
      return toHtml(html).then((resolved) => {
        const drawerObj: { html: string; position?: string; size?: string; spacing?: number } = { html: resolved }
        if (options?.position) drawerObj.position = options.position
        if (options?.size) drawerObj.size = options.size
        if (options?.spacing !== undefined) drawerObj.spacing = options.spacing
        return { drawer: drawerObj }
      })
    },
  }
}

function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown> {
  return value != null && typeof (value as any)[Symbol.asyncIterator] === 'function'
}

type ActionChunk = ActionResponse | string | Promise<ActionResponse | string>

/**
 * Settle a handler's result into either one response or an async iterator of chunks.
 * A handler may also return a Promise of an async generator (an async wrapper around a
 * streaming action, such as tracing or auth middleware): await first, then check, so
 * the stream is not treated as a single response value.
 */
async function settleActionResult(
  result: unknown
): Promise<{ value: ActionResponse | string } | { stream: AsyncIterable<ActionChunk> }> {
  if (isAsyncGenerator(result)) return { stream: result as AsyncIterable<ActionChunk> }
  const value = await result
  if (isAsyncGenerator(value)) return { stream: value as AsyncIterable<ActionChunk> }
  return { value: value as ActionResponse | string }
}

function normalizeActionResponse(value: ActionResponse | string): ActionResponse {
  return typeof value === 'string' ? { html: value } : value
}

function getActionHandler<TEnv extends object>(
  actions: Record<string, ActionHandler<TEnv>>,
  action: string
): ActionHandler<TEnv> | null {
  if (!Object.prototype.hasOwnProperty.call(actions, action)) return null
  const handler = actions[action]
  return typeof handler === 'function' ? handler : null
}

function isActionData(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripConnectionHeaders(headers: Headers): Headers {
  const next = new Headers(headers)
  ;[
    'upgrade',
    'connection',
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-protocol',
    'sec-websocket-extensions',
    'host',
    'content-length',
  ].forEach((key) => next.delete(key))
  return next
}

// Statically defined by the beamPlugin ('true' in `beam build --dev`).
// Guarded with typeof so non-Vite environments (tests, plain node) work.
declare const __BEAM_DEV__: boolean | undefined

function isDevRuntime(): boolean {
  return typeof __BEAM_DEV__ !== 'undefined' && Boolean(__BEAM_DEV__)
}

function createDirectActionStream<TEnv extends object>(
  handler: ActionHandler<TEnv>,
  ctx: BeamContext<TEnv>,
  data: Record<string, unknown>,
  action?: string
): ReadableStream<ActionResponse> {
  return new ReadableStream<ActionResponse>({
    async start(controller) {
      try {
        const settled = await settleActionResult(handler(ctx, data))

        if ('stream' in settled) {
          for await (const chunk of settled.stream) {
            controller.enqueue(normalizeActionResponse(await chunk))
          }
        } else {
          controller.enqueue(normalizeActionResponse(settled.value))
        }
        controller.close()
      } catch (err) {
        if (isDevRuntime()) {
          // Dev: deliver real details as a terminal chunk so the client can
          // paint an error overlay (action name, message, server stack).
          const error = err instanceof Error ? err : new Error(String(err))
          controller.enqueue({
            error: { action, message: error.message, stack: error.stack },
          })
          controller.close()
        } else {
          // Production: opaque failure, no details leak to the client.
          controller.error(err)
        }
      }
    },
  })
}

function devActionError(action: string | undefined, err: unknown): ActionResponse {
  const error = err instanceof Error ? err : new Error(String(err))
  return { error: { action, message: error.message, stack: error.stack } }
}

async function prepareActionStream<TEnv extends object>(
  handler: ActionHandler<TEnv>,
  ctx: BeamContext<TEnv>,
  data: Record<string, unknown>,
  action?: string
): Promise<ReadableStream<ActionResponse>> {
  let result: ReturnType<ActionHandler<TEnv>>
  let firstStep: { normalized?: ActionResponse; iterator?: AsyncIterator<unknown>; first?: IteratorResult<unknown> }

  try {
    result = handler(ctx, data)
    const settled = await settleActionResult(result)

    if ('value' in settled) {
      firstStep = { normalized: normalizeActionResponse(settled.value) }
    } else {
      const iterator = settled.stream[Symbol.asyncIterator]()
      firstStep = { iterator, first: await iterator.next() }
    }
  } catch (err) {
    // Handler failed before any chunk (sync throw, awaited promise, or the
    // generator's first step). Dev: deliver details; production: rethrow to
    // an opaque 500.
    if (!isDevRuntime()) throw err
    const chunk = devActionError(action, err)
    return new ReadableStream<ActionResponse>({
      start(controller) {
        controller.enqueue(chunk)
        controller.close()
      },
    })
  }

  if (firstStep.normalized !== undefined) {
    const normalized = firstStep.normalized
    return new ReadableStream<ActionResponse>({
      start(controller) {
        controller.enqueue(normalized)
        controller.close()
      },
    })
  }

  const iterator = firstStep.iterator!
  const first = firstStep.first!

  return new ReadableStream<ActionResponse>({
    async start(controller) {
      let completed = false

      try {
        if (!first.done) {
          controller.enqueue(normalizeActionResponse(await (first.value as ActionResponse | string | Promise<ActionResponse | string>)))
        } else {
          completed = true
        }

        if (!completed) {
          while (true) {
            const next = await iterator.next()
            if (next.done) {
              completed = true
              break
            }
            controller.enqueue(normalizeActionResponse(await (next.value as ActionResponse | string | Promise<ActionResponse | string>)))
          }
        }

        controller.close()
      } catch (error) {
        if (isDevRuntime()) {
          controller.enqueue(devActionError(action, error))
          controller.close()
        } else {
          controller.error(error)
        }
      } finally {
        if (!completed && typeof iterator.return === 'function') {
          try {
            await iterator.return(undefined)
          } catch {
            // Ignore generator cleanup failures.
          }
        }
      }
    },
  })
}

async function readResponseError(response: Response): Promise<string> {
  try {
    const text = await response.text()
    return text || `Beam action request failed with status ${response.status}`
  } catch {
    return `Beam action request failed with status ${response.status}`
  }
}

/**
 * Beam RPC Server - extends RpcTarget for capnweb integration
 *
 * This enables:
 * - Promise pipelining (multiple calls in one round-trip)
 * - Bidirectional RPC (server can call client callbacks)
 * - Pass-by-reference (RpcTarget objects stay on origin)
 * - Function callbacks (pass functions over RPC)
 */
class BeamServer<TEnv extends object> extends RpcTarget {
  private ctx: BeamContext<TEnv>
  private actions: Record<string, ActionHandler<TEnv>>
  private routeFetcher?: RouteFetcher<TEnv>
  private actionFetcher?: ActionFetcher<TEnv>
  private actionBasePath?: string
  private clientCallback: ((event: string, data: unknown) => void | Promise<void>) | null = null

  constructor(
    ctx: BeamContext<TEnv>,
    actions: Record<string, ActionHandler<TEnv>>,
    routeFetcher?: RouteFetcher<TEnv>,
    actionFetcher?: ActionFetcher<TEnv>,
    actionBasePath?: string
  ) {
    super()
    this.ctx = ctx
    this.actions = actions
    this.routeFetcher = routeFetcher
    this.actionFetcher = actionFetcher
    this.actionBasePath = actionBasePath

    // Expose the client callback to action handlers so the server can push
    // data at any time during the connection: await ctx.notify?.('name', data)
    this.ctx.notify = async (event: string, data?: unknown) => {
      await this.notify(event, data)
    }
  }

  /**
   * Call an action handler, returning a ReadableStream of ActionResponses.
   * Supports both regular handlers (single response) and async generators (multiple responses).
   * cap'n web 0.6+ transfers ReadableStream natively with flow control and multiplexing.
   */
  call(action: string, data: Record<string, unknown> = {}): ReadableStream<ActionResponse> {
    const handler = getActionHandler(this.actions, action)
    if (!handler) {
      throw new Error(`Unknown action: ${action}`)
    }
    if (!isActionData(data)) {
      throw new Error('Invalid Beam action payload')
    }

    const ctx = this.ctx

    if (this.actionFetcher && this.actionBasePath) {
      const actionFetcher = this.actionFetcher
      const actionUrl = new URL(
        `${this.actionBasePath}/${encodeURIComponent(action)}`,
        ctx.request.url
      ).toString()
      const headers = stripConnectionHeaders(ctx.request.headers)
      headers.set(BEAM_ACTION_REQUEST_HEADER, 'action')
      headers.set(BEAM_ACTION_TRANSPORT_HEADER, 'rpc')
      headers.set('accept', BEAM_ACTION_STREAM_CONTENT_TYPE)

      // Blob params (capnweb ≥0.8 carries them over the socket) must survive
      // the internal HTTP hop too — JSON would flatten them to {}. Top-level
      // Blobs travel as multipart fields; everything else stays JSON.
      const blobEntries = Object.entries(data).filter(([, v]) => v instanceof Blob)
      let body: BodyInit
      if (blobEntries.length > 0) {
        const rest: Record<string, unknown> = { ...data }
        const form = new FormData()
        for (const [key, value] of blobEntries) {
          delete rest[key]
          form.append(key, value as Blob)
        }
        form.set(BEAM_ACTION_MULTIPART_PARAMS_FIELD, JSON.stringify(rest))
        body = form // content-type (with boundary) is set by the runtime
      } else {
        headers.set('content-type', 'application/json')
        body = JSON.stringify(data)
      }

      return new ReadableStream<ActionResponse>({
        async start(controller) {
          try {
            const response = await actionFetcher(new Request(actionUrl, {
              method: 'POST',
              headers,
              body,
            }), ctx.env)

            if (!response.ok) {
              throw new Error(await readResponseError(response))
            }

            if (!response.body) {
              controller.close()
              return
            }

            const reader = decodeBeamActionStream<ActionResponse>(response.body).getReader()
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) break
                controller.enqueue(value)
              }
              controller.close()
            } finally {
              reader.releaseLock()
            }
          } catch (err) {
            controller.error(err)
          }
        },
      })
    }

    return createDirectActionStream(handler, ctx, data, action)
  }

  async visit(url: string, options: VisitOptions = {}): Promise<VisitResponse> {
    if (!this.routeFetcher) {
      return {
        url,
        finalUrl: url,
        status: 500,
        mode: options.mode ?? 'visit',
        target: options.target,
        replace: options.replace,
        reload: true,
        reason: 'visit-renderer-unavailable',
        scroll: options.mode === 'patch' ? 'preserve' : 'reset',
      }
    }

    const mode: VisitMode = options.mode ?? 'visit'
    const requestUrl = new URL(this.ctx.request.url)
    const resolvedVisit = new URL(url, this.ctx.request.url)
    // Clamp visits to same-origin. A cross-origin URL can't be a real Beam
    // route anyway (routing is by path); rejecting it avoids history/URL
    // spoofing and any accidental proxying by catch-all routes.
    if (resolvedVisit.origin !== requestUrl.origin) {
      return {
        url,
        finalUrl: url,
        status: 400,
        mode,
        target: options.target,
        replace: options.replace,
        reload: true,
        reason: 'cross-origin-visit',
        scroll: mode === 'patch' ? 'preserve' : 'reset',
      }
    }
    const visitUrl = resolvedVisit.toString()
    const headers = new Headers(this.ctx.request.headers)
    ;[
      'upgrade',
      'connection',
      'sec-websocket-key',
      'sec-websocket-version',
      'sec-websocket-protocol',
      'sec-websocket-extensions',
      'host',
    ].forEach((key) => headers.delete(key))
    headers.set('X-Beam-Visit', 'true')
    headers.set('X-Beam-Visit-Mode', mode)
    if (options.target) {
      headers.set('X-Beam-Visit-Target', options.target)
    }

    const response = await this.routeFetcher(new Request(visitUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
    }), this.ctx.env)

    if (hasSetCookieHeader(response)) {
      return {
        url: visitUrl,
        finalUrl: visitUrl,
        status: response.status,
        mode,
        target: options.target,
        replace: options.replace,
        reload: true,
        reason: 'set-cookie-response',
        scroll: mode === 'patch' ? 'preserve' : 'reset',
      }
    }

    const locationHeader = response.headers.get('location')
    if (locationHeader) {
      return {
        url: visitUrl,
        finalUrl: visitUrl,
        status: response.status,
        mode,
        target: options.target,
        replace: options.replace,
        redirect: new URL(locationHeader, visitUrl).toString(),
        scroll: mode === 'patch' ? 'preserve' : 'reset',
      }
    }

    if (!isHtmlResponse(response)) {
      return {
        url: visitUrl,
        finalUrl: visitUrl,
        status: response.status,
        mode,
        target: options.target,
        replace: options.replace,
        reload: true,
        reason: 'non-html-response',
        scroll: mode === 'patch' ? 'preserve' : 'reset',
      }
    }

    const documentHtml = await response.text()
    const beamVisitControl = response.headers.get('X-Beam-Visit')?.toLowerCase() ?? extractBeamVisitControl(documentHtml)
    if (beamVisitControl === 'off' || beamVisitControl === 'reload') {
      return {
        url: visitUrl,
        finalUrl: visitUrl,
        status: response.status,
        mode,
        target: options.target,
        replace: options.replace,
        reload: true,
        reason: 'route-opt-out',
        scroll: mode === 'patch' ? 'preserve' : 'reset',
      }
    }

    const headHtml = extractHeadHtml(documentHtml)
    const bodyHtml = extractBodyHtml(documentHtml)

    return {
      url: visitUrl,
      finalUrl: visitUrl,
      status: response.status,
      mode,
      target: options.target,
      replace: options.replace,
      title: extractTitle(documentHtml),
      headHtml,
      documentHtml,
      assetSignature: computeAssetSignature(headHtml),
      scroll: mode === 'patch' ? 'preserve' : 'reset',
      ...(bodyHtml ? {} : { reload: true, reason: 'missing-body' }),
    }
  }

  /**
   * Register a client callback for server-initiated updates
   * This enables bidirectional communication - server can push to client
   */
  registerCallback(callback: (event: string, data: unknown) => void): void {
    // Store callback for later use by actions that need to push updates
    this.clientCallback = callback
  }

  /**
   * Keep-alive round trip: the client calls this while the page is visible so an
   * idle socket is not dropped, and to notice a dead one before a click hangs.
   */
  ping(): true {
    return true
  }

  /**
   * Notify connected client (if callback registered)
   */
  async notify(event: string, data: unknown): Promise<void> {
    const callback = this.clientCallback
    if (callback) {
      await callback(event, data)
    }
  }
}

function resolveSecret<TEnv extends object>(
  env: TEnv,
  sessionConfig: SessionConfig<TEnv> | undefined
): string | undefined {
  if (!sessionConfig) return undefined
  if (sessionConfig.secretEnvKey) {
    return (env as Record<string, unknown>)[sessionConfig.secretEnvKey] as string | undefined
  }
  return sessionConfig.secret
}

async function resolveBeamRequest<TEnv extends object>(
  c: {
    env: TEnv
    req: { raw: Request }
    set: (key: string, value: unknown) => void
  },
  auth: ((request: Request, env: TEnv) => Promise<import('./types').BeamUser | null>) | undefined,
  sessionConfig: SessionConfig<TEnv> | undefined,
  cookieName: string,
  maxAge: number,
  islands = true
): Promise<BeamResolvedRequest<TEnv>> {
  const user = auth ? await auth(c.req.raw, c.env) : null

  let sessionId: string | null = null
  let session: BeamSession
  let cookieSession: CookieSession | null = null
  let sessionSecret: string | undefined

  if (sessionConfig) {
    sessionSecret = resolveSecret(c.env, sessionConfig)
    if (!sessionSecret) {
      throw new Error(
        sessionConfig.secretEnvKey
          ? `Session secret not found in env.${sessionConfig.secretEnvKey}`
          : 'Session secret is required'
      )
    }

    const cookieValue = await getSignedCookie(c as any, sessionSecret, cookieName)
    sessionId = typeof cookieValue === 'string' ? cookieValue : null

    if (!sessionId) {
      sessionId = crypto.randomUUID()
      await setSignedCookie(c as any, cookieName, sessionId, sessionSecret, {
        maxAge,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
      })
    }

    if (sessionConfig.storageFactory) {
      session = sessionConfig.storageFactory(sessionId, c.env)
    } else {
      const existingDataCookie = await getSignedCookie(c as any, sessionSecret, SESSION_DATA_COOKIE)
      let existingData: Record<string, unknown> = {}
      if (typeof existingDataCookie === 'string') {
        try {
          existingData = JSON.parse(existingDataCookie)
        } catch {
          existingData = {}
        }
      }
      cookieSession = new CookieSession(existingData)
      session = cookieSession
    }
  } else {
    session = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    }
  }

  const ctx = createBeamContext<TEnv>({
    env: c.env,
    user,
    request: c.req.raw,
    requestContext: c as unknown as Context,
    session,
    islands,
  })

  let authToken = ''
  if (sessionSecret && sessionId) {
    const tokenPayload: AuthTokenPayload = {
      sid: sessionId,
      uid: user?.id ?? null,
      exp: Date.now() + (sessionConfig?.tokenLifetime ?? DEFAULT_TOKEN_LIFETIME),
    }
    authToken = await signToken(tokenPayload, sessionSecret)
  }

  const resolved: BeamResolvedRequest<TEnv> = {
    ctx,
    user,
    sessionId,
    authToken,
    sessionSecret,
    cookieSession,
  }

  c.set('beam', ctx)
  c.set('beamAuthToken', authToken)
  c.set('beamResolvedRequest', resolved)

  return resolved
}

async function persistCookieSessionIfNeeded<TEnv extends object>(
  c: {
    set: (key: string, value: unknown) => void
  },
  resolved: BeamResolvedRequest<TEnv> | undefined,
  sessionConfig: SessionConfig<TEnv> | undefined,
  maxAge: number
): Promise<void> {
  if (!resolved?.cookieSession || !resolved.cookieSession.isDirty() || !sessionConfig || !resolved.sessionSecret) {
    return
  }

  const dataString = JSON.stringify(resolved.cookieSession.getData())
  await setSignedCookie(c as any, SESSION_DATA_COOKIE, dataString, resolved.sessionSecret, {
    maxAge,
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
  })
}

/**
 * Creates a Beam instance configured with actions.
 * Uses capnweb for RPC, enabling promise pipelining and bidirectional calls.
 *
 * @example
 * ```typescript
 * // app/beam.ts
 * import { createBeam } from '@benqoder/beam'
 * import type { Env } from './types'
 *
 * export const beam = createBeam<Env>({
 *   actions: { createProduct, deleteProduct, confirmDelete }
 * })
 *
 * // app/server.ts
 * import { createApp } from 'honox/server'
 * import { beam } from './beam'
 *
 * const app = createApp({ init: beam.init })
 * export default app
 * ```
 */
export function createBeam<TEnv extends object = object>(
  config: BeamConfig<TEnv>
): BeamInstance<TEnv> {
  const { actions, auth, session: sessionConfig } = config
  const islands = config.islands !== false

  // Session defaults
  const cookieName = sessionConfig?.cookieName ?? 'beam_sid'
  const maxAge = sessionConfig?.maxAge ?? 365 * 24 * 60 * 60 // 1 year
  const tokenLifetime = sessionConfig?.tokenLifetime ?? DEFAULT_TOKEN_LIFETIME

  async function mintAuthToken(ctx: BeamContext<TEnv>): Promise<string> {
    if (!sessionConfig) {
      throw new Error('Session config is required for auth token generation')
    }
    const secret = resolveSecret(ctx.env, sessionConfig)
    if (!secret) {
      throw new Error('Session secret is required for auth token generation')
    }
    const sessionId = await parseSessionFromRequest(ctx.request, cookieName, secret)
    if (!sessionId) {
      throw new Error('No session found - ensure authMiddleware is used')
    }
    return signToken({
      sid: sessionId,
      uid: ctx.user?.id ?? null,
      exp: Date.now() + tokenLifetime,
    }, secret)
  }

  return {
    actions,
    auth,

    /**
     * Middleware that resolves auth, session, and sets beam context in Hono.
     * Use this to share context between Beam and regular Hono routes.
     *
     * @example
     * ```typescript
     * const app = createApp({
     *   init(app) {
     *     app.use('*', beam.authMiddleware())
     *     beam.init(app)
     *   }
     * })
     *
     * // In a route handler:
     * app.get('/api/products', (c) => {
     *   const { user, session } = c.get('beam')
     *   const cart = await session.get('cart')
     * })
     * ```
     */
    authMiddleware(): MiddlewareHandler<{ Bindings: TEnv; Variables: BeamVariables<TEnv> }> {
      return async (c, next) => {
        const resolved = await resolveBeamRequest(c as any, auth, sessionConfig, cookieName, maxAge, islands)
        await next()
        await persistCookieSessionIfNeeded(c as any, resolved, sessionConfig, maxAge)
      }
    },

    /**
     * Generate a short-lived auth token for in-band WebSocket authentication.
     * Use this when you need to generate a token outside of the authMiddleware.
     *
     * @example
     * ```typescript
     * const token = await beam.generateAuthToken(ctx)
     * // Embed in page: <meta name="beam-token" content="${token}">
     * ```
     */
    async generateAuthToken(ctx: BeamContext<TEnv>): Promise<string> {
      return mintAuthToken(ctx)
    },

    /**
     * Init function for HonoX createApp().
     * Registers the WebSocket RPC endpoint using capnweb.
     *
     * SECURITY: Uses in-band authentication pattern to prevent CSWSH attacks.
     * WebSocket connections start unauthenticated, client must call authenticate(token)
     * with a valid token obtained from a same-origin page request.
     *
     * @example
     * ```typescript
     * const app = createApp({
     *   init(app) {
     *     beam.init(app) // defaults to /beam
     *     beam.init(app, { endpoint: '/rpc' }) // custom endpoint
     *   }
     * })
     * ```
     */
    init<E extends HonoEnv>(app: Hono<E>, options?: { endpoint?: string; rpcMiddlewareApp?: Hono<any>; actionFetcher?: ActionFetcher<TEnv>; rpcOptions?: import('capnweb').RpcSessionOptions; allowedOrigins?: string[] | '*'; maxUploadBytes?: number }) {
      const endpoint = options?.endpoint ?? '/beam'
      const tokenPath = tokenRefreshPath(endpoint)
      const allowedOrigins = options?.allowedOrigins
      // Cap multipart (Blob-carrying) action bodies. Defense-in-depth over
      // capnweb's maxMessageSize; guards the in-memory formData() buffer.
      const maxUploadBytes = options?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES
      const actionBasePath = getBeamActionBasePath(endpoint)
      const routeFetcher: RouteFetcher<TEnv> = (request, env) => Promise.resolve(app.fetch(request, env as any))
      let actionFetcher = options?.actionFetcher

      const actionHandler: MiddlewareHandler<{ Bindings: TEnv; Variables: BeamVariables<TEnv> }> = async (c) => {
        if (c.req.header(BEAM_ACTION_REQUEST_HEADER) !== 'action') {
          return c.text('Expected Beam action request', 400)
        }

        const action = c.req.param('action')
        if (!action) {
          return c.text('Missing Beam action name', 400)
        }
        const handler = getActionHandler(actions, action)
        if (!handler) {
          return c.text(`Unknown action: ${action}`, 404)
        }

        let data: Record<string, unknown> = {}
        const contentType = c.req.header('content-type') ?? ''
        let body: Uint8Array<ArrayBuffer>
        try {
          body = await readRequestBodyWithLimit(c.req.raw, maxUploadBytes)
        } catch (error) {
          if (error instanceof PayloadTooLargeError) {
            return c.text('Payload too large', 413)
          }
          throw error
        }

        if (contentType.includes('multipart/form-data')) {
          // Blob-carrying params (see BeamServer.call): JSON params in the
          // __beam_params field, each Blob as its own multipart field.
          try {
            data = await parseMultipartActionData(body, contentType)
          } catch {
            return c.text('Invalid Beam action payload', 400)
          }
        } else {
          const bodyText = new TextDecoder().decode(body)
          if (bodyText.trim()) {
            try {
              const parsed = JSON.parse(bodyText) as unknown
              if (!isActionData(parsed)) {
                return c.text('Invalid Beam action payload', 400)
              }
              data = parsed
            } catch {
              return c.text('Invalid Beam action payload', 400)
            }
          }
        }

        const resolved = c.get('beamResolvedRequest') ?? await resolveBeamRequest(c as any, auth, sessionConfig, cookieName, maxAge, islands)
        const stream = await prepareActionStream(handler, resolved.ctx, data, action)
        await persistCookieSessionIfNeeded(c as any, resolved, sessionConfig, maxAge)

        return new Response(encodeBeamActionStream(stream), {
          headers: {
            'content-type': BEAM_ACTION_STREAM_CONTENT_TYPE,
            'cache-control': 'no-store',
          },
        })
      }

      if (options?.rpcMiddlewareApp) {
        options.rpcMiddlewareApp.post(`${actionBasePath}/:action`, actionHandler as any)
        if (!actionFetcher) {
          actionFetcher = (request, env) => Promise.resolve(options.rpcMiddlewareApp!.fetch(request, env as any))
        }
      }

      app.get(tokenPath, async (c) => {
        c.header('Cache-Control', 'private, no-store')
        if (!isAllowedOrigin(c.req.url, c.req.header('Origin'), allowedOrigins)) {
          return c.json({ error: 'forbidden' }, 403)
        }
        try {
          const resolved = (c.get('beamResolvedRequest' as never) as BeamResolvedRequest<TEnv> | undefined)
            ?? await resolveBeamRequest(c as any, auth, sessionConfig, cookieName, maxAge, islands)
          const token = await mintAuthToken(resolved.ctx)
          return c.json({ token })
        } catch {
          return c.json({ error: 'unauthorized' }, 401)
        }
      })

      app.get(endpoint, async (c) => {
        const upgradeHeader = c.req.header('Upgrade')
        if (upgradeHeader !== 'websocket') {
          return c.text('Expected WebSocket', 426)
        }

        // Origin check — defense-in-depth against Cross-Site WebSocket
        // Hijacking (the in-band token is the primary defense). Default:
        // same-origin only. Override with allowedOrigins (a list, or '*' to
        // disable). A missing Origin header (non-browser client) is allowed.
        if (!isAllowedOrigin(c.req.url, c.req.header('Origin'), allowedOrigins)) {
          return c.text('Forbidden origin', 403)
        }

        // Get the session secret for token verification
        const secret = resolveSecret(c.env as TEnv, sessionConfig)

        if (!secret) {
          return c.text('Session secret is required for secure WebSocket connections', 500)
        }

        // Create PublicBeamServer - client must authenticate to get full API
        const server = new PublicBeamServer(
          secret,
          sessionConfig,
          c.env as TEnv,
          c.req.raw,
          actions as Record<string, ActionHandler<TEnv>>,
          auth,
          routeFetcher,
          actionFetcher,
          actionBasePath,
          islands
        )

        // Use capnweb to handle the RPC connection
        return newWorkersRpcResponse(c.req.raw, server, options?.rpcOptions)
      })
    },
  }
}

/**
 * Public Beam RPC Server - initial unauthenticated API
 *
 * This follows the capnweb in-band authentication pattern:
 * - WebSocket connections start with this unauthenticated API
 * - Client calls authenticate(token) to get the authenticated BeamServer
 * - This prevents Cross-Site WebSocket Hijacking (CSWSH) attacks
 */
class PublicBeamServer<TEnv extends object> extends RpcTarget {
  private secret: string
  private sessionConfig: SessionConfig<TEnv> | undefined
  private env: TEnv
  private request: Request
  private actions: Record<string, ActionHandler<TEnv>>
  private auth: ((request: Request, env: TEnv) => Promise<import('./types').BeamUser | null>) | undefined
  private routeFetcher?: RouteFetcher<TEnv>
  private actionFetcher?: ActionFetcher<TEnv>
  private actionBasePath?: string
  private islands: boolean

  constructor(
    secret: string,
    sessionConfig: SessionConfig<TEnv> | undefined,
    env: TEnv,
    request: Request,
    actions: Record<string, ActionHandler<TEnv>>,
    auth: ((request: Request, env: TEnv) => Promise<import('./types').BeamUser | null>) | undefined,
    routeFetcher?: RouteFetcher<TEnv>,
    actionFetcher?: ActionFetcher<TEnv>,
    actionBasePath?: string,
    islands = true
  ) {
    super()
    this.islands = islands
    this.secret = secret
    this.sessionConfig = sessionConfig
    this.env = env
    this.request = request
    this.actions = actions
    this.auth = auth
    this.routeFetcher = routeFetcher
    this.actionFetcher = actionFetcher
    this.actionBasePath = actionBasePath
  }

  /**
   * Authenticate with a token and return the authenticated API
   * This is the only method available on the public API
   */
  async authenticate(token: string): Promise<BeamServer<TEnv>> {
    // Verify the token
    const payload = await verifyToken(token, this.secret)
    if (!payload) {
      throw new Error('Invalid or expired auth token')
    }

    // Resolve auth (user info is embedded in token, but we re-resolve for fresh data)
    const user = this.auth ? await this.auth(this.request, this.env) : null

    // Resolve session
    let session: BeamSession
    if (this.sessionConfig) {
      const cookieName = this.sessionConfig.cookieName ?? 'beam_sid'
      const sessionId = await parseSessionFromRequest(this.request, cookieName, this.secret)

      // Verify session ID matches token
      if (sessionId !== payload.sid) {
        throw new Error('Session mismatch')
      }

      if (sessionId && this.sessionConfig.storageFactory) {
        session = this.sessionConfig.storageFactory(sessionId, this.env)
      } else if (sessionId) {
        const existingData = await parseSessionDataFromRequest(this.request, this.secret)
        session = new CookieSession(existingData)
      } else {
        session = { get: async () => null, set: async () => {}, delete: async () => {} }
      }
    } else {
      session = { get: async () => null, set: async () => {}, delete: async () => {} }
    }

    // Create authenticated context
    const ctx = createBeamContext<TEnv>({
      env: this.env,
      user,
      request: this.request,
      session,
      islands: this.islands,
    })

    // Return the authenticated BeamServer
    return new BeamServer(ctx, this.actions, this.routeFetcher, this.actionFetcher, this.actionBasePath)
  }
}

/**
 * Generate the auth token meta tag HTML for in-band WebSocket authentication.
 * Call this in your layout/page to inject the token.
 *
 * @example
 * ```tsx
 * // app/routes/_renderer.tsx
 * import { beamTokenMeta } from '@benqoder/beam'
 *
 * export default defineRenderer((c, { Layout, children }) => {
 *   const token = c.get('beamAuthToken')
 *   return (
 *     <html>
 *       <head>
 *         <RawHTML>{beamTokenMeta(token)}</RawHTML>
 *       </head>
 *       <body>{children}</body>
 *     </html>
 *   )
 * })
 * ```
 */
export function beamTokenMeta(token: string): string {
  // Escape any quotes in the token for safe HTML embedding
  const escapedToken = token.replace(/"/g, '&quot;')
  return `<meta name="beam-token" content="${escapedToken}">`
}

export const __beamCreateBeamInternals = {
  signToken,
  verifyToken,
  tokenRefreshPath,
  isAllowedOrigin,
  parseCookies,
  parseSessionFromRequest,
  parseSessionDataFromRequest,
  decodeHtmlEntities,
  computeAssetSignature,
  createBeamContext,
  isAsyncGenerator,
  createDirectActionStream,
  prepareActionStream,
  getActionHandler,
  isActionData,
  readRequestBodyWithLimit,
}

// Export BeamServer for advanced usage (e.g., extending with custom methods)
export { BeamServer, PublicBeamServer }
