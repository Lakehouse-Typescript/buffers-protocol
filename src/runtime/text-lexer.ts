import { WireFormatError } from "../error-definitions.js";

export interface TextToken {
  readonly kind: "identifier" | "number" | "string" | "symbol" | "end";
  readonly text: string;
  readonly offset: number;
  readonly bytes?: Uint8Array;
}

const encoder = new TextEncoder();
const qualifiedTextName = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;

export function isTextTypeUrl(name: string): boolean {
  const slash = name.lastIndexOf("/");
  const prefix = name.slice(0, slash);
  return slash > 0 && !prefix.startsWith("/") && /^[A-Za-z0-9_.~%:/!$&()*+,;=-]+$/.test(prefix)
    && !/%(?![0-9a-fA-F]{2})/.test(prefix) && qualifiedTextName.test(name.slice(slash + 1));
}

const simpleEscapes: Readonly<Record<string, number>> = {
  a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11,
  "\\": 92, "'": 39, '"': 34, "?": 63,
};

export function joinTextBytes(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

class TextByteBuffer {
  private readonly chunks: Uint8Array[] = [];
  private chunk: Uint8Array | undefined;
  private used = 0;
  private capacity = 64;

  private writable(): Uint8Array {
    if (this.chunk !== undefined && this.used === this.chunk.length) {
      this.chunks.push(this.chunk);
      this.chunk = undefined;
      this.used = 0;
      this.capacity = Math.min(this.capacity * 2, 4096);
    }
    return this.chunk ??= new Uint8Array(this.capacity);
  }

  byte(value: number): void {
    const chunk = this.writable();
    chunk[this.used++] = value;
  }

  bytes(value: Uint8Array): void {
    let offset = 0;
    while (offset < value.length) {
      const chunk = this.writable();
      const size = Math.min(chunk.length - this.used, value.length - offset);
      chunk.set(value.subarray(offset, offset + size), this.used);
      this.used += size;
      offset += size;
    }
  }

  codePoint(value: number): void {
    if (value < 0x80) this.byte(value);
    else if (value < 0x800) {
      this.byte(0xc0 | value >> 6);
      this.byte(0x80 | value & 0x3f);
    } else if (value < 0x10000) {
      this.byte(0xe0 | value >> 12);
      this.byte(0x80 | value >> 6 & 0x3f);
      this.byte(0x80 | value & 0x3f);
    } else {
      this.byte(0xf0 | value >> 18);
      this.byte(0x80 | value >> 12 & 0x3f);
      this.byte(0x80 | value >> 6 & 0x3f);
      this.byte(0x80 | value & 0x3f);
    }
  }

  finish(): Uint8Array {
    if (this.chunk !== undefined && this.used > 0) this.chunks.push(this.chunk.slice(0, this.used));
    return joinTextBytes(this.chunks);
  }
}

function encodeText(text: string): Uint8Array {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new WireFormatError("Invalid Unicode in text format.");
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new WireFormatError("Invalid Unicode in text format.");
    }
  }
  return encoder.encode(text);
}

export class TextLexer {
  private offset = 0;
  private lookahead: TextToken | undefined;

  constructor(private readonly source: string) {}

  error(message: string, offset = this.offset): never {
    const before = this.source.slice(0, offset);
    const line = 1 + (before.match(/\n/g)?.length ?? 0);
    const column = offset - before.lastIndexOf("\n");
    throw new WireFormatError("Invalid text format at " + line + ":" + column + ": " + message);
  }

  peek(): TextToken {
    return this.lookahead ??= this.scan();
  }

  take(): TextToken {
    const token = this.peek();
    this.lookahead = undefined;
    return token;
  }

  accept(symbol: string): boolean {
    if (this.peek().kind !== "symbol" || this.peek().text !== symbol) return false;
    this.take();
    return true;
  }

  expect(symbol: string): void {
    if (!this.accept(symbol)) this.error("Expected " + symbol + ".", this.peek().offset);
  }

  // Bracketed extension names and Any URLs may contain whitespace and comments.
  bracketName(): string {
    if (this.lookahead !== undefined) this.error("Unexpected token before a bracketed name.");
    let name = "";
    while (this.offset < this.source.length) {
      this.skipSpace();
      const char = this.source[this.offset];
      if (char === "]") {
        this.offset++;
        const slash = name.lastIndexOf("/");
        if (slash < 0 ? !qualifiedTextName.test(name) : !isTextTypeUrl(name)) {
          this.error("Invalid bracketed name.");
        }
        return name;
      }
      if (char === undefined || !/[A-Za-z0-9_.~%:/!$&()*+,;=-]/.test(char)) this.error("Invalid bracketed name.");
      name += char;
      this.offset++;
    }
    return this.error("Unterminated bracketed name.");
  }

