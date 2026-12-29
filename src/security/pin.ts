import type { ScryptOptions } from "node:crypto";
import { randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

export type PinHash = {
  salt: Uint8Array;
  hash: Uint8Array;
  cost: number;
  blockSize: number;
  parallelization: number;
};

type PinHashParameters = Pick<PinHash, "cost" | "blockSize" | "parallelization">;

const DEFAULT_PARAMETERS: PinHashParameters = { cost: 2 ** 15, blockSize: 8, parallelization: 1 };
const SALT_BYTES = 16;
const HASH_BYTES = 32;

/** Verifying against it takes as long as a real one and always fails. */
export const UNUSABLE_PIN_HASH: PinHash = {
  salt: randomBytes(SALT_BYTES),
  hash: randomBytes(HASH_BYTES),
  ...DEFAULT_PARAMETERS,
};

export const isPin = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.length === length && /^[0-9]+$/.test(value);

export const generatePin = (length: number): string => String(randomInt(10 ** length)).padStart(length, "0");

export async function hashPin(pin: string, parameters = DEFAULT_PARAMETERS): Promise<PinHash> {
  const salt = randomBytes(SALT_BYTES);
  return { salt, hash: await derive(pin, salt, HASH_BYTES, parameters), ...parameters };
}

export async function verifyPin(pin: string, stored: PinHash): Promise<boolean> {
  return timingSafeEqual(await derive(pin, stored.salt, stored.hash.length, stored), stored.hash);
}

function derive(pin: string, salt: Uint8Array, length: number, parameters: PinHashParameters): Promise<Buffer> {
  const { cost, blockSize, parallelization } = parameters;
  const options: ScryptOptions = {
    cost,
    blockSize,
    parallelization,
    // Node's default limit is exactly what the default cost needs, which it rejects.
    maxmem: 256 * cost * blockSize,
  };
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, length, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}
