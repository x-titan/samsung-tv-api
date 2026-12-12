import WebSocket from "ws";
import { decrypt, encrypt } from "./crypto.js";
import { request } from "./pairing.js";
import { SamsungTvError, type EnterPhase, type Session } from "./types.js";

const namespace = "/com.samsung.companion";
const prefix = `5::${namespace}:`;

interface Reply {
  plugin: string;
  api: string;
  result: unknown;
}

// Each connection owns its DUID, listeners and one pending operation. An old
// socket cannot disconnect a replacement or satisfy its GetDUID request.
export class OrsaySocket {
  #socket?: WebSocket;
  #identity: Session;
  #duid?: string;
  #pending?: { finish: (error?: unknown) => void; phase: EnterPhase };
  #watchdog?: NodeJS.Timeout;
  #onDisconnect: (error: SamsungTvError) => void;

  static open(url: string) {
    return new WebSocket(url);
  }

  constructor(identity: Session, onDisconnect: (error: SamsungTvError) => void) {
    this.#identity = identity;
    this.#onDisconnect = onDisconnect;
  }

  get ready() {
    return this.#socket?.readyState === WebSocket.OPEN && !!this.#duid;
  }

  async connect(ip: string, signal: AbortSignal, phase: EnterPhase) {
    phase("startService");
    // UE40H6410 returns 404 here even while Socket.IO is available.
    await request(ip, "8000/common/1.0.0/service/startService?appID=com.samsung.companion", signal, { allow404: true });
    phase("handshake");
    const [token, heartbeat, grace] = (await request(ip, "8000/socket.io/1", signal)).trim().split(":");
    if (!token || !heartbeat) throw new SamsungTvError("PROTOCOL", "Invalid Socket.IO handshake");
    phase("websocket");
    const socket = this.#socket = OrsaySocket.open(`ws://${ip}:8000/socket.io/1/websocket/${token}`);
    const idleMs = (Number(heartbeat) + Number(grace)) * 1000 || 60000;
    const resetWatchdog = () => {
      clearTimeout(this.#watchdog);
      this.#watchdog = setTimeout(() => {
        this.close(new SamsungTvError("HEARTBEAT_TIMEOUT", "TV stopped responding"));
      }, idleMs);
    };
    socket.on("error", cause => this.close(new SamsungTvError("SOCKET_ERROR", cause.message, cause)));
    socket.on("close", code => this.close(new SamsungTvError("DISCONNECTED", `Socket closed (${code})`)));
    socket.on("message", raw => {
      if (!this.#socket) return;
      resetWatchdog();
      try {
        this.#message(raw.toString());
      } catch (cause) {
        this.close(new SamsungTvError("PROTOCOL", "Invalid companion response. Check the session.", cause));
      }
    });
    await this.#wait(signal, phase);
    if (!this.ready) throw new SamsungTvError("DISCONNECTED", "Socket closed during setup");
  }

  #frame(name: string, data: object) {
    return prefix + JSON.stringify({ name, args: [encrypt(this.#identity, data)] });
  }

  #message(data: string) {
    const socket = this.#socket;
    if (!socket) return;
    if (data === "2::") return socket.send("2::");
    if (data.startsWith("0::") || data.startsWith("7::")) {
      return this.close(new SamsungTvError("DISCONNECTED", "TV ended the companion session"));
    }
    if (data === "1::" && !this.#duid) {
      this.#pending?.phase("getDuid");
      socket.send(`1::${namespace}`);
      for (const plugin of ["SecondTV", "RemoteControl"]) {
        socket.send(this.#frame("registerPush", { eventType: "EMP", plugin }));
      }
      socket.send(this.#frame("callCommon", {
        method: "POST", body: { plugin: "NNavi", api: "GetDUID", version: "1.000" },
      }));
      return;
    }
    if (!data.startsWith(prefix)) return;
    const event = JSON.parse(data.slice(prefix.length));
    if (event.name !== "receiveCommon") return;
    const reply = decrypt(this.#identity.aesKey, event.args) as Reply;
    if (!this.#pending) return;
    if (!this.#duid && reply.plugin === "NNavi" && reply.api === "GetDUID" && typeof reply.result === "string" && reply.result) {
      this.#duid = reply.result;
      this.#pending.finish();
    } else if (this.#duid && reply.plugin === "RemoteControl" && reply.api === "SendRemoteKey") {
      const accepted = reply.result === "1" || reply.result === 1;
      this.#pending.finish(accepted ? null : new SamsungTvError("KEY_REJECTED", "TV rejected the key"));
    }
  }

  // SendRemoteKey replies have no request ID. Only one may be outstanding.
  // On interruption discard the socket so a late reply cannot acknowledge a later key.
  #wait(signal: AbortSignal, phase: EnterPhase, frame?: string) {
    const socket = this.#socket;
    if (!socket) throw new SamsungTvError("DISCONNECTED", "Socket closed");
    return new Promise<void>((resolve, reject) => {
      const abort = () => this.close(new SamsungTvError("ABORTED", "Socket operation interrupted"));
      const finish = (error?: unknown) => {
        if (this.#pending?.finish !== finish) return;
        this.#pending = undefined;
        signal.removeEventListener("abort", abort);
        if (error) reject(error);
        else resolve();
      };
      this.#pending = { finish, phase };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      if (frame) {
        try {
          socket.send(frame, error => {
            if (this.#pending?.finish !== finish) return;
            if (error) finish(new SamsungTvError("WRITE_FAILED", error.message, error));
            else phase("tvReply");
          });
        } catch (error) {
          finish(error);
        }
      }
    });
  }

  async click(key: string, signal: AbortSignal, phase: EnterPhase) {
    if (!this.ready) throw new SamsungTvError("DISCONNECTED", "Socket is not ready");
    const frame = this.#frame("callCommon", {
      method: "POST",
      body: {
        plugin: "RemoteControl", version: "1.000", api: "SendRemoteKey",
        param1: this.#duid, param2: "Click", param3: key, param4: "false",
      },
    });
    await this.#wait(signal, phase, frame);
  }

  close(error?: SamsungTvError) {
    const socket = this.#socket;
    if (!socket) return;
    this.#socket = undefined;
    clearTimeout(this.#watchdog);
    const pending = this.#pending;
    pending?.finish(error ?? new SamsungTvError("DISCONNECTED", "Connection closed"));
    socket.terminate();
    if (error && !pending) this.#onDisconnect(error);
  }
}
