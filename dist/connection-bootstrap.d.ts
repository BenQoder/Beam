/**
 * Explicitly imported bootstrap entry can overlap the native handshake with
 * application loading. It sends no RPC messages, authenticates no user and
 * installs no UI handlers. Cookies are captured now, as with eager connection.
 */
export declare function bootstrapBeamConnection(): boolean;
/** Internal synchronous handoff; the normal client owns auth and all effects. */
export declare function withBootstrappedSocket<T>(url: string, token: string, createSession: (transport: string | WebSocket) => T): T;
//# sourceMappingURL=connection-bootstrap.d.ts.map