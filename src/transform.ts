import { readFileSync } from "node:fs";

// Samsung SPC uses the same block transform with 10 rounds for the handshake
// and 3 for the session key. Only the substitution and routing data differ.
const permutations = [
  "0123", "0132", "0213", "0231", "0312", "0321", "1023", "1032",
  "1203", "1230", "1302", "1320", "2013", "2031", "2103", "2130",
].map(order => Array.from(order, Number));

function makeTransform(name: string, rounds: number) {
  const table = readFileSync(new URL(`../data/${name}.bin`, import.meta.url));
  // A round has sixteen 256-entry tables, each entry containing four bytes.
  const routes = table.subarray(16384 * rounds);
  const orders = routes.subarray(32 * (rounds + 1));
  if (orders.length !== 4 * rounds) throw new Error(`Invalid SPC table: ${name}`);

  function lookup(round: number, index: number, byte: number, lane: number) {
    const order = orders[4 * round + (byte & 3)];
    return table[16384 * round + 1024 * index + 4 * byte + permutations[order][lane]];
  }

  return (input: Buffer): Buffer => {
    if (input.length % 16) throw new RangeError("Expected complete SPC blocks");
    const output = Buffer.alloc(input.length);
    for (let offset = 0; offset < input.length; offset += 16) {
      let state = Buffer.alloc(16);
      for (let i = 0; i < 16; i++) state[routes[i] & 15] = input[offset + i];

      for (let round = 0; round < rounds - 1; round++) {
        const next = Buffer.alloc(16);
        for (let group = 0; group < 4; group++) {
          const base = (round + 1) * 32 + group * 8;
          for (let lane = 0; lane < 4; lane++) {
            let value = 0;
            for (let column = 0; column < 4; column++) {
              const index = routes[base + 4 + column] & 15;
              value ^= lookup(round, index, state[index], lane);
            }
            next[routes[base + lane] & 15] = value;
          }
        }
        state = next;
      }
      for (let i = 0; i < 16; i++) {
        const dest = routes[rounds * 32 + i] & 15;
        output[offset + dest] = lookup(rounds - 1, i, state[i], 0);
      }
    }
    return output;
  };
}

export const wrapHello = makeTransform("hello", 10);
export const unwrapHello = makeTransform("response", 10);
export const deriveKey = makeTransform("session", 3);
