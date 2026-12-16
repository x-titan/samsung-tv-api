import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mock, test } from "node:test";
import { encrypt, decrypt } from "../dist/crypto.js";
import { OrsaySocket } from "../dist/socket.js";
import { SamsungTV } from "@x-titan/samsung-tv-api";

const session = { sessionId: "42", aesKey: "01".repeat(16) };
const prefix = "5::/com.samsung.companion:";
const events = new EventEmitter();
let latest;

class FakeSocket extends EventEmitter {
  static OPEN = 1;
  readyState = 1;
  constructor() {
    super();
    latest = this;
    queueMicrotask(() => this.emit("message", Buffer.from("1::")));
  }
  terminate() { this.readyState = 3; }
  send(frame, written) {
    if (!frame.startsWith(prefix)) return;
    const { name, args } = JSON.parse(frame.slice(prefix.length));
    if (name !== "callCommon") return;
    const { body } = decrypt(session.aesKey, args[0].body);
    if (body.api === "GetDUID") {
      if (events.emit("stallDuid")) return;
      return this.reply("NNavi", "GetDUID", "device");
    }
    written();
    events.emit("key", body);
  }
  reply(plugin = "RemoteControl", api = "SendRemoteKey", result = "1") {
    const { body } = encrypt(session, { plugin, api, result });
    this.emit("message", Buffer.from(prefix + JSON.stringify({ name: "receiveCommon", args: [body] })));
  }
}

mock.method(OrsaySocket, "open", () => new FakeSocket());
mock.method(globalThis, "fetch", async url => url.endsWith("/socket.io/1")
  ? new Response("token:60:60:websocket")
  : new Response("", { status: 404 }));


function client(t, options) {
  const tv = new SamsungTV({ session, gapMs: 0, repeatGapMs: 0, timeoutMs: 1500, ...options });
  t.after(() => tv.close());
  return tv;
}

test("queued clicks wait for TV acknowledgements and both cooldowns", async t => {
  const tv = client(t, { gapMs: 20, repeatGapMs: 50 });
  const reports = [];
  tv.on("diagnostic", d => reports.push(d));
  const keys = ["KEY_UP", "KEY_UP", "KEY_DOWN"];
  const sends = keys.map(key => tv.sendKey(key));
  for (const key of keys) {
    const [body] = await once(events, "key");
    assert.equal(body.param1, "device");
    assert.equal(body.param2, "Click");
    assert.equal(body.param3, key);
    assert.equal(tv.state.phase, "tvReply");
    latest.reply("NNavi", "GetDUID", "unrelated");
    assert.equal(tv.state.phase, "tvReply");
    latest.reply();
  }
  assert.deepEqual(await Promise.all(sends), [true, true, true]);
  assert.ok(reports[1].timings.repeatCooldown >= 48);
  assert.ok(reports[2].timings.cooldown >= 18);
  assert.equal(tv.state.operation, null);
});

test("timeout discards the old socket and its late reply", async t => {
  const tv = client(t);
  await tv.connect();
  const old = latest;
  const send = tv.sendKey("KEY_UP", { timeoutMs: 45 });
  assert.equal(await send, false);
  assert.equal(tv.lastError.code, "TIMEOUT");
  assert.equal(tv.lastError.phase, "tvReply");
  assert.equal(old.readyState, 3);
  const next = tv.sendKey("KEY_DOWN");
  await once(events, "key");
  assert.notEqual(latest, old);
  old.reply();
  latest.reply("RemoteControl", "SendRemoteKey", "0");
  assert.equal(await next, false);
  assert.equal(tv.lastError.code, "KEY_REJECTED");
});

test("a stalled GetDUID is bounded and a later connect fetches a new DUID", async t => {
  const tv = client(t);
  const stalled = once(events, "stallDuid");
  const attempt = tv.connect({ timeoutMs: 60 });
  await stalled;
  const old = latest;
  await assert.rejects(attempt, { code: "TIMEOUT", phase: "getDuid" });
  assert.equal(old.readyState, 3);
  assert.equal(tv.connected, false);
  await tv.connect();
  assert.notEqual(latest, old);
  assert.equal(tv.connected, true);
});

test("a queued deadline cannot interrupt an outstanding click", async t => {
  const tv = client(t);
  const active = tv.sendKey("KEY_UP");
  await once(events, "key");
  assert.equal(await tv.sendKey("KEY_DOWN", { timeoutMs: 25 }), false);
  assert.equal(tv.lastError.code, "TIMEOUT");
  assert.equal(tv.lastError.phase, "queue");
  assert.equal(tv.state.queued, 0);
  assert.equal(tv.state.phase, "tvReply");
  latest.reply();
  assert.equal(await active, true);
});

test("abort in queue leaves active command intact, disconnect fails it without replay", async t => {
  const tv = client(t);
  const first = tv.sendKey("KEY_UP");
  await once(events, "key");
  const stop = new AbortController();
  const second = tv.sendKey("KEY_DOWN", { signal: stop.signal });
  stop.abort();
  assert.equal(await second, false);
  assert.equal(tv.lastError.code, "ABORTED");
  assert.equal(tv.lastError.phase, "queue");
  assert.equal(tv.connected, true);
  latest.emit("close", 1006);
  assert.equal(await first, false);
  assert.equal(tv.lastError.code, "DISCONNECTED");
  const next = tv.sendKey("KEY_LEFT");
  assert.equal((await once(events, "key"))[0].param3, "KEY_LEFT");
  latest.reply();
  assert.equal(await next, true);
});

test("cooldown cancellation preserves the socket, close cancels outstanding work", async t => {
  const tv = client(t, { repeatGapMs: 500 });
  const first = tv.sendKey("KEY_UP");
  await once(events, "key");
  latest.reply();
  assert.equal(await first, true);
  const stop = new AbortController();
  const repeat = tv.sendKey("KEY_UP", { signal: stop.signal });
  await Promise.resolve();
  stop.abort();
  assert.equal(await repeat, false);
  assert.equal(tv.lastError.phase, "repeatCooldown");
  assert.equal(tv.connected, true);
  const active = tv.sendKey("KEY_LEFT");
  await once(events, "key");
  const queued = tv.sendKey("KEY_RIGHT");
  tv.close();
  assert.deepEqual(await Promise.all([active, queued]), [false, false]);
  assert.equal(tv.lastError.code, "CLOSED");
  assert.equal(tv.connected, false);
  await assert.rejects(tv.connect(), { code: "CLOSED" });
});

test("an active abort discards the socket and ignores its late reply", async t => {
  const tv = client(t);
  const stop = new AbortController();
  const click = tv.sendKey("KEY_ENTER", { signal: stop.signal });
  await once(events, "key");
  const old = latest;
  stop.abort();
  assert.equal(await click, false);
  assert.equal(tv.lastError.code, "ABORTED");
  assert.equal(tv.lastError.phase, "tvReply");
  assert.equal(old.readyState, 3);
  old.reply();
  await tv.connect();
  assert.equal(tv.connected, true);
});

test("commands on an unpaired or closed client never open a socket", async t => {
  const tv = client(t, { session: undefined });
  const calls = OrsaySocket.open.mock.callCount();
  assert.equal(await tv.sendKey("KEY_INFO"), false);
  assert.equal(tv.lastError.code, "PAIRING_REQUIRED");
  tv.close();
  assert.equal(await tv.sendKey("KEY_UP"), false);
  assert.equal(tv.lastError.code, "CLOSED");
  assert.equal(OrsaySocket.open.mock.callCount(), calls);
});
