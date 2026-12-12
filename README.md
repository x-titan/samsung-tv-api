# Samsung TV API

A standalone ESM library for Node.js 22.14+ targeting the Samsung UE40H6410 (2014 Orsay). Run `npm ci` and `npm run build` in this directory. Run `npm test` to build and exercise the offline tests. Keep the `data` directory alongside `dist` when deploying. The npm package includes both.

## Pair and send a key

Use one client per TV. Pass the displayed four digits as a string to preserve leading zeroes. The application supplies the PIN input function.

```ts
import SamsungTV from "samsung-tv-api";

export async function pairAndSend(readPin: () => Promise<string>, signal: AbortSignal) {
  const tv = new SamsungTV({
    ip: "192.168.8.100",
    gapMs: 120,
    repeatGapMs: 240,
    timeoutMs: 10_000,
  });
  tv.on("diagnostic", ({ operation, key, timings, error }) => {
    console.log(operation, key, timings, error?.code, error?.phase);
  });

  try {
    await tv.requestPin({ signal });
    await tv.confirmPin(await readPin(), { signal });
    await tv.connect({ signal });
    const ok = await tv.sendKey("KEY_INFO", { signal, timeoutMs: 3000 });
    if (!ok) throw tv.lastError;
    return tv.exportSession();
  } finally {
    tv.close();
  }
}
```

Import from `./dist/index.js` when running directly from the project directory. The constructor also accepts `appId`, `userId` and `session`. Defaults honor `TV_IP`, `TV_APP_ID` and `TV_USER_ID` if set.

## Lifecycle and recovery

- `init()` discovers and caches the TV information. Both PIN methods initialize automatically.
- `requestPin()` opens the PIN page and starts a fresh pairing exchange. A previously displayed PIN may no longer work. `confirmPin(pin)` completes the current exchange.
- `exportSession()` returns a copy of the sensitive session ID and AES key, or `null`. The library writes nothing to disk. To reuse a valid session, pass it to `new SamsungTV({ session })` for the same TV. Session validity after a TV restart depends on the TV.
- `connect()` waits for the encrypted device ID response. `disconnect()` retains pairing. The next key reconnects automatically. `close()` is terminal and immediately cancels active and queued work.
- Each asynchronous operation accepts `{ signal, timeoutMs }`. The deadline starts at enqueue time. Lifecycle failures reject with `SamsungTvError`. `sendKey()` resolves to `true` only for an affirmative TV acknowledgement, and resolves to `false` on failure.
- Keys use one FIFO queue with the lifecycle operations. Each repeat is a click. The cooldown starts after the preceding click settles. Send repeated calls with a shared signal to cancel remaining clicks on release. Interrupting a click already sent discards that socket. The TV may have acted on the click, so it is never automatically replayed.

## Diagnostics

Inspect `state` for the current phase, queue length and connection status. `lastResult` is the most recent report and `lastError` retains the most recent failure. Use the `diagnostic` event to track every operation under concurrent calls.

All timing values are milliseconds. `queue` is time waiting for earlier work, `cooldown` and `repeatCooldown` are intentional delays, `write` is the socket write, and `tvReply` is the wait for the TV acknowledgement. A separate `getDuid` phase tracks connection readiness. A timeout or abort in the queue or cooldown leaves a healthy socket open.

## Documentation

- [Architecture and codebase walkthrough](docs/architecture.md)
- [Pairing, session persistence and recovery](docs/guides/lifecycle-and-sessions.md)
- [Key repeat pacing and diagnostics](docs/guides/pacing-and-diagnostics.md)
- [TypeScript and ESM examples](docs/examples.md)
