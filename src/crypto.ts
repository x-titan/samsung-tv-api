import { createCipheriv, createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { publicKey, privateKey, prime } from "./constants.js";
import { deriveKey, unwrapHello, wrapHello } from "./transform.js";
import { SamsungTvError, type Session } from "./types.js";

function hash(...parts: Buffer[]) {
  const sha1 = createHash("sha1");
  for (const part of parts) sha1.update(part);
  return sha1.digest();
}

function sharedSecret(peer: Buffer) {
  let base = BigInt("0x" + peer.toString("hex"));
  let result = 1n;
  for (let exponent = privateKey; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = result * base % prime;
    base = base * base % prime;
  }
  return Buffer.from(result.toString(16).padStart(256, "0"), "hex");
}

// Each pairing owns its keys and proof. Separate clients cannot overwrite
// each other's state while an HTTP exchange is pending.
export function beginPairing(userId: string, pin: string) {
  const user = Buffer.from(userId, "utf8");
  const key = hash(Buffer.from(pin)).subarray(0, 16);
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16)).setAutoPadding(false);
  const wrapped = wrapHello(Buffer.concat([cipher.update(publicKey), cipher.final()]));
  const header = Buffer.alloc(15);
  header.writeUInt16BE(0x0102);
  header.writeUInt32BE(132 + user.length, 7);
  header.writeUInt32BE(user.length, 11);
  const hello = Buffer.concat([header, user, wrapped, Buffer.alloc(5)]).toString("hex").toUpperCase();

  function verifyHello(hex: string) {
    if (typeof hex !== "string" || !/^(?:[a-f0-9]{2})+$/i.test(hex) || hex.length < 336) {
      throw new SamsungTvError("PROTOCOL", "Malformed pairing reply");
    }
    const data = Buffer.from(hex, "hex");
    const offset = 15 + data.readUInt32BE(11);
    if (data.length < offset + 153 || !data.subarray(offset + 148, offset + 153).equals(Buffer.alloc(5))) {
      throw new SamsungTvError("INVALID_PIN", "TV rejected the pairing request");
    }
    const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16)).setAutoPadding(false);
    const encrypted = unwrapHello(data.subarray(offset, offset + 128));
    const peer = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    const secret = sharedSecret(peer);
    if (!timingSafeEqual(hash(user, secret), data.subarray(offset + 128, offset + 148))) {
      throw new SamsungTvError("INVALID_PIN", "Check the current TV PIN");
    }

    const context = hash(data.subarray(15, offset), user, peer, publicKey, secret);
    const proof = (tag: number) => hash(context, Buffer.from([tag]));
    const serverAck = "0103000000000000000014" + proof(1).toString("hex").toUpperCase() + "0000000000";

    function verifyAck(clientAck: string) {
      const digest = Buffer.from(clientAck?.slice(22, 62) ?? "", "hex");
      if (digest.length !== 20 || !timingSafeEqual(digest, proof(2))) {
        throw new SamsungTvError("PAIRING_FAILED", "Invalid TV pairing acknowledgement");
      }
      return deriveKey(proof(0).subarray(0, 16)).toString("hex");
    }
    return { serverAck, verifyAck };
  }
  return { hello, verifyHello };
}

// The companion service transports AES-ECB ciphertext as a string of decimal bytes.
export function encrypt({ sessionId, aesKey }: Session, data: object) {
  const cipher = createCipheriv("aes-128-ecb", Buffer.from(aesKey, "hex"), null);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return { body: JSON.stringify([...bytes]), Session_Id: Number(sessionId) };
}

export function decrypt(aesKey: string, data: string | string[]): unknown {
  const bytes = JSON.parse(Array.isArray(data) ? data[0] : data);
  const cipher = createDecipheriv("aes-128-ecb", Buffer.from(aesKey, "hex"), null);
  const text = Buffer.concat([cipher.update(Buffer.from(bytes)), cipher.final()]);
  return JSON.parse(text.toString("utf8"));
}
