import type { Context } from 'hono';
import { RpcTarget } from 'capnweb';
import type { ActionHandler, ActionResponse, VisitOptions, VisitResponse, BeamConfig, BeamInstance, BeamContext, BeamSession, SessionConfig, AuthTokenPayload } from './types';
/** Same-origin refresh path for the short-lived WS auth token. */
export declare function tokenRefreshPath(endpoint: string): string;
declare function isAllowedOrigin(requestUrl: string, originHeader: string | undefined, allowedOrigins?: string[] | '*'): boolean;
declare function readRequestBodyWithLimit(request: Request, maxBytes: number): Promise<Uint8Array<ArrayBuffer>>;
/**
 * Sign an auth token payload using HMAC-SHA256
 */
declare function signToken(payload: AuthTokenPayload, secret: string): Promise<string>;
/**
 * Verify and decode an auth token
 */
declare function verifyToken(token: string, secret: string): Promise<AuthTokenPayload | null>;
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
export declare class KVSession implements BeamSession {
    private sessionId;
    private kv;
    constructor(sessionId: string, kv: KVNamespace);
    private key;
    get<T = unknown>(key: string): Promise<T | null>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<void>;
}
/**
 * Cookie-based session storage (default).
 * Stores all session data in a signed cookie (~4KB limit).
 * Good for: cart, preferences, small state.
 * For larger data, use KVSession or custom storage.
 */
export declare class CookieSession implements BeamSession {
    private data;
    private _dirty;
    constructor(initialData?: Record<string, unknown>);
    get<T = unknown>(key: string): Promise<T | null>;
    set<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<void>;
    /** Check if session data has been modified */
    isDirty(): boolean;
    /** Get all session data (for serializing to cookie) */
    getData(): Record<string, unknown>;
}
/**
 * Parse cookies from raw request (for WebSocket context)
 */
declare function parseCookies(request: Request): Record<string, string>;
/**
 * Verify and parse a session ID from raw request cookies (WebSocket context).
 */
declare function parseSessionFromRequest(request: Request, cookieName: string, secret: string): Promise<string | null>;
/**
 * Verify and parse session data from raw request cookies (WebSocket context).
 */
declare function parseSessionDataFromRequest(request: Request, secret: string): Promise<Record<string, unknown>>;
type RouteFetcher<TEnv extends object> = (request: Request, env: TEnv) => Promise<Response>;
type ActionFetcher<TEnv extends object> = (request: Request, env: TEnv) => Promise<Response>;
declare function decodeHtmlEntities(value: string): string;
declare function computeAssetSignature(headHtml: string): string;
/**
 * Create a BeamContext with script(), render(), modal(), drawer() helpers
 */
declare function createBeamContext<TEnv>(base: {
    env: TEnv;
    user: import('./types').BeamUser | null;
    request: Request;
    requestContext?: Context;
    session: BeamSession;
    /** false: the app has no React islands, so ctx.island()/removeIsland() refuse. */
    islands?: boolean;
}): BeamContext<TEnv>;
declare function isAsyncGenerator(value: unknown): value is AsyncGenerator<unknown>;
declare function getActionHandler<TEnv extends object>(actions: Record<string, ActionHandler<TEnv>>, action: string): ActionHandler<TEnv> | null;
declare function isActionData(value: unknown): value is Record<string, unknown>;
declare function createDirectActionStream<TEnv extends object>(handler: ActionHandler<TEnv>, ctx: BeamContext<TEnv>, data: Record<string, unknown>, action?: string): ReadableStream<ActionResponse>;
declare function prepareActionStream<TEnv extends object>(handler: ActionHandler<TEnv>, ctx: BeamContext<TEnv>, data: Record<string, unknown>, action?: string): Promise<ReadableStream<ActionResponse>>;
/**
 * Beam RPC Server - extends RpcTarget for capnweb integration
 *
 * This enables:
 * - Promise pipelining (multiple calls in one round-trip)
 * - Bidirectional RPC (server can call client callbacks)
 * - Pass-by-reference (RpcTarget objects stay on origin)
 * - Function callbacks (pass functions over RPC)
 */
