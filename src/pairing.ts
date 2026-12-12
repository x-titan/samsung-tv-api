import { beginPairing } from "./crypto.js";
import { SamsungTvError, type Config, type Device, type Job, type Session } from "./types.js";

const pinPage = "8080/ws/apps/CloudPINPage";

export async function request(ip: string, path: string, signal: AbortSignal,
  { allow404, ...options }: RequestInit & { allow404?: boolean } = {}) {
  signal.throwIfAborted();
  const response = await fetch(`http://${ip}:${path}`, {
    ...options, signal, redirect: "manual",
  });
  const text = await response.text();
  if (!response.ok && !(allow404 && response.status === 404)) {
    throw new SamsungTvError("HTTP_ERROR", `TV returned HTTP ${response.status}`);
  }
  return text;
}

export async function discover(ip: string, signal: AbortSignal): Promise<Device> {
  const tv = JSON.parse(await request(ip, "8001/ms/1.0/", signal));
  if (typeof tv.DeviceID !== "string" || !tv.DeviceID) {
    throw new SamsungTvError("PROTOCOL", "Missing DeviceID");
  }
  return Object.freeze({ id: tv.DeviceID, name: tv.DeviceName, model: tv.ModelName });
}

function pairingPath(config: Config, step: number) {
  // Preserve the literal device_id used in the verified H-series handshake.
  return `8080/ws/pairing?step=${step}&app_id=${encodeURIComponent(config.appId)}&device_id=undefined`;
}

export async function showPin(config: Config, { signal, enter }: Job) {
  enter("pinPage");
  await request(config.ip, pinPage, signal, { method: "POST" });
  enter("pairingStart");
  await request(config.ip, pairingPath(config, 0) + "&type=1", signal);
}

export function hidePin(ip: string, signal: AbortSignal) {
  return request(ip, pinPage + "/run", signal, { method: "DELETE" });
}

export async function pair(config: Config, pin: string, { signal, enter }: Job): Promise<Session> {
  async function exchange(step: number, data: object) {
    const text = await request(config.ip, pairingPath(config, step), signal, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ auth_Data: { auth_type: "SPC", ...data } }),
    });
    const auth = JSON.parse(text).auth_data;
    if (!auth) throw new SamsungTvError("PAIRING_FAILED", "TV did not return pairing data");
    return JSON.parse(auth);
  }

  enter("pairingHello");
  const handshake = beginPairing(config.userId, pin);
  const hello = await exchange(1, { GeneratorServerHello: handshake.hello });
  const proof = handshake.verifyHello(hello.GeneratorClientHello);
  enter("pairingAck");
  const ack = await exchange(2, { request_id: hello.request_id, ServerAckMsg: proof.serverAck });
  return { sessionId: ack.session_id, aesKey: proof.verifyAck(ack.ClientAckMsg) };
}
