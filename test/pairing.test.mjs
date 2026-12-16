import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import SamsungTV from "@x-titan/samsung-tv-api";
import { beginPairing, decrypt, encrypt } from "../dist/crypto.js";

// Synthetic handshake and frame verified against the original implementation.
// No TV-specific secrets or captured network responses.
const vector = JSON.parse(readFileSync(new URL("pairing.json", import.meta.url), "utf8"));

test("SPC handshake, acknowledgement and encrypted frame match reference bytes", () => {
  const handshake = beginPairing(vector.userId, vector.pin);
  assert.equal(handshake.hello, vector.hello);
  const proof = handshake.verifyHello(vector.clientHello);
  assert.equal(proof.serverAck, vector.serverAck);
  const aesKey = proof.verifyAck(vector.clientAck);
  assert.equal(aesKey, vector.aesKey);
  assert.deepEqual(encrypt({ aesKey, sessionId: "123" }, vector.payload), vector.expected);
  assert.deepEqual(decrypt(aesKey, [vector.expected.body]), vector.payload);
});

test("invalid PIN and invalid client proof fail separately", () => {
  const wrong = beginPairing(vector.userId, "0124");
  assert.throws(() => wrong.verifyHello(vector.clientHello), { code: "INVALID_PIN" });
  const proof = beginPairing(vector.userId, vector.pin).verifyHello(vector.clientHello);
  assert.throws(() => proof.verifyAck("00".repeat(36)), { code: "PAIRING_FAILED" });
});

test("discovery, PIN request, confirmation, cleanup and session handoff", async t => {
  const calls = [];
  const auth = data => Response.json({ auth_data: JSON.stringify(data) });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    const step = searchParams.get("step");
    calls.push([options.method ?? "GET", pathname, step]);
    if (pathname === "/ms/1.0/") return Response.json({ DeviceID: "synthetic" });
    if (step === "0") {
      assert.equal(searchParams.get("type"), "1");
      assert.equal(searchParams.get("device_id"), "undefined");
    }
    if (step === "1") {
      assert.deepEqual(JSON.parse(options.body).auth_Data, {
        auth_type: "SPC", GeneratorServerHello: vector.hello,
      });
      return auth({ GeneratorClientHello: vector.clientHello, request_id: 7 });
    }
    if (step === "2") {
      assert.deepEqual(JSON.parse(options.body).auth_Data, {
        auth_type: "SPC", ServerAckMsg: vector.serverAck, request_id: 7,
      });
      return auth({ ClientAckMsg: vector.clientAck, session_id: "123" });
    }
    return new Response("");
  });
  const tv = new SamsungTV({ userId: vector.userId });
  t.after(() => tv.close());
  await tv.requestPin();
  assert.equal(tv.state.pinRequested, true);
  await tv.confirmPin(vector.pin);
  assert.deepEqual(calls, [
    ["GET", "/ms/1.0/", null],
    ["POST", "/ws/apps/CloudPINPage", null],
    ["GET", "/ws/pairing", "0"],
    ["POST", "/ws/pairing", "1"],
    ["POST", "/ws/pairing", "2"],
    ["DELETE", "/ws/apps/CloudPINPage/run", null],
  ]);
  assert.equal(tv.state.pinRequested, false);
  const session = tv.exportSession();
  assert.deepEqual(session, { aesKey: vector.aesKey, sessionId: "123" });
  const restored = new SamsungTV({ session });
  assert.equal(restored.paired, true);
  restored.close();
});

test("aborting discovery cancels the underlying HTTP request", async t => {
  const stop = new AbortController();
  let aborted = false;
  t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => {
      aborted = true;
      reject(signal.reason);
    });
    stop.abort();
  }));
  const tv = new SamsungTV();
  await assert.rejects(tv.init({ signal: stop.signal }), { code: "ABORTED", phase: "discovery" });
  assert.equal(aborted, true);
  tv.close();
});
