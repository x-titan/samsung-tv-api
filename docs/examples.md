# TypeScript and ESM examples

Run `npm ci` and `npm run build` in the project directory. Save the examples as the named `.mts` files beside `package.json`, outside `src/`. Node.js 22.14+ can run these examples with `node --experimental-strip-types filename.mts`. They import the built package through its own name, `samsung-tv-api`.

The examples use a real TV and send real clicks when run. The helper functions and CLI below belong to the consumer. The library itself does not prompt for input, save files or start a service.

## Pair and send two keys

Save as `pair.mts` and run `node --experimental-strip-types pair.mts` for a one-time pairing check. This example keeps the session in memory. To keep it across runs, start with the next example instead.

```ts
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import SamsungTV, { SamsungTvError } from "samsung-tv-api";

const tv = new SamsungTV({ ip: "192.168.8.100" });
const input = createInterface({ input: stdin, output: stdout });
try {
  await tv.requestPin();
  const pin = await input.question("Enter the four digits on the TV: ");
  await tv.confirmPin(pin);
  await tv.connect();

  for (const key of ["KEY_UP", "KEY_DOWN"]) {
    if (!(await tv.sendKey(key, { timeoutMs: 3000 }))) {
      console.error(key, tv.lastError?.code, tv.lastError?.phase);
      process.exitCode = 1;
      break;
    }
  }
} catch (error) {
  if (!(error instanceof SamsungTvError)) throw error;
  console.error(error.operation, error.phase, error.code, error.message);
  process.exitCode = 1;
} finally {
  input.close();
  tv.close();
}
```

## Reuse a session across runs

Save both files below in the same directory. `session.mts` exports an application helper. It pairs only when the session file is missing, checks connectivity before saving and returns an open client to its caller.

The file contains the AES key in plaintext. Keep it private. The example requests owner-only permissions on systems that support them and uses `wx` to avoid overwriting an existing file. Use storage appropriate for your application. A parse error, invalid session or failed connection propagates to the caller so that a network outage cannot automatically replace the saved record.

**`session.mts`**

```ts
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import SamsungTV, { type Session } from "samsung-tv-api";

const path = join(homedir(), ".samsung-ue40h6410.json");

async function loadSession(): Promise<Session | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = JSON.parse(text);
  if (!value || typeof value !== "object") throw new Error("Invalid session file");
  return value as Session; // The constructor checks sessionId and aesKey.
}

export async function openTV(): Promise<SamsungTV> {
  const session = await loadSession();
  const tv = new SamsungTV({ ip: "192.168.8.100", session });
  try {
    if (!session) {
      await tv.requestPin();
      const input = createInterface({ input: stdin, output: stdout });
      try {
        await tv.confirmPin(await input.question("TV PIN: "));
      } finally {
        input.close();
      }
    }
    await tv.connect();
    if (!session) {
      const identity = tv.exportSession();
      if (!identity) throw new Error("No session to save");
      await writeFile(path, JSON.stringify(identity), { flag: "wx", mode: 0o600 });
    }
    return tv;
  } catch (error) {
    tv.close();
    throw error;
  }
}
```

**`reuse.mts`**

```ts
import { openTV } from "./session.mts";

const tv = await openTV();
try {
  const ok = await tv.sendKey("KEY_INFO");
  if (!ok) console.error(tv.lastError?.code, tv.lastError?.phase);
} finally {
  tv.close();
}
```

Run `node --experimental-strip-types reuse.mts` twice. With no existing file, the first run requests a PIN and saves the verified identity. The second constructs the client from that file and connects without requesting a PIN. Each run sends one `KEY_INFO`.

If a saved identity stops working, follow [session recovery](guides/lifecycle-and-sessions.md). When you decide to pair again, move the old record aside first so the helper can create a new one.

## Cancel repeats on release

Save as `held.mts`. Create one adapter per physical key, passing the same connected client to each. Call `down()` for the initial key-down event and each subsequent repeat from your input source. Call `up()` on release or loss of focus. These two functions are application callbacks.

```ts
import type { SamsungTV } from "samsung-tv-api";

export function bindKey(tv: SamsungTV, key: string) {
  let hold: AbortController | undefined;
  return {
    down(): Promise<boolean> {
      hold ??= new AbortController();
      return tv.sendKey(key, { signal: hold.signal });
    },
    up(): void {
      hold?.abort();
      hold = undefined;
    },
  };
}
```

To try the adapter, save this short simulation as `release.mts` alongside `session.mts` and `held.mts`. It submits three clicks and simulates a release after 150 ms. The timer represents user input. The client sets the key spacing.

```ts
import { openTV } from "./session.mts";
import { bindKey } from "./held.mts";

const tv = await openTV();
const upArrow = bindKey(tv, "KEY_UP");
tv.on("diagnostic", ({ key, phase, error }) => {
  console.log(key, phase, error?.code);
});
try {
  const clicks = [upArrow.down(), upArrow.down(), upArrow.down()];
  setTimeout(() => upArrow.up(), 150);
  console.log(await Promise.all(clicks));
} finally {
  upArrow.up();
  tv.close();
}
```

The results depend on when the TV responds. Cancelling a queued click prevents it from being sent. Cancelling a click already in flight can return `false` even if the TV acted on it. See [pacing and diagnostics](guides/pacing-and-diagnostics.md).

## A thin CLI consumer

Save as `remote.mts` beside `session.mts`. Run `node --experimental-strip-types remote.mts KEY_UP KEY_UP KEY_DOWN`. The CLI reads arguments, opens one client, reports results and closes it. All calls are submitted together. The client serializes them and applies the repeat and general gaps.

```ts
import { openTV } from "./session.mts";

const keys = process.argv.slice(2);
if (!keys.length) throw new Error("Supply one or more KEY_* arguments");

const tv = await openTV();
tv.on("diagnostic", ({ key, ok, phase, timings, error }) => {
  console.log({ key, ok, phase, timings, code: error?.code });
});

try {
  const results = await Promise.all(keys.map(key => tv.sendKey(key)));
  if (results.includes(false)) process.exitCode = 1;
} finally {
  tv.close();
}
```

`Promise.all` preserves argument order in the result array. Diagnostic events reflect completion order, which can differ when a queued job times out or is cancelled. Separate CLI processes have independent queues. For a long-running consumer, open one client for the TV, share it across handlers and close it on shutdown.
