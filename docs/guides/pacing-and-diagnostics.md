# Key repeat pacing and diagnostics

Start with the defaults for the UE40H6410 and measure a short sequence on your TV. Each `sendKey()` call requests one `Click`. For a held key, your input handler submits each repeat. The API handles their order and spacing.

## How the gap is chosen

| Constructor option | Default | Applies to |
| --- | ---: | --- |
| `gapMs` | 120 ms | A different key from the previous click attempt. |
| `repeatGapMs` | 240 ms | The same key as the previous click attempt. This replaces the general gap. |
| `timeoutMs` | 10,000 ms | Each operation from enqueue to completion. A call can override it. |

Both gaps are nonnegative integers and `repeatGapMs` must be at least `gapMs`. The timeout must be a positive integer. All three are capped at 2,147,483,647 ms. Invalid constructor values throw `INVALID_OPTION`. Set gaps on the client. Per-call options are `signal` and `timeoutMs`.

The first click has no cooldown. For each later click the client subtracts the time since the previous click **settled** from the selected gap. It waits only for a positive remainder. A failed click attempt also starts this clock. Cancelling a job before it attempts a click does not reset the clock.

Consider `KEY_UP`, `KEY_UP`, `KEY_DOWN` submitted together, the sequence used in the [socket tests](../../test/socket.test.mjs). With the default settings and a ready socket, the order is as follows.

1. The first `KEY_UP` writes and waits for the TV.
2. The second waits in `queue` for the first job. Once active, it observes up to 240 ms of remaining repeat gap before it can write.
3. `KEY_DOWN` waits behind both jobs, including their reply waits and the second job's cooldown. Once active, it observes up to 120 ms of remaining general gap.

These are configured intervals. Scheduling can make the observed wait longer. If your application waits 200 ms after an acknowledged `KEY_UP` and then submits another `KEY_UP`, roughly 40 ms of repeat gap remains. If it waits 300 ms, the report should have no `repeatCooldown` entry.

## Tune one setting at a time

1. Compare a short burst of identical keys with a burst of alternating directions. Keep the same connected client and record the reports below.
2. If fast repeats overshoot while alternating keys behave well, try raising `repeatGapMs` alone, for example from 240 to 300 ms. If different keys also arrive too quickly, increase `gapMs` while keeping `repeatGapMs` at least as large.
3. If intentional waits dominate and every click is acknowledged, reduce the relevant gap in small steps and repeat the comparison. These values are tuning suggestions. The offline test timings use a fake socket.
4. If `queue` grows on every repeat, input is arriving faster than the client can finish clicks. Increasing the gap increases that backlog. Cancel unwanted repeats on release and consider a shorter per-call deadline for inputs that quickly become stale.
5. If `tvReply` dominates, changing the gap only changes the time before the next click. It cannot shorten the time the current TV response takes.

## Cancel the rest of a hold

Create a fresh `AbortController` at the start of a hold. Pass its `signal` to the initial click and every repeat for that hold. Call `abort()` on release and discard that controller. Other keys can use their own signals.

- Waiting repeats leave the queue immediately. They resolve to `false` with `ABORTED` for a normal caller abort.
- A click sleeping in `cooldown` or `repeatCooldown` stops waiting and leaves the socket usable.
- If a click is already waiting on the socket, aborting discards that socket. The TV may already have received the key. A subsequent key can reconnect with the retained session.

See [the key-down and key-up adapter](../examples.md#cancel-repeats-on-release) for the shared signal pattern.

## Read a report

Attach a listener before submitting work. This helper logs the completed operation's fields, including the error code and phase, without printing credentials.

```ts
import type { SamsungTV } from "samsung-tv-api";

export function trace(tv: SamsungTV) {
  tv.on("diagnostic", ({ operation, key, ok, phase, error, totalMs, timings }) => {
    console.log({ operation, key, ok, phase, code: error?.code, totalMs, timings });
  });
}
```

`timings` contains elapsed milliseconds only for phases the job reached. An absent phase was skipped. `phase` is the final phase, including on success. `totalMs` includes all the phases of that operation.

| Phase | What the time measures | What to check |
| --- | --- | --- |
| `queue` | Waiting for the active slot, including earlier operations. | A timeout here means this key never got a turn. Inspect earlier reports and `tv.state.queued`. |
| `prepare` | Work after admission, before the next measured phase. | `INVALID_KEY` indicates a code that failed the `KEY_*` format check. `PAIRING_REQUIRED` can occur before any socket work. |
| `cooldown`, `repeatCooldown` | Intentional wait for a different or identical key. | Compare with the selected gap. A timeout here precedes this key's write. |
| `startService`, `handshake`, `websocket` | Starting the companion service, getting a Socket.IO token and waiting for the initial socket message. | Frequent setup on successive keys suggests repeated connection loss or teardown. |
| `getDuid` | Companion registration and the encrypted device ID exchange. | The socket cannot send a key until this succeeds. Check connectivity and [session recovery](lifecycle-and-sessions.md). |
| `write` | Preparing the encrypted click and waiting for the WebSocket send callback. | `WRITE_FAILED` indicates a callback error. A completed write alone does not establish acceptance. |
| `tvReply` | Waiting after the callback for a matching encrypted reply. | This includes network and TV response time. `KEY_REJECTED` means a negative result. A timeout leaves the outcome uncertain. |

`tv.state.operation` and `tv.state.phase` describe active work. `tv.state.queued` counts waiting jobs only. `tv.lastResult` can change as soon as another job reports, and `tv.lastError` survives later successes. For overlapping submissions, use each call's boolean and the stream of reports. A cancelled waiter can report before the active job.

An idle socket failure has `operation: "socket"` and `phase: "idle"`. Its zero total and empty timings represent a connection event outside a pending socket wait. During a pending click, a disconnect instead fails that operation. A later call can reconnect without replaying the uncertain click.
