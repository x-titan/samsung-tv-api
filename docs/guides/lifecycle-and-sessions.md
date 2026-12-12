# Pairing, session persistence and recovery

For a new TV, request the PIN once and confirm the digits on screen. For a returning TV, load its saved session and try `connect()` first. Requesting a new PIN starts another pairing exchange and drops the current connection.

See [the runnable examples](../examples.md) for first pairing and a two-run file example.

## Pair for the first time

1. Create one `SamsungTV` for the TV. The default IP is `192.168.8.100` unless `TV_IP` is set. You can pass `ip` explicitly. Call `await tv.init()` if you want to inspect `tv.device` first. Both PIN methods perform discovery automatically when needed.
2. Call `await tv.requestPin()`. This opens the PIN page and starts the exchange. After success, `tv.state.pinRequested` is `true`. Wait for input in your application. The time spent reading the PIN between calls is outside either call's timeout.
3. Pass the current code to `await tv.confirmPin(pin)` as a **four-digit string**. For a display of `0123`, pass `"0123"`. Parsing it as a number would lose the leading zero. The client trims surrounding whitespace and checks for exactly four digits.
4. After verification, the client stores the session, clears `pinRequested` and asks the TV to hide the PIN page. `confirmPin()` resolves without returning credentials. Use `tv.exportSession()` to obtain a copy.
5. Call `await tv.connect()` to check the encrypted connection before sending a key. The first `sendKey()` can also connect on demand. Check the returned boolean.

Each async method accepts `{ signal, timeoutMs }` as its last argument. For example, `await tv.confirmPin(pin, { timeoutMs: 15_000 })` changes only that call's deadline. Lifecycle methods reject on failure. To diagnose a failed key, read its `diagnostic` event or `tv.lastError`.

### When pairing fails

| Observation | What to do |
| --- | --- |
| `INVALID_PIN` | Check all four digits against the current display. If the PIN page has gone away, request a new code. |
| `PAIRING_FAILED` or `PROTOCOL` during `pairingHello` or `pairingAck` | The exchange did not provide the expected data or proof. Check the target TV and start a fresh exchange if needed. |
| Failure in `hidePin` | The client has already stored the new identity. Check `tv.paired` and try `connect()` before restarting the exchange. |
| `PAIRING_REQUIRED` | The client lacks an identity or a PIN request is still pending. Check `tv.state.pinRequested`. Finish that exchange or create a client with a saved session. |

Starting a new PIN request does not immediately erase a previous identity. While `pinRequested` is true, `paired` can also be true and `connect()` can still reject. Save a replacement session only after confirming and checking the new connection.

## Persist the session across runs

`exportSession()` returns `null` if the client has no identity. Otherwise it returns a copy with two fields.

| Field | Value |
| --- | --- |
| `sessionId` | A number or digit string representing a nonnegative safe integer. Preserve the exported value. |
| `aesKey` | A 16-byte AES key represented by 32 hexadecimal characters. |

**The application chooses where to store this secret.** Keep it private, associate it with the same TV and avoid logging or committing it. Neither the PIN nor the socket's DUID belongs in this record. The library never updates a session file for you.

On the next run, read the record and pass it as `new SamsungTV({ session })`, specifying the TV's `ip` too if necessary. The constructor validates the shape locally. `tv.paired` means an identity is present. A successful `connect()` establishes that the client received a usable encrypted DUID on this connection.

## Disconnect or close

| Call | Pending work | Session and reuse |
| --- | --- | --- |
| `await tv.disconnect()` | Runs after earlier queued operations. It does not cancel a burst of keys. | Drops the socket and retains the session. A later `connect()` or key can reconnect. |
| `tv.close()` | Immediately signals cancellation to active and waiting operations. Calling it again is safe. | Clears the local identity. `exportSession()` then returns `null`. Future lifecycle calls reject with `CLOSED` and keys return `false`. Create a new client to resume. |

Export before closing. Use `try`/`finally` for terminal cleanup. Closing a client leaves copies already saved by your application untouched.

## Recover after a restart or lost connection

1. **Check the failure phase.** A failure during `startService`, `handshake` or `websocket` can reflect an unavailable TV. Wait for the TV and network to return. Keep the saved session while investigating.
2. **Try a fresh connection.** If the client still considers an old socket ready, `connect()` will reuse it. Call `await tv.disconnect()` first to force a new handshake, then `await tv.connect()`. After the client has already dropped a broken socket, calling `connect()` alone is sufficient.
3. **Check the encrypted response.** Repeated `PROTOCOL` failures or `TIMEOUT` in `getDuid` can justify checking the saved session and target TV. Neither error establishes that a session expired. The API has no expiry timestamp or automatic PIN refresh.
4. **Re-pair deliberately if needed.** If the TV is reachable but the identity no longer works, repeat the PIN flow, verify `connect()` and update the stored record. If construction threw `INVALID_SESSION`, inspect the saved data or start with a new client without `session`.
5. **Decide whether another click is appropriate.** A timeout or disconnect during `write` or `tvReply` leaves delivery uncertain. The next key can reconnect, but the API never resends the previous click.

For a breakdown of queue delays and socket failures, see [pacing and diagnostics](pacing-and-diagnostics.md).