declare class BeamServer<TEnv extends object> extends RpcTarget {
    private ctx;
    private actions;
    private routeFetcher?;
    private actionFetcher?;
    private actionBasePath?;
    private clientCallback;
    constructor(ctx: BeamContext<TEnv>, actions: Record<string, ActionHandler<TEnv>>, routeFetcher?: RouteFetcher<TEnv>, actionFetcher?: ActionFetcher<TEnv>, actionBasePath?: string);
    /**
     * Call an action handler, returning a ReadableStream of ActionResponses.
     * Supports both regular handlers (single response) and async generators (multiple responses).
     * cap'n web 0.6+ transfers ReadableStream natively with flow control and multiplexing.
     */
    call(action: string, data?: Record<string, unknown>): ReadableStream<ActionResponse>;
    visit(url: string, options?: VisitOptions): Promise<VisitResponse>;
    /**
     * Register a client callback for server-initiated updates
     * This enables bidirectional communication - server can push to client
     */
    registerCallback(callback: (event: string, data: unknown) => void): void;
    /**
     * Keep-alive round trip: the client calls this while the page is visible so an
     * idle socket is not dropped, and to notice a dead one before a click hangs.
     */
    ping(): true;
    /**
     * Notify connected client (if callback registered)
     */
    notify(event: string, data: unknown): Promise<void>;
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
export declare function createBeam<TEnv extends object = object>(config: BeamConfig<TEnv>): BeamInstance<TEnv>;
/**
 * Public Beam RPC Server - initial unauthenticated API
 *
 * This follows the capnweb in-band authentication pattern:
 * - WebSocket connections start with this unauthenticated API
 * - Client calls authenticate(token) to get the authenticated BeamServer
 * - This prevents Cross-Site WebSocket Hijacking (CSWSH) attacks
 */
declare class PublicBeamServer<TEnv extends object> extends RpcTarget {
    private secret;
    private sessionConfig;
    private env;
    private request;
    private actions;
    private auth;
    private routeFetcher?;
    private actionFetcher?;
    private actionBasePath?;
    private islands;
    constructor(secret: string, sessionConfig: SessionConfig<TEnv> | undefined, env: TEnv, request: Request, actions: Record<string, ActionHandler<TEnv>>, auth: ((request: Request, env: TEnv) => Promise<import('./types').BeamUser | null>) | undefined, routeFetcher?: RouteFetcher<TEnv>, actionFetcher?: ActionFetcher<TEnv>, actionBasePath?: string, islands?: boolean);
    /**
     * Authenticate with a token and return the authenticated API
     * This is the only method available on the public API
     */
    authenticate(token: string): Promise<BeamServer<TEnv>>;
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
export declare function beamTokenMeta(token: string): string;
export declare const __beamCreateBeamInternals: {
    signToken: typeof signToken;
    verifyToken: typeof verifyToken;
    tokenRefreshPath: typeof tokenRefreshPath;
    isAllowedOrigin: typeof isAllowedOrigin;
    parseCookies: typeof parseCookies;
    parseSessionFromRequest: typeof parseSessionFromRequest;
    parseSessionDataFromRequest: typeof parseSessionDataFromRequest;
    decodeHtmlEntities: typeof decodeHtmlEntities;
    computeAssetSignature: typeof computeAssetSignature;
    createBeamContext: typeof createBeamContext;
    isAsyncGenerator: typeof isAsyncGenerator;
    createDirectActionStream: typeof createDirectActionStream;
    prepareActionStream: typeof prepareActionStream;
    getActionHandler: typeof getActionHandler;
    isActionData: typeof isActionData;
    readRequestBodyWithLimit: typeof readRequestBodyWithLimit;
};
export { BeamServer, PublicBeamServer };
//# sourceMappingURL=createBeam.d.ts.map