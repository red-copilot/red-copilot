"""Fixed, stateless UTF-8 transformations for local text puzzles."""

import base64
import codecs
import json
import re
import sys


def decode(kind: str, text: str) -> str | None:
    compact = "".join(text.split())
    try:
        if kind == "hex":
            raw = bytes.fromhex(compact)
        elif kind == "binary":
            raw = bytes(int(compact[i:i + 8], 2) for i in range(0, len(compact), 8))
        elif kind == "decimal":
            raw = bytes(int(v) for v in re.split(r"[,\s]+", text))
        elif kind in ("base64", "base32"):
            width = 4 if kind == "base64" else 8
            if "=" in compact and len(compact) % width:
                return None
            padded = compact + "=" * (-len(compact) % width)
            if kind == "base64":
                raw = base64.b64decode(padded, altchars=b"-_", validate=True)
            else:
                raw = base64.b32decode(padded, casefold=True)
        elif kind == "percent":
            raw = re.sub(
                rb"%([a-fA-F0-9]{2})", lambda m: bytes([int(m[1], 16)]), text.encode()
            )
        elif kind == "html":
            import html

            raw = html.unescape(text).encode()
        elif kind == "unicode":
            def unicode_char(match: re.Match) -> str:
                encoded = match.group().replace("\\u", "")
                return bytes.fromhex(encoded).decode("utf-16-be")

            raw = re.sub(
                r"\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|\\u[\da-fA-F]{4}",
                unicode_char, text,
            ).encode()
        elif kind == "hexEscape":
            raw = re.sub(
                rb"\\x([a-fA-F0-9]{2})", lambda m: bytes([int(m[1], 16)]), text.encode()
            )
        elif kind == "ascii85":
            raw = base64.a85decode(text, adobe=True)
        elif kind == "rot13":
            return codecs.decode(text, "rot_13")
        elif kind == "reverse":
            return text[::-1]
        else:
            raise RuntimeError("unsupported codec")
        value = raw.decode("utf-8").strip()
        if value and len(raw) <= 4096 and all(c.isprintable() or c in "\n\t\r" for c in value):
            return value
    except (UnicodeError, ValueError, OverflowError):
        return None
    return None


if __name__ == "__main__":
    for line in sys.stdin.buffer:
        batch = json.loads(line)
        rows = [[decode(kind, row["text"]) for kind in row["kinds"]] for row in batch]
        sys.stdout.buffer.write(json.dumps(rows, ensure_ascii=False).encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()
