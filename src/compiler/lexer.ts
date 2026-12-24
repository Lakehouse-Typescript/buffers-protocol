import { ProtoDiagnostic } from "./diagnostic.js";
import type { SourceLocation } from "../schema.js";

export type TokenKind = "identifier" | "number" | "string" | "punctuation" | "eof";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly value?: string;
  readonly stringBytes?: Uint8Array;
  readonly location: SourceLocation;
  readonly leadingComments?: string;
  readonly leadingDetachedComments?: readonly string[];
  readonly trailingComments?: string;
}

interface CommentRecord {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

const identifierStart = /[A-Za-z_]/;
const identifierPart = /[A-Za-z0-9_]/;
const hexDigit = /[0-9A-Fa-f]/;
const decimalDigit = /[0-9]/;
const octalDigit = /[0-7]/;
const punctuation = new Set("{}[]()<>=:;.,+-*/%!?|&^~");
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export class ProtoLexer {
  private offset = 0;
  private line = 1;
  private column = 1;
  private previousWasCarriageReturn = false;

  constructor(
    private readonly input: string,
    private readonly source = "<input>",
  ) {}

  tokenize(): Token[] {
    const tokens: Token[] = [];
    const pendingLeadingComments: CommentRecord[] = [];
    let previousTokenEndLine: number | undefined;
    while (true) {
      const comments = this.skipWhitespaceAndComments();
      for (const comment of comments) {
        if (tokens.length > 0 && comment.startLine === previousTokenEndLine) {
          const last = tokens.length - 1;
          const previous = tokens[last]!;
          tokens[last] = {
            ...previous,
            trailingComments: joinComments([previous.trailingComments, comment.text]),
          };
        } else {
          pendingLeadingComments.push(comment);
        }
      }
      if (this.offset >= this.input.length) break;

      const location = this.location();
      const char = this.peek();
      let token: Token;
      if (identifierStart.test(char)) {
        token = this.readIdentifier(location);
      } else if (decimalDigit.test(char) || (char === "." && decimalDigit.test(this.peek(1)))) {
        token = this.readNumber(location);
      } else if (char === '"' || char === "'") {
        token = this.readString(location);
      } else if (punctuation.has(char)) {
        this.advance();
        token = { kind: "punctuation", text: char, location };
      } else {
        throw new ProtoDiagnostic("invalid-character", `Unexpected character ${JSON.stringify(char)}.`, location);
      }
      const leading = splitLeadingCommentRecords(pendingLeadingComments, token.location.line);
      tokens.push({
        ...token,
        ...(leading.leadingComments === undefined ? {} : { leadingComments: leading.leadingComments }),
        ...(leading.leadingDetachedComments.length === 0 ? {} : { leadingDetachedComments: leading.leadingDetachedComments }),
      });
      pendingLeadingComments.length = 0;
      previousTokenEndLine = this.line;
    }
    tokens.push({
      kind: "eof",
      text: "",
      location: this.location(),
      ...(pendingLeadingComments.length === 0 ? {} : { trailingComments: joinCommentRecords(pendingLeadingComments) }),
    });
    return tokens;
  }

  private skipWhitespaceAndComments(): CommentRecord[] {
    const comments: CommentRecord[] = [];
    while (this.offset < this.input.length) {
      const char = this.peek();
      if (/\s/.test(char)) {
        this.advance();
        continue;
      }
      if (char === "/" && this.peek(1) === "/") {
        const startLine = this.line;
        const start = this.offset;
        while (this.offset < this.input.length && this.peek() !== "\n" && this.peek() !== "\r") this.advance();
        const raw = this.input.slice(start + 2, this.offset);
        comments.push({ startLine, endLine: this.line, text: raw.startsWith(" ") ? raw.slice(1) : raw });
        continue;
      }
      if (char === "/" && this.peek(1) === "*") {
        const start = this.location();
        const startOffset = this.offset;
        this.advance();
        this.advance();
        while (this.offset < this.input.length && !(this.peek() === "*" && this.peek(1) === "/")) {
          this.advance();
        }
        if (this.offset >= this.input.length) {
          throw new ProtoDiagnostic("unterminated-comment", "Block comment is not terminated.", start);
        }
        const body = this.input.slice(startOffset + 2, this.offset);
        const endLine = this.line;
        this.advance();
        this.advance();
        comments.push({ startLine: start.line, endLine, text: normalizeBlockComment(body) });
        continue;
      }
      break;
    }
    return comments;
  }

  private readIdentifier(location: SourceLocation): Token {
    const start = this.offset;
    this.advance();
    while (identifierPart.test(this.peek()) && this.offset < this.input.length) this.advance();
    const text = this.input.slice(start, this.offset);
    return { kind: "identifier", text, location };
  }

  private readNumber(location: SourceLocation): Token {
    const start = this.offset;
    if (this.peek() === ".") {
      this.advance();
      this.consumeDigits(decimalDigit);
      this.consumeExponent();
    } else if (this.peek() === "0" && (this.peek(1) === "x" || this.peek(1) === "X")) {
      this.advance();
      this.advance();
      if (!hexDigit.test(this.peek())) {
        throw new ProtoDiagnostic("unexpected-token", "Expected a hexadecimal digit.", location);
      }
      this.consumeDigits(hexDigit);
    } else {
      this.consumeDigits(decimalDigit);
      if (this.peek() === ".") {
        this.advance();
        this.consumeDigits(decimalDigit);
      }
      this.consumeExponent();
    }
    const text = this.input.slice(start, this.offset);
    const leadingZero = /^(0[0-9]+)(?:[.eE]|$)/.exec(text);
    if (leadingZero !== null) {
      if (/[89]/.test(leadingZero[1]!.slice(1))) {
        throw new ProtoDiagnostic("unexpected-token", "Numbers starting with leading zero must be in octal.", location);
      }
      if (!/^0[0-7]+$/.test(text)) {
        throw new ProtoDiagnostic("unexpected-token", "Hex and octal numbers must be integers.", location);
      }
    }
    return { kind: "number", text, location };
  }

  private consumeExponent(): void {
    if (this.peek() !== "e" && this.peek() !== "E") return;
    const location = this.location();
    this.advance();
    if (this.peek() === "+" || this.peek() === "-") this.advance();
    if (!decimalDigit.test(this.peek())) {
      throw new ProtoDiagnostic("unexpected-token", "Expected exponent digits.", location);
    }
    this.consumeDigits(decimalDigit);
  }

  private consumeDigits(pattern: RegExp): void {
    while (this.offset < this.input.length && pattern.test(this.peek())) this.advance();
  }

  private readString(location: SourceLocation): Token {
    const quote = this.peek();
    const start = this.offset;
    this.advance();
    const byteChunks: Uint8Array[] = [];
    while (this.offset < this.input.length && this.peek() !== quote) {
      const char = this.peek();
      if (char === "\n" || char === "\r") {
        throw new ProtoDiagnostic("unterminated-string", "A string literal cannot contain a raw newline.", location);
      }
      if (char === "\0") throw new ProtoDiagnostic("unterminated-string", "Unexpected end of string.", location);
      if (char !== "\\") {
        let rawCharacter = char;
        this.advance();
        if (/^[\uD800-\uDBFF]$/.test(char) && /^[\uDC00-\uDFFF]$/.test(this.peek())) {
          rawCharacter += this.peek();
          this.advance();
        }
        byteChunks.push(utf8Encoder.encode(rawCharacter));
        continue;
      }
      this.advance();
      byteChunks.push(this.readEscape(location));
    }
    if (this.offset >= this.input.length) {
      throw new ProtoDiagnostic("unterminated-string", "String literal is not terminated.", location);
    }
    this.advance();
    const stringBytes = concatenateBytes(byteChunks);
    return {
      kind: "string",
      text: this.input.slice(start, this.offset),
      value: utf8Decoder.decode(stringBytes),
      stringBytes,
      location,
    };
  }

  private readEscape(location: SourceLocation): Uint8Array {
    if (this.offset >= this.input.length) {
      throw new ProtoDiagnostic("invalid-escape", "Incomplete string escape.", location);
    }
    const char = this.peek();
    const escapes: Record<string, string> = {
      a: "\x07",
      b: "\b",
      f: "\f",
      n: "\n",
      r: "\r",
      t: "\t",
      v: "\x0b",
      "\\": "\\",
      "'": "'",
      '"': '"',
      "?": "?",
    };
    if (Object.hasOwn(escapes, char)) {
      this.advance();
      return utf8Encoder.encode(escapes[char]!);
    }
    if (char === "x" || char === "X") {
      this.advance();
      let digits = "";
      while (digits.length < 2 && hexDigit.test(this.peek()) && this.offset < this.input.length) {
        digits += this.peek();
        this.advance();
      }
      if (digits.length === 0) {
        throw new ProtoDiagnostic("invalid-escape", "Hex escapes require one or two digits.", location);
      }
      return Uint8Array.of(Number.parseInt(digits, 16));
    }
    if (char === "u" || char === "U") {
      const length = char === "u" ? 4 : 8;
      this.advance();
      const digits = this.input.slice(this.offset, this.offset + length);
      if (digits.length !== length || [...digits].some((digit) => !hexDigit.test(digit))) {
        throw new ProtoDiagnostic("invalid-escape", `Unicode escapes require ${length} hexadecimal digits.`, location);
      }
      for (let i = 0; i < length; i++) this.advance();
      const codePoint = Number.parseInt(digits, 16);
      if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        throw new ProtoDiagnostic("invalid-escape", "Unicode escape is outside the scalar range.", location);
      }
      return utf8Encoder.encode(String.fromCodePoint(codePoint));
    }
    if (octalDigit.test(char)) {
      let digits = "";
      while (digits.length < 3 && octalDigit.test(this.peek()) && this.offset < this.input.length) {
        digits += this.peek();
        this.advance();
      }
      return Uint8Array.of(Number.parseInt(digits, 8) & 0xff);
    }
    throw new ProtoDiagnostic("invalid-escape", `Unknown string escape \\${char}.`, location);
  }

