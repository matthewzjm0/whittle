import { deflateSync, Inflate, strFromU8, strToU8 } from "fflate";

/**
 * Compact share codes for pipeline files.
 *   WHITTLE1.<base64url(deflate(json))>                    packed
 *   WHITTLE1E.<...>                                         old password-protected form, recognised only to refuse it
 * Codes are compressed, not encrypted: anyone with the code can read the pipeline. They never contain API keys.
 */
export const PACK_PREFIX = "WHITTLE1.";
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

/** Unpacks a share code; password-protected codes (WHITTLE1E.) are no longer supported. */
export function unpackPipeline(text: string): string {
  const code = findShareCode(text);
  if (!code) throw new PipelinePackError("No Whittle share code found.");
  if (code.encrypted) throw new PipelinePackError("Password-protected share codes are no longer supported. Ask for a plain share code or the pipeline file.");
  return inflate(fromBase64Url(code.payload));
}

