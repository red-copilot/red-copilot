import {decodeHTML} from "entities/decode";

type Codec = "base64" | "base32" | "hex" | "binary" | "decimal" | "percent" | "rot13"
  | "reverse" | "html" | "unicode" | "hexEscape" | "ascii85";
export type Step = {codec: Codec; text: string};

const utf8 = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

// The caller checks the alphabet. Padding is optional, but may never be partial.
function base32(text: string): Uint8Array | undefined {
  const digits = text.replace(/=+$/, "").toUpperCase();
  if (![0, 2, 4, 5, 7].includes(digits.length % 8)) return;
  if (digits.length !== text.length && text.length % 8 !== 0) return;
  const bytes = [];
  let buffer = 0, bits = 0;
  for (const char of digits) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  return Uint8Array.from(bytes);
}

function ascii85(text: string): Uint8Array | undefined {
  const bytes: number[] = [];
  let value = 0, digits = 0;
  for (const c of text.slice(2, -2)) {
    if (/[ \n\r\t\v]/.test(c)) continue;
    if (c === "z" && digits === 0) {
      bytes.push(0, 0, 0, 0);
    } else {
      const digit = c.charCodeAt(0) - 33;
      if (digit < 0 || digit >= 85) return;
      value = value * 85 + digit;
      if (++digits === 5) {
        if (value > 0xffffffff) return;
        bytes.push(value >>> 24, value >>> 16, value >>> 8, value);
        digits = value = 0;
      }
    }
    if (bytes.length > 4096) return;
  }
  if (digits === 1) return;
  if (digits > 1) {
    for (let i = digits; i < 5; i++) value = value * 85 + 84;
    if (value > 0xffffffff) return;
    for (let i = 0; i < digits - 1; i++) bytes.push(value >>> (24 - i * 8));
  }
  return Uint8Array.from(bytes);
}

function unescapeBytes(encoded: string): string | undefined {
  try { return decodeURIComponent(encoded); }
  catch (error) {
    if (!(error instanceof URIError)) throw error;
    return undefined;
  }
}

function rot13(c: string): string {
  const base = c < "a" ? 65 : 97;
  return String.fromCharCode(base + (c.charCodeAt(0) - base + 13) % 26);
}

// Each transform has a fixed name and accepts data only. A malformed byte
// sequence eliminates that branch without dropping the other candidates.
export function transform(text: string): Step[] {
  const steps: Step[] = [];
  function add(codec: Codec, value: string | Uint8Array | undefined) {
    if (value === undefined || Buffer.byteLength(value) > 4096) return;
    let decoded: string;
    try {
      decoded = typeof value === "string" ? value : utf8.decode(value);
    } catch {
      return;
    }
    const clean = decoded.trim();
    if (clean && !/[\p{C}\p{Z}]/u.test(clean.replace(/[ \t\r\n]/g, ""))) {
      steps.push({codec, text:clean});
    }
  }

  const compact = text.replace(/\s+/g, "");
  if (/^(?:[0-9a-f]{2})+$/i.test(compact)) add("hex", Buffer.from(compact, "hex"));
  if (/^(?:[01]{8})+$/.test(compact)) {
    add("binary", Uint8Array.from(compact.match(/.{8}/g)!, s => parseInt(s, 2)));
  }
  if (/^\d{1,3}(?:[,\s]+\d{1,3})+$/.test(text)) {
    const values = text.split(/[,\s]+/).map(Number);
    if (values.every(v => v <= 255)) add("decimal", Uint8Array.from(values));
  }
  if (/^[a-z0-9_+/-]{4,}={0,2}$/i.test(compact)) {
    const digits = compact.replace(/=+$/, "");
    // Buffer.from tolerates incomplete and misplaced padding.
    if (digits.length % 4 !== 1 && (digits === compact || compact.length % 4 === 0)) {
      add("base64", Buffer.from(compact, "base64"));
    }
  }
  if (/^[a-z2-7]{4,}={0,6}$/i.test(compact)) add("base32", base32(compact));
  if (/%[0-9a-f]{2}/i.test(text)) {
    add("percent", unescapeBytes(text.replace(/%(?![0-9a-f]{2})/gi, "%25")));
  }
  if (/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,31});/i.test(text)) add("html", decodeHTML(text));
  if (/\\u[\da-f]{4}/i.test(text)) {
    add("unicode", text.replace(/\\u([\da-fA-F]{4})/g,
      (_, hex: string) => String.fromCharCode(parseInt(hex, 16))));
  }
  if (/\\x[\da-f]{2}/i.test(text)) {
    const escaped = text.replaceAll("%", "%25").replace(/\\x([\da-fA-F]{2})/g, "%$1");
    add("hexEscape", unescapeBytes(escaped));
  }
  if (text.startsWith("<~") && text.endsWith("~>")) add("ascii85", ascii85(text));
  if (/[a-z]/i.test(text)) steps.push({codec:"rot13", text:text.replace(/[a-z]/gi, rot13)});
  if (text.length > 1) steps.push({codec:"reverse", text:[...text].reverse().join("")});
  return steps;
}