  private skipSpace(): void {
    while (this.offset < this.source.length) {
      const char = this.source[this.offset]!;
      if (/[ \t\n\v\f\r]/.test(char)) this.offset++;
      else if (char === "#") {
        while (this.offset < this.source.length && this.source[this.offset] !== "\n") this.offset++;
      } else break;
    }
  }

  private scan(): TextToken {
    this.skipSpace();
    const offset = this.offset;
    const char = this.source[offset];
    if (char === undefined) return { kind: "end", text: "", offset };
    if (char === "'" || char === '"') return this.string(char, offset);
    if (/[A-Za-z_]/.test(char)) {
      this.offset++;
      while (this.offset < this.source.length && /[A-Za-z0-9_]/.test(this.source[this.offset]!)) this.offset++;
      return { kind: "identifier", text: this.source.slice(offset, this.offset), offset };
    }
    if (/[0-9]/.test(char) || char === "." && /[0-9]/.test(this.source[offset + 1] ?? "")) {
      const rest = this.source.slice(offset);
      const match = /^(?:0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fF]?)/.exec(rest);
      if (match === null) return this.error("Invalid number.", offset);
      this.offset += match[0].length;
      if (/[A-Za-z0-9_]/.test(this.source[this.offset] ?? "")) this.error("Invalid number.", offset);
      return { kind: "number", text: match[0], offset };
    }
    if ("{}<>[]:;,-".includes(char)) {
      this.offset++;
      return { kind: "symbol", text: char, offset };
    }
    return this.error("Unexpected character.", offset);
  }

  private string(quote: string, offset: number): TextToken {
    this.offset++;
    let output: TextByteBuffer | undefined;
    let start = this.offset;
    while (this.offset < this.source.length) {
      const char = this.source[this.offset]!;
      if (char === quote || char === "\\") {
        let raw: Uint8Array | undefined;
        if (this.offset > start) raw = encodeText(this.source.slice(start, this.offset));
        this.offset++;
        if (char === quote) {
          if (output !== undefined && raw !== undefined) output.bytes(raw);
          return { kind: "string", text: this.source.slice(offset, this.offset), offset,
            bytes: output?.finish() ?? raw ?? new Uint8Array() };
        }
        output ??= new TextByteBuffer();
        if (raw !== undefined) output.bytes(raw);
        const escape = this.source[this.offset++];
        if (escape === undefined) return this.error("Unterminated escape.", offset);
        const simple = Object.hasOwn(simpleEscapes, escape) ? simpleEscapes[escape] : undefined;
        if (simple !== undefined) output.byte(simple);
        else if (/[0-7]/.test(escape)) {
          let digits = escape;
          while (digits.length < 3 && /[0-7]/.test(this.source[this.offset] ?? "")) digits += this.source[this.offset++];
          const value = Number.parseInt(digits, 8);
          if (value > 255) return this.error("Octal escape exceeds one byte.", offset);
          output.byte(value);
        } else if (escape === "x") {
          let digits = "";
          while (digits.length < 2 && /[0-9a-fA-F]/.test(this.source[this.offset] ?? "")) digits += this.source[this.offset++];
          if (digits.length === 0) return this.error("Invalid hexadecimal escape.", offset);
          output.byte(Number.parseInt(digits, 16));
        } else if (escape === "u" || escape === "U") {
          const width = escape === "u" ? 4 : 8;
          const digits = this.source.slice(this.offset, this.offset + width);
          if (digits.length !== width || !/^[0-9a-fA-F]+$/.test(digits)) return this.error("Invalid Unicode escape.", offset);
          this.offset += width;
          const value = Number.parseInt(digits, 16);
          if (value > 0x10ffff || value >= 0xd800 && value <= 0xdfff) return this.error("Invalid Unicode code point.", offset);
          output.codePoint(value);
        } else return this.error("Unknown string escape.", offset);
        start = this.offset;
      } else {
        if (char === "\n" || char === "\0") return this.error("Invalid character in string.", offset);
        this.offset++;
      }
    }
    return this.error("Unterminated string.", offset);
  }
}