  private peek(ahead = 0): string {
    return this.input[this.offset + ahead] ?? "";
  }

  private advance(): void {
    const char = this.input[this.offset++];
    if (char === "\r") {
      this.line++;
      this.column = 1;
      this.previousWasCarriageReturn = true;
    } else if (char === "\n") {
      if (!this.previousWasCarriageReturn) this.line++;
      this.column = 1;
      this.previousWasCarriageReturn = false;
    } else {
      this.column++;
      this.previousWasCarriageReturn = false;
    }
  }

  private location(): SourceLocation {
    return { source: this.source, offset: this.offset, line: this.line, column: this.column };
  }
}

function normalizeBlockComment(value: string): string {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  const normalized = lines.map((line, index) => {
    const withoutPrefix = line.replace(/^\s*\* ?/, "");
    return (index === 0 ? withoutPrefix.trimStart() : withoutPrefix).trimEnd();
  });
  while (normalized.length > 0 && normalized[0]!.trim() === "") normalized.shift();
  while (normalized.length > 0 && normalized.at(-1)!.trim() === "") normalized.pop();
  return normalized.join("\n");
}

function joinCommentRecords(comments: readonly CommentRecord[]): string {
  let result = "";
  let previousEndLine: number | undefined;
  for (const comment of comments) {
    const separator = previousEndLine === undefined ? "" : comment.startLine > previousEndLine + 1 ? "\n\n" : "\n";
    result += separator + comment.text;
    previousEndLine = comment.endLine;
  }
  return result;
}

