# Architecture and codebase walkthrough

A `SamsungTV` instance owns the pairing identity, one command queue and at most one current companion connection. Share that instance across input handlers for the same TV. Two clients have independent queues, even when they use the same IP address.

The shortest path through the code is to follow a key from [the public API](../src/index.ts) to [the socket](../src/socket.ts) and back.

```text
sendKey("KEY_UP")
  → wait for the FIFO slot
  → validate the key and wait out any remaining cooldown
  → reuse a ready connection or connect and obtain a DUID
  → write an encrypted SendRemoteKey Click
  → wait for the TV's matching response
  → record the result, release the slot and report diagnostics
```

## Source map

| File | Responsibility |
| --- | --- |
| [index.ts](../src/index.ts) | Exports `SamsungTV` as both default and named export, plus `SamsungTvError` and public types. Validates options and sessions, coordinates pairing, queues async work, paces clicks and emits `diagnostic` reports. |
| [types.ts](../src/types.ts) | Defines the constructor and operation options, session and device shapes, operation and phase names, reports, and the error class. Internal `Job` objects carry the current phase, combined signal and phase transition function. |
| [pairing.ts](../src/pairing.ts) | Implements HTTP requests, device discovery and PIN page control. Exchanges the hello and acknowledgement with the TV and returns the session ID and derived AES key. The socket setup also uses its HTTP helper. |
| [crypto.ts](../src/crypto.ts) | Keeps each PIN exchange's cryptographic state in closures. Uses SHA-1, AES-128-CBC and a shared secret to verify the handshake. Encodes and decodes companion payloads with AES-128-ECB. The encrypted body travels as a string of decimal bytes. |
| [constants.ts](../src/constants.ts) | Holds the fixed public key, private exponent and prime used by the Samsung SPC pairing protocol. These parameters are shared across pairings. |
| [transform.ts](../src/transform.ts) | Loads the three binary lookup tables and applies Samsung's block transforms to 16-byte blocks during pairing. |
| [socket.ts](../src/socket.ts) | Implements the companion protocol over `ws`. Owns registration, heartbeats, the connection-specific DUID, a single pending wait, encrypted clicks and reply matching. |

## Build and runtime layout

`npm run build` compiles `src/*.ts` to ESM JavaScript and declaration files in `dist/`. The package entry points are `dist/index.js` and `dist/index.d.ts`. TypeScript leaves [data/](../data/) in place. At import time, `dist/transform.js` reads each table synchronously using a URL relative to its own module.

| Static file | Transform | Use |
| --- | --- | --- |
| `data/hello.bin` | `wrapHello`, 10 rounds | Wrap the outgoing handshake block data. |
| `data/response.bin` | `unwrapHello`, 10 rounds | Unwrap the TV's handshake data. |
| `data/session.bin` | `deriveKey`, 3 rounds | Derive the AES key after verifying the TV's proof. |

**Keep `data/` beside `dist/`.** Even restoring a saved session loads these modules. A missing table can fail the import before a client exists. The npm package includes both directories. `session.bin` is a fixed lookup table and never changes when you pair.

## Three pieces of device state

1. **Discovery** reads `/ms/1.0/` on port 8001 and caches a frozen `Device` on the client. Both PIN methods initialize this cache on demand.
2. **Pairing** uses port 8080. `requestPin()` opens `CloudPINPage` and starts step 0. `confirmPin()` exchanges the hello and proof in steps 1 and 2, stores `{ sessionId, aesKey }` and requests that the TV hide the PIN page. The pairing URLs deliberately send the literal `device_id=undefined`, as covered by the pairing test.
3. **Connection** uses port 8000. Each new socket fetches its own DUID for use in key messages. Only the pairing identity is exported by `exportSession()`.

## One queue and one deadline per operation

