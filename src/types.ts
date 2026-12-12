export interface Session {
  sessionId: number | string;
  aesKey: string;
}

export interface TVOptions {
  ip?: string;
  appId?: string;
  userId?: string;
  gapMs?: number;
  repeatGapMs?: number;
  timeoutMs?: number;
  session?: Session;
}

export interface OperationOptions {
  signal?: AbortSignal;
  /** Total budget, including queue time and key cooldown. */
  timeoutMs?: number;
}

export type Device = Readonly<{ id: string; name?: string; model?: string }>;
export type Operation = "init" | "requestPin" | "confirmPin" | "connect" | "disconnect" | "sendKey" | "socket";
export type Phase =
  | "queue" | "prepare" | "discovery" | "pinPage" | "pairingStart" | "pairingHello" | "pairingAck"
  | "hidePin" | "startService" | "handshake" | "websocket" | "getDuid" | "idle"
  | "cooldown" | "repeatCooldown" | "write" | "tvReply";

export interface Diagnostic {
  operation: Operation;
  key?: string;
  phase: Phase;
  ok: boolean;
  timings: Partial<Record<Phase, number>>;
  totalMs: number;
  error?: SamsungTvError;
}

export class SamsungTvError extends Error {
  readonly code: string;
  operation?: Operation;
  key?: string;
  phase?: Phase;

  constructor(code: string, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "SamsungTvError";
    this.code = code;
  }
}

export type Config = Required<Omit<TVOptions, "session">>;
export type EnterPhase = (phase: Phase) => void;
export interface Job {
  operation: Operation;
  phase: Phase;
  signal: AbortSignal;
  enter: EnterPhase;
}