function joinComments(comments: readonly (string | undefined)[]): string {
  return comments.filter((comment): comment is string => comment !== undefined && comment !== "").join("\n");
}

function splitLeadingCommentRecords(
  comments: readonly CommentRecord[],
  tokenLine: number,
): { readonly leadingComments?: string; readonly leadingDetachedComments: readonly string[] } {
  const paragraphs: CommentRecord[][] = [];
  for (const comment of comments) {
    const paragraph = paragraphs.at(-1);
    if (paragraph === undefined || comment.startLine > paragraph.at(-1)!.endLine + 1) paragraphs.push([comment]);
    else paragraph.push(comment);
  }
  const finalParagraph = paragraphs.at(-1);
  if (finalParagraph === undefined) return { leadingDetachedComments: [] };
  const hasAttachedParagraph = tokenLine - finalParagraph.at(-1)!.endLine <= 1;
  const detachedParagraphs = hasAttachedParagraph ? paragraphs.slice(0, -1) : paragraphs;
  const leadingDetachedComments = detachedParagraphs
    .map((paragraph) => joinCommentRecords(paragraph))
    .filter((comment) => comment.trim() !== "");
  return {
    ...(hasAttachedParagraph ? { leadingComments: joinCommentRecords(finalParagraph) } : {}),
    leadingDetachedComments,
  };
}

function concatenateBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function tokenizeProto(input: string, source?: string): Token[] {
  return new ProtoLexer(input, source).tokenize();
}

export function isIntegerToken(token: Token): boolean {
  return token.kind === "number" && !token.text.includes(".") && !/[eE]/.test(token.text);
}

export function parseIntegerToken(token: Token): bigint {
  if (!isIntegerToken(token)) {
    throw new ProtoDiagnostic("unexpected-token", `Expected an integer, got ${token.text}.`, token.location);
  }
  const text = token.text;
  if (/^0[0-7]+$/.test(text) && text.length > 1) return BigInt(`0o${text.slice(1)}`);
  return BigInt(text);
}
