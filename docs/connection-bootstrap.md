# Optional connection bootstrap

Import `@benqoder/beam/bootstrap` from a small, separately built module before
loading the full client. The page must opt into eager connection with
`<meta name="beam-auto-connect" content="true">` (or the existing global flag).
Place the bootstrap script after the endpoint, token and eager-connection meta
tags. The normal client script and application validation keep their original
order.

```ts
// app/bootstrap.ts — build separately from the full application client
import '@benqoder/beam/bootstrap'
```

```html
<meta name="beam-endpoint" content="/beam">
<meta name="beam-token" content="SERVER_GENERATED_TOKEN">
<meta name="beam-auto-connect" content="true">
<script type="module" async src="/static/bootstrap.js"></script>
<script type="module" src="/static/client.js"></script>
```

The package's bootstrap entry is standalone: it does not load CapnWeb, islands,
reactivity, behaviors or the full client. Keep the application's bootstrap entry
separate too; inspect its emitted imports to avoid introducing another shared
chunk request before connection establishment.

The bootstrap opens a native WebSocket only. It does not authenticate, refresh
tokens, register callbacks, send RPC messages, run actions or change the DOM.
The full client resolves its token and authenticates normally, adopting the
preopened socket synchronously only when the Document, framework version,
endpoint and exact token still match. Both connecting and open sockets are
supported through CapnWeb's public WebSocket overload.

There is at most one bootstrap attempt per Document. A late bootstrap import
after the full runtime exists is a no-op. Missing/near-expiry tokens, hidden or
offline documents, mismatched configuration, server messages before handoff,
transport errors, pagehide and a ten-second deadline discard an unused socket.
Failed adoption falls back to the normal transport before any action begins;
actions are never replayed. The full client owns lifecycle and reconnection
after adoption. The bootstrap retains no socket or token in its terminal
registry.

Cookies are captured when the native WebSocket is constructed. As with eager
or retained connections, this does not guarantee the browser's HttpOnly cookies
are unchanged at later adoption. Applications that need current authorization
for each action must retain their per-call middleware and revocation checks.
This feature does not cache authorization or make a handshake context current
for future actions.

Fixed performance marks are available when the browser supports them:
`beam:bootstrap:start`, `beam:bootstrap:open`, `beam:bootstrap:adopt`, and
`beam:bootstrap:discard`. Marks contain no token, endpoint or user data.
Compare navigation-to-finished-content time against an otherwise identical
client without the early entry. The bootstrap overlaps transport establishment
with application loading; it does not remove authentication or data-query time.
An already-cached or tiny client may have little overlap available, and an extra
script request can outweigh the benefit. Measure both cold and warm cases.
