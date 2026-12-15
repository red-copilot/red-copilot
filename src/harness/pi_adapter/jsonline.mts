const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

export class JsonSyntaxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JSONDecodeError";
  }
}

function fail(message: string, points: readonly string[], pos: number): never {
  let line = 1;
  let lastNewline = -1;
  for (let index = 0; index < pos && index < points.length; index += 1) {
    if (points[index] === "\n") {
      line += 1;
      lastNewline = index;
    }
  }
  const column = pos - lastNewline;
  throw new JsonSyntaxError(`${message}: line ${line} column ${column} (char ${pos})`);
}

function isDigit(value: string | undefined): boolean {
  return value !== undefined && value >= "0" && value <= "9";
}

function hexDigit(value: string | undefined): boolean {
  if (value === undefined || value.length === 0) return false;
  const code = value.charCodeAt(0);
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66);
}

function validateJson(text: string): void {
  const points = Array.from(text);
  const length = points.length;

  const skipWhitespace = (index: number): number => {
    let cursor = index;
    while (cursor < length && WHITESPACE.has(points[cursor] as string)) {
      cursor += 1;
    }
    return cursor;
  };

  const startsWith = (index: number, literal: string): boolean => {
    const parts = Array.from(literal);
    if (index + parts.length > length) return false;
    for (let offset = 0; offset < parts.length; offset += 1) {
      if (points[index + offset] !== parts[offset]) return false;
    }
    return true;
  };

  const parseString = (index: number): number => {
    const begin = index;
    let cursor = index + 1;
    while (cursor < length) {
      const character = points[cursor] as string;
      if (character === '"') return cursor + 1;
      if (character === "\\") {
        if (cursor + 1 >= length) {
          fail("Unterminated string starting at", points, begin);
        }
        const escape = points[cursor + 1] as string;
        if (
          escape === '"' || escape === "\\" || escape === "/" || escape === "b" ||
          escape === "f" || escape === "n" || escape === "r" || escape === "t"
        ) {
          cursor += 2;
          continue;
        }
        if (escape === "u") {
          for (let offset = 0; offset < 4; offset += 1) {
            if (!hexDigit(points[cursor + 2 + offset])) {
              fail("Invalid \\uXXXX escape", points, cursor + 1);
            }
          }
          cursor += 6;
          continue;
        }
        fail("Invalid \\escape", points, cursor);
      }
      if (character.charCodeAt(0) < 0x20) {
        fail("Invalid control character at", points, cursor);
      }
      cursor += 1;
    }
    fail("Unterminated string starting at", points, begin);
  };

  const parseNumber = (index: number): number => {
    let cursor = index;
    if (points[cursor] === "-") cursor += 1;
    if (cursor >= length) return index;
    if (points[cursor] === "0") {
      cursor += 1;
    } else if (isDigit(points[cursor]) && points[cursor] !== "0") {
      cursor += 1;
      while (isDigit(points[cursor])) cursor += 1;
    } else {
      return index;
    }
    if (points[cursor] === "." && isDigit(points[cursor + 1])) {
      cursor += 2;
      while (isDigit(points[cursor])) cursor += 1;
    }
    if (points[cursor] === "e" || points[cursor] === "E") {
      let exponent = cursor + 1;
      if (points[exponent] === "+" || points[exponent] === "-") exponent += 1;
      if (isDigit(points[exponent])) {
        exponent += 1;
        while (isDigit(points[exponent])) exponent += 1;
        cursor = exponent;
      }
    }
    return cursor;
  };

  const parseValue: (index: number) => number = (index: number): number => {
    const cursor = skipWhitespace(index);
    if (cursor >= length) fail("Expecting value", points, cursor);
    const character = points[cursor] as string;
    if (character === "{") return parseObject(cursor);
    if (character === "[") return parseArray(cursor);
    if (character === '"') return parseString(cursor);
    if (startsWith(cursor, "true")) return cursor + 4;
    if (startsWith(cursor, "false")) return cursor + 5;
    if (startsWith(cursor, "null")) return cursor + 4;
    if (startsWith(cursor, "-Infinity")) return cursor + 9;
    if (startsWith(cursor, "Infinity")) return cursor + 8;
    if (startsWith(cursor, "NaN")) return cursor + 3;
    if (character === "-" || isDigit(character)) {
      const end = parseNumber(cursor);
      if (end > cursor) return end;
    }
    fail("Expecting value", points, cursor);
  };

  const parseObject = (index: number): number => {
    let cursor = skipWhitespace(index + 1);
    if (cursor < length && points[cursor] === "}") return cursor + 1;
    while (true) {
      if (cursor >= length || points[cursor] !== '"') {
        fail("Expecting property name enclosed in double quotes", points, cursor);
      }
      cursor = parseString(cursor);
      cursor = skipWhitespace(cursor);
      if (cursor >= length || points[cursor] !== ":") {
        fail("Expecting ':' delimiter", points, cursor);
      }
      cursor = parseValue(cursor + 1);
      cursor = skipWhitespace(cursor);
      if (cursor >= length || (points[cursor] !== "}" && points[cursor] !== ",")) {
        fail("Expecting ',' delimiter", points, cursor);
      }
      if (points[cursor] === "}") return cursor + 1;
      const comma = cursor;
      cursor = skipWhitespace(cursor + 1);
      if (cursor < length && points[cursor] === "}") {
        fail("Illegal trailing comma before end of object", points, comma);
      }
    }
  };

  const parseArray = (index: number): number => {
    let cursor = skipWhitespace(index + 1);
    if (cursor < length && points[cursor] === "]") return cursor + 1;
    while (true) {
      cursor = parseValue(cursor);
      cursor = skipWhitespace(cursor);
      if (cursor >= length || (points[cursor] !== "]" && points[cursor] !== ",")) {
        fail("Expecting ',' delimiter", points, cursor);
      }
      if (points[cursor] === "]") return cursor + 1;
      const comma = cursor;
      cursor = skipWhitespace(cursor + 1);
      if (cursor < length && points[cursor] === "]") {
        fail("Illegal trailing comma before end of array", points, comma);
      }
    }
  };

  let cursor = skipWhitespace(0);
  if (cursor >= length) fail("Expecting value", points, cursor);
  cursor = parseValue(cursor);
  cursor = skipWhitespace(cursor);
  if (cursor !== length) fail("Extra data", points, cursor);
}

export function pythonJsonErrorMessage(text: string, fallback?: string): string {
  try {
    validateJson(text);
  } catch (error) {
    return (error as Error).message;
  }
  return fallback ?? "Expecting value: line 1 column 1 (char 0)";
}
