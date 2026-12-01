import { deflateSync, Inflate, strFromU8, strToU8 } from "fflate";

/**
 * Compact share codes for pipeline files.
 *   WHITTLE1.<base64url(deflate(json))>                    packed
 *   WHITTLE1E.<base64url(salt16 | iv12 | AES-GCM(deflate))> packed and password-encrypted
 * Encryption uses PBKDF2-SHA256 (310,000 iterations) to derive an AES-256-GCM key; without the password
 * the code reveals nothing but its length. Codes never contain API keys: they wrap an exported file.
 */
export const PACK_PREFIX = "WHITTLE1.";
export const ENCRYPTED_PREFIX = "WHITTLE1E.";
const PBKDF2_ITERATIONS = 310_000;
/** Decompressed size cap, matching the pipeline file limit, so a crafted code cannot exhaust memory. */
const MAX_UNPACKED_BYTES = 2 * 1024 * 1024;
/** A share code counts only on a line of its own, so a code quoted inside a prompt or description is just text. */
const CODE = /^[ \t]*WHITTLE1(E?)\.([A-Za-z0-9_-]{8,})[ \t]*$/m;

export class PipelinePackError extends Error {}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  let binary: string;
  try { binary = atob(padded); } catch { throw new PipelinePackError("This share code is damaged."); }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function inflate(bytes: Uint8Array): string {
  // Fed in small slices so output is checked as it grows (deflate expands at most ~1032x per input byte).
  const chunks: Uint8Array[] = [];
  let size = 0;
  const inflater = new Inflate((chunk) => {
    size += chunk.length;
    if (size > MAX_UNPACKED_BYTES) throw new PipelinePackError("This share code unpacks to more than 2 MiB.");
    chunks.push(chunk);
  });
  try {
    for (let offset = 0; offset < bytes.length; offset += 1024) inflater.push(bytes.subarray(offset, offset + 1024), offset + 1024 >= bytes.length);
    if (!bytes.length) inflater.push(new Uint8Array(0), true);
  } catch (error) {
    if (error instanceof PipelinePackError) throw error;
    throw new PipelinePackError("This share code is damaged.");
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return strFromU8(out);
}

/** Finds a share code that sits on its own line in pasted text (or is the whole text). */
export function findShareCode(text: string): { encrypted: boolean; payload: string } | undefined {
  const match = CODE.exec(text);
  return match ? { encrypted: match[1] === "E", payload: match[2] } : undefined;
}

export function packPipeline(fileText: string): string {
  return PACK_PREFIX + toBase64Url(deflateSync(strToU8(fileText), { level: 9 }));
}

/** Unpacks a plain share code; throws for encrypted codes, which need unlockPipeline. */
export function unpackPipeline(text: string): string {
  const code = findShareCode(text);
  if (!code) throw new PipelinePackError("No Whittle share code found.");
  if (code.encrypted) throw new PipelinePackError("This share code is password-protected. Enter its password to import it.");
  return inflate(fromBase64Url(code.payload));
}

async function deriveKey(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", strToU8(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PBKDF2_ITERATIONS },
    material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export async function encryptPipeline(fileText: string, password: string): Promise<string> {
  if (password.length < 6) throw new PipelinePackError("Use a password of at least 6 characters.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, deflateSync(strToU8(fileText), { level: 9 }) as BufferSource));
  const out = new Uint8Array(salt.length + iv.length + sealed.length);
  out.set(salt, 0); out.set(iv, salt.length); out.set(sealed, salt.length + iv.length);
  return ENCRYPTED_PREFIX + toBase64Url(out);
}

export async function unlockPipeline(text: string, password: string): Promise<string> {
  const code = findShareCode(text);
  if (!code) throw new PipelinePackError("No Whittle share code found.");
  if (!code.encrypted) return inflate(fromBase64Url(code.payload));
  const bytes = fromBase64Url(code.payload);
  if (bytes.length < 16 + 12 + 16) throw new PipelinePackError("This share code is damaged.");
  const key = await deriveKey(password, bytes.subarray(0, 16));
  let opened: ArrayBuffer;
  try {
    opened = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(16, 28) as BufferSource }, key, bytes.subarray(28) as BufferSource);
  } catch {
    throw new PipelinePackError("Wrong password, or the share code is damaged.");
  }
  return inflate(new Uint8Array(opened));
}