`init`, `requestPin`, `confirmPin`, `connect`, `disconnect` and `sendKey` all go through `#run`. The first job takes the active slot. A `Set` holds waiting start callbacks in insertion order. When the active job finishes, its `finally` block releases the slot and starts the oldest remaining waiter. Internal discovery and connection work use the current job, so they share its deadline and phase history.

The client combines its lifetime signal, a per-call deadline and the caller's optional `signal` via `AbortSignal.any`. The default timeout is 10,000 ms. A per-call `timeoutMs` replaces that budget for the entire call, including time in the queue.

- A waiting job can time out or abort immediately. It removes only its own callback and can report failure before the active job finishes.
- An active job keeps the slot until its HTTP request, cooldown or socket wait unwinds. Cancelling during cooldown leaves an otherwise healthy connection available.
- `close()` acts immediately outside the queue. It aborts the lifetime signal, drops the socket and clears the identity. `disconnect()` waits its turn and retains the identity.

For a valid key, `#pace` compares it with the previous click attempt. It uses `gapMs` for a different key or `repeatGapMs` for the same key. The interval starts when the previous click settles, including a failed click attempt. Time already elapsed counts toward the interval. Connection setup follows pacing.

## Socket readiness and recovery

The client calls `startService`, tolerating HTTP 404 for that endpoint, then obtains a Socket.IO token from `/socket.io/1`. It opens the WebSocket and waits for the initial `1::` message. During `getDuid` it joins `/com.samsung.companion`, registers `SecondTV` and `RemoteControl`, and requests `NNavi.GetDUID`. Readiness requires both an open WebSocket and a nonempty DUID from the decrypted reply.

The socket replies to `2::` heartbeats and resets an inactivity watchdog on incoming messages. An idle connection loss clears the current socket and emits a report with `operation: "socket"`, `phase: "idle"`, empty timings and `totalMs: 0`. With a session available, the next `connect()` or key can establish a fresh connection.

A click carries the DUID and key code. The socket accepts a `RemoteControl.SendRemoteKey` reply with result `1` or `"1"` as success. Other results for that API produce `KEY_REJECTED` and leave the socket available. Unrelated replies cannot complete the click.

Replies lack a per-click request ID. An interrupted socket wait therefore discards the connection so a late response cannot acknowledge a later click. **There is no automatic replay.** A key whose acknowledgement was lost may already have affected the TV.

## Results and timing

Invalid constructor options or a malformed session can throw `SamsungTvError` synchronously. Async lifecycle failures reject with `SamsungTvError`. `sendKey()` resolves to a boolean and records failures through the same reporting path. A completed operation emits a `diagnostic` with `operation`, optional `key`, final `phase`, `ok`, `timings`, `totalMs` and an optional `error`.

The error carries a `code` and, for a reported operation, its `operation` and `phase`. A key error also identifies the `key`. A normal caller abort produces `ABORTED`, the client's deadline produces `TIMEOUT` and terminal shutdown produces `CLOSED`. A remote close during a pending click produces `DISCONNECTED`. Socket errors can also surface as `SOCKET_ERROR` or `WRITE_FAILED`.

`lastResult` holds the latest report. `lastError` retains the latest failure across successes. `state` describes current work, which may already be the next job when a listener runs.

Phase timings use `performance.now()` in milliseconds. `queue` measures admission time, `cooldown` and `repeatCooldown` measure intentional waits, `write` covers preparing and sending the click through the socket callback, and `tvReply` measures the subsequent wait for the reply. Phases that were skipped have no entry. See [pacing and diagnostics](guides/pacing-and-diagnostics.md) for interpretation.

## Where to verify behavior

Run `npm test` to rebuild and run the offline tests. [Pairing tests](../test/pairing.test.mjs) check the [synthetic fixture](../test/pairing.json), PIN exchange, session handoff and HTTP cancellation. [Socket tests](../test/socket.test.mjs) use a fake socket to check ordering, cooldowns, stalled readiness, cancellation, disconnects and late replies. Their short timing values exercise the implementation and do not measure TV latency.
