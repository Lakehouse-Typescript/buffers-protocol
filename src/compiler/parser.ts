import { ProtoDiagnostic, spanFrom, type DiagnosticCode } from "./diagnostic.js";
import { isIntegerToken, parseIntegerToken, tokenizeProto, type Token } from "./lexer.js";
import { featureValuesByName } from "../feature-set.js";
import type {
  ExtensionDeclaration,
  ExtensionRange,
  NumberRange,
  ProtoAggregate,
  ProtoConstant,
  ProtoDeclaration,
  ProtoEnum,
  ProtoEnumValue,
  ProtoExtend,
  ProtoField,
  ProtoFile,
  ProtoIdentifier,
  ProtoImport,
  ProtoMessage,
  ProtoMethod,
  ProtoOneof,
  ProtoOption,
  ProtoService,
} from "../schema.js";

const maxFieldNumber = 536_870_911;
const maxMessageSetExtensionNumber = 2_147_483_646;
// The limit of protoc.
const maxMessageNesting = 31;
const maxAggregateNesting = 100;

type ParsedNumberRange = NumberRange & { readonly usesMax?: boolean };
type ParsedExtensionRange = ExtensionRange & { readonly usesMax?: boolean };
interface VisibilityModifier {
  readonly value: "local" | "export";
  readonly token: Token;
}

export class ProtoParser {
  private index = 0;
  private syntax: ProtoFile["syntax"] = "proto2";
  private edition: number | undefined;
  private hasHeader = false;
  private messageDepth = 0;
  private aggregateDepth = 0;

  constructor(
    private readonly tokens: readonly Token[],
    private readonly sourceName: string,
  ) {}

  parse(): ProtoFile {
    const start = this.current();
    const imports: ProtoImport[] = [];
    const options: ProtoOption[] = [];
    const declarations: ProtoDeclaration[] = [];
    let packageName: string | undefined;
    let sawTopLevelStatement = false;
    let fileStartsWithDeclaration = false;

    while (!this.atEnd()) {
      if (this.matchText(";")) continue;
      if (this.isText("syntax") || this.isText("edition")) {
        if (this.hasHeader || imports.length > 0 || packageName !== undefined || options.length > 0 || declarations.length > 0) {
          this.fail("invalid-syntax", "The syntax or edition declaration must appear before other declarations.");
        }
        sawTopLevelStatement = true;
        this.parseHeader();
      } else if (this.isText("import")) {
        sawTopLevelStatement = true;
        imports.push(this.parseImport());
      } else if (this.isText("package")) {
        if (packageName !== undefined) this.fail("invalid-declaration", "A file can declare its package once.");
        sawTopLevelStatement = true;
        this.advance();
        packageName = this.parseQualifiedName(false);
        this.expectText(";");
      } else if (this.isText("option")) {
        sawTopLevelStatement = true;
        options.push(...this.parseOptionStatement());
      } else {
        if (!sawTopLevelStatement) fileStartsWithDeclaration = true;
        sawTopLevelStatement = true;
        declarations.push(this.parseTopLevelDeclaration(this.parseVisibilityModifier()));
      }
    }

    const end = this.current();
    return {
      sourceName: this.sourceName,
      syntax: this.syntax,
      ...(this.edition === undefined ? {} : { edition: this.edition }),
      ...(packageName === undefined ? {} : { packageName }),
      imports,
      options,
      declarations,
      span: spanFromTokens(start, end, fileStartsWithDeclaration ? null : start),
    };
  }

  private parseHeader(): void {
    const keyword = this.advance();
    this.expectText("=");
    const value = this.parseStringLiteral();
    this.expectText(";");
    if (keyword.text === "syntax") {
      if (value !== "proto2" && value !== "proto3") {
        throw new ProtoDiagnostic("invalid-syntax", `Unsupported syntax ${JSON.stringify(value)}.`, keyword.location);
      }
      this.syntax = value;
    } else {
      if (!/^\d{4}$/.test(value) || !new Set(["2023", "2024", "2026"]).has(value)) {
        throw new ProtoDiagnostic("invalid-edition", `Invalid edition ${JSON.stringify(value)}.`, keyword.location);
      }
      this.edition = Number(value);
      this.syntax = "editions";
    }
    this.hasHeader = true;
  }

  private parseImport(): ProtoImport {
    const start = this.advance();
    let modifier: ProtoImport["modifier"] = "normal";
    if (this.matchText("public")) modifier = "public";
    else if (this.matchText("weak")) modifier = "weak";
    else if (this.matchText("option")) modifier = "option";
    const path = this.parseStringLiteral();
    const end = this.expectText(";");
    if (modifier === "option" && (this.edition ?? 0) < 2024) {
      throw new ProtoDiagnostic("invalid-declaration", "`import option` requires Edition 2024 or later.", start.location);
    }
    if (modifier === "weak" && this.edition !== undefined && this.edition >= 2024) {
      throw new ProtoDiagnostic("invalid-declaration", "Weak imports are available before Edition 2024.", start.location);
    }
    return { path, modifier, span: spanFromTokens(start, end) };
  }

  private parseTopLevelDeclaration(visibility?: VisibilityModifier): ProtoDeclaration {
    if (this.isText("message")) return this.parseMessage(visibility?.value, visibility?.token);
    if (this.isText("enum")) return this.parseEnum(visibility?.value, visibility?.token);
    if (visibility !== undefined) this.fail("invalid-declaration", `Visibility modifier must precede a message or enum, got ${this.describe(this.current())}.`);
    if (this.isText("service")) return this.parseService();
    if (this.isText("extend")) return this.parseExtend();
    this.fail("invalid-declaration", `Expected a top-level declaration, got ${this.describe(this.current())}.`);
  }

  private parseMessage(visibility?: "local" | "export", documentationStart?: Token): ProtoMessage {
    const start = this.expectText("message");
    const name = this.expectIdentifier().text;
    const body = this.parseMessageBody();
    return {
      kind: "message",
      name,
      ...(visibility === undefined ? {} : { visibility }),
      ...body,
      span: spanFromTokens(start, this.previous(), documentationStart),
    };
  }

  private parseMessageBody(): Omit<ProtoMessage, "kind" | "name" | "visibility" | "span"> {
    if (++this.messageDepth > maxMessageNesting) this.fail("invalid-declaration", "Reached maximum recursion limit for nested messages.");
    const fields: ProtoField[] = [];
    const oneofs: ProtoOneof[] = [];
    const messages: ProtoMessage[] = [];
    const enums: ProtoEnum[] = [];
    const extendsList: ProtoExtend[] = [];
    const extensionRanges: ParsedExtensionRange[] = [];
    const reservedRanges: NumberRange[] = [];
    const reservedNames: string[] = [];
    const options: ProtoOption[] = [];
    this.expectText("{");
    while (!this.isText("}") && !this.atEnd()) {
      if (this.matchText(";")) continue;
      const visibility = this.parseVisibilityModifier();
      if (this.isText("message")) {
        messages.push(this.parseMessage(visibility?.value, visibility?.token));
      } else if (this.isText("enum")) {
        enums.push(this.parseEnum(visibility?.value, visibility?.token));
      } else if (this.isText("option")) {
        options.push(...this.parseOptionStatement());
      } else if (this.isText("oneof")) {
        const { oneof, groups } = this.parseOneof();
        oneofs.push(oneof);
        fields.push(...oneof.fields);
        messages.push(...groups);
      } else if (this.isText("extend")) {
        extendsList.push(this.parseExtend());
      } else if (this.isText("reserved")) {
        const parsed = this.parseReserved();
        reservedRanges.push(...parsed.ranges);
        reservedNames.push(...parsed.names);
      } else if (this.isText("extensions")) {
        extensionRanges.push(...this.parseExtensionRanges());
      } else {
        const parsed = this.parseFieldOrGroup();
        fields.push(parsed.field);
        if (parsed.group !== undefined) messages.push(parsed.group);
      }
    }
    this.expectText("}");
    this.messageDepth--;
    return {
      fields,
      oneofs,
      messages,
      enums,
      extends: extendsList,
      extensionRanges: this.finalizeExtensionRanges(extensionRanges, options),
      reservedRanges,
      reservedNames,
      options,
    };
  }

  private parseOneof(): { oneof: ProtoOneof; groups: ProtoMessage[] } {
    const start = this.expectText("oneof");
    const name = this.expectIdentifier().text;
    const fields: ProtoField[] = [];
    const groups: ProtoMessage[] = [];
    const options: ProtoOption[] = [];
    this.expectText("{");
    while (!this.isText("}") && !this.atEnd()) {
      if (this.matchText(";")) continue;
      if (this.isText("option")) {
        options.push(...this.parseOptionStatement());
        continue;
      }
      if (this.isText("optional") || this.isText("required") || this.isText("repeated")) {
        this.fail("invalid-declaration", "Labels are not allowed on fields inside a oneof.");
      }
      if (this.isText("group")) {
        const { field, group } = this.parseGroup("optional", false, this.current(), name);
        fields.push(field);
        groups.push(group);
      } else {
        fields.push(this.parseFieldAfterLabel("optional", name, false, this.current()));
      }
    }
    const end = this.expectText("}");
    return { oneof: { name, fields, options, synthetic: false, span: spanFromTokens(start, end) }, groups };
  }

  private parseFieldOrGroup(): { field: ProtoField; group?: ProtoMessage } {
    const fieldStart = this.current();
    let label: ProtoField["label"] = "optional";
    let labelSpecified = false;
    if (this.isText("optional") || this.isText("required") || this.isText("repeated")) {
      label = this.advance().text as ProtoField["label"];
      labelSpecified = true;
    }
    if (this.isText("group")) return this.parseGroup(label, labelSpecified, fieldStart);
    return { field: this.parseFieldAfterLabel(label, undefined, labelSpecified, fieldStart) };
  }

  private parseFieldAfterLabel(label: ProtoField["label"], oneof: string | undefined, labelSpecified: boolean, start: Token): ProtoField {
    let mapKeyType: string | undefined;
    let type: string;
    if (this.isText("map") && this.peekToken(1).text === "<") {
      this.advance();
      if (labelSpecified || oneof !== undefined) this.fail("invalid-declaration", "Map fields cannot have a label or belong to a oneof.");
      this.expectText("<");
      mapKeyType = this.parseTypeName();
      if (!this.isTypeAllowedAsMapKey(mapKeyType)) {
        this.fail("invalid-declaration", `Invalid map key type ${mapKeyType}.`);
      }
      this.expectText(",");
      type = this.parseTypeName();
      this.expectText(">");
      label = "repeated";
    } else {
      type = this.parseTypeName();
    }
    const nameToken = this.expectIdentifier();
    this.expectText("=");
    const number = this.parseIntegerAsNumber("field number");
    const options = this.parseFieldOptions();
    const end = this.expectText(";");
    return {
      kind: "field",
      name: nameToken.text,
      number,
      type,
      label,
      labelSpecified,
      ...(mapKeyType === undefined ? {} : { mapKeyType }),
      ...(oneof === undefined ? {} : { oneof }),
      options,
      span: spanFromTokens(start, end),
    };
  }

  private parseGroup(
    label: ProtoField["label"],
    labelSpecified: boolean,
    fieldStart: Token,
    oneof?: string,
  ): { field: ProtoField; group: ProtoMessage } {
    const start = this.expectText("group");
    const nameToken = this.expectIdentifier();
    const name = nameToken.text;
    if (!/^[A-Z]/.test(name)) throw new ProtoDiagnostic("invalid-declaration", "Group names must start with a capital letter.", nameToken.location);
    this.expectText("=");
    const number = this.parseIntegerAsNumber("field number");
    const options = this.parseFieldOptions();
    const body = this.parseMessageBody();
    const end = this.previous();
    const group: ProtoMessage = { kind: "message", name, ...body, span: spanFromTokens(start, end) };
    const field: ProtoField = {
      kind: "field",
      name: name.toLowerCase(),
      number,
      type: name,
      label,
      labelSpecified,
      ...(oneof === undefined ? {} : { oneof }),
      group,
      options,
      span: spanFromTokens(fieldStart, end),
    };
    return { field, group };
  }

  private parseFieldOptions(): ProtoOption[] {
    if (!this.matchText("[")) return [];
    const options = [this.parseInlineOption()];
    while (this.matchText(",")) options.push(this.parseInlineOption());
    this.expectText("]");
    return options.flatMap(expandFeatureOption);
  }

  private parseInlineOption(): ProtoOption {
    const start = this.current();
    const option = this.parseOptionAssignment();
    return { ...option, span: spanFromTokens(start, this.previous()) };
  }

  private parseOptionStatement(): ProtoOption[] {
    const start = this.expectText("option");
    const option = this.parseOptionAssignment();
    const end = this.expectText(";");
    return expandFeatureOption({ ...option, span: spanFromTokens(start, end) });
  }

  private parseOptionAssignment(): Omit<ProtoOption, "span"> {
    const name = this.parseOptionName();
    this.expectText("=");
    const valueStart = this.index;
    const token = this.current();
    // Lists, `<...>` and `+` are only valid inside an aggregate value.
    if (token.kind === "punctuation" && token.text !== "{" && token.text !== "-") {
      this.fail("unexpected-token", token.text === "+"
        ? "An option value cannot have a leading plus sign."
        : `Expected an option value, got ${this.describe(token)}.`);
    }
    const value = this.parseConstant();
    const numericValueKind = this.numericValueKind(valueStart, value);
    const stringValueBytes = name === "default" && typeof value === "string"
      ? this.stringLiteralBytes(valueStart, this.index)
      : undefined;
    return {
      name,
      value,
      ...(numericValueKind === undefined ? {} : { numericValueKind }),
      ...(numericValueKind !== undefined && token.text === "-" ? { numericValueSign: "negative" as const } : {}),
      ...(stringValueBytes === undefined ? {} : { stringValueBytes }),
    };
  }

  private stringLiteralBytes(startIndex: number, endIndex: number): Uint8Array {
    const chunks = this.tokens.slice(startIndex, endIndex).map((token) => token.stringBytes!);
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }

  private numericValueKind(valueStart: number, value: ProtoConstant): ProtoOption["numericValueKind"] {
    if (typeof value === "bigint") return "integer";
    if (typeof value !== "number") return undefined;
    const token = this.tokens[this.tokens[valueStart]?.text === "-" ? valueStart + 1 : valueStart];
    return token?.kind === "number" ? "number" : undefined;
  }

  private parseOptionName(): string {
    const parts: string[] = [];
    let needPart = true;
    while (needPart) {
      if (this.matchText("(")) {
        const leadingDot = this.matchText(".") ? "." : "";
        const name = this.parseQualifiedName(false);
        this.expectText(")");
        parts.push(`(${leadingDot}${name})`);
      } else {
        parts.push(this.expectIdentifier().text);
      }
      if (!this.matchText(".")) break;
    }
    return parts.join(".");
  }

  private parseConstant(): ProtoConstant {
    if (this.isText("{") || this.isText("<")) {
      if (++this.aggregateDepth > maxAggregateNesting) this.fail("invalid-option", "Option value is nested too deeply.");
      const value = this.parseAggregate();
      this.aggregateDepth--;
      return value;
    }
    if (this.matchText("[")) {
      const values: ProtoConstant[] = [];
      if (!this.isText("]")) {
        values.push(this.parseConstant());
        while (this.matchText(",")) values.push(this.parseConstant());
      }
      this.expectText("]");
      return values;
    }

    const signed = this.matchText("-");
    const token = this.current();
    if (token.kind === "string") {
      if (signed) this.fail("unexpected-token", "A sign can only precede a numeric value.");
      return this.parseStringLiteral();
    }
    if (token.kind === "number") {
      if (isIntegerToken(token)) {
        const magnitude = parseIntegerToken(token);
        if (magnitude <= (signed ? 1n << 63n : (1n << 64n) - 1n)) {
          this.advance();
          return signed ? -magnitude : magnitude;
        }
        // protoc reads a larger decimal literal as a floating-point number.
        if (/^0./.test(token.text)) this.fail("unexpected-token", "Integer out of range.");
      }
      this.advance();
      return signed ? -Number(token.text) : Number(token.text);
    }
    if (token.kind === "identifier") {
      if (token.text === "true" || token.text === "false") {
        if (signed) this.fail("unexpected-token", "A sign can only precede a numeric value.");
        this.advance();
        return token.text === "true";
      }
      if (token.text === "inf" || token.text === "nan") {
        this.advance();
        return token.text === "nan" ? Number.NaN : signed ? -Infinity : Infinity;
      }
      if (signed) this.fail("unexpected-token", "Identifier after '-' symbol must be inf or nan.");
      return { identifier: this.advance().text } satisfies ProtoIdentifier;
    }
    this.fail("unexpected-token", `Expected an option value, got ${this.describe(token)}.`);
  }

  private parseAggregate(): ProtoAggregate {
    let closing: string;
    if (this.matchText("{")) closing = "}";
    else {
      this.expectText("<");
      closing = ">";
    }
    const entries: { name: string; value: ProtoConstant }[] = [];
    while (!this.isText(closing) && !this.atEnd()) {
      if (this.matchText(",") || this.matchText(";")) continue;
      let name: string;
      if (this.matchText("[")) {
        let extension = this.parseQualifiedName(true);
        if (this.matchText("/")) extension += `/${this.parseQualifiedName(true)}`;
        this.expectText("]");
        name = `[${extension}]`;
      } else {
        name = this.expectIdentifier().text;
      }
      const hasColon = this.matchText(":");
      const value = this.parseConstant();
      if (!hasColon && !isMessageValue(value)) this.fail("unexpected-token", `Expected ":" after ${JSON.stringify(name)}.`);
      entries.push({ name, value });
      this.matchText(",");
      this.matchText(";");
    }
    this.expectText(closing);
    return { entries };
  }

  private parseEnum(visibility?: "local" | "export", documentationStart?: Token): ProtoEnum {
    const start = this.expectText("enum");
    const name = this.expectIdentifier().text;
    const values: ProtoEnumValue[] = [];
    const options: ProtoOption[] = [];
    const reservedRanges: NumberRange[] = [];
    const reservedNames: string[] = [];
    this.expectText("{");
    while (!this.isText("}") && !this.atEnd()) {
      if (this.matchText(";")) continue;
      if (this.isText("option")) {
        options.push(...this.parseOptionStatement());
      } else if (this.isText("reserved")) {
        const parsed = this.parseReserved(true);
        reservedRanges.push(...parsed.ranges);
        reservedNames.push(...parsed.names);
      } else {
        const valueStart = this.expectIdentifier();
        this.expectText("=");
        const number = this.parseIntegerAsNumber("enum value", true);
        const valueOptions = this.parseFieldOptions();
        const end = this.expectText(";");
        values.push({
          name: valueStart.text,
          number,
          options: valueOptions,
          span: spanFromTokens(valueStart, end),
        });
      }
    }
    const end = this.expectText("}");
    return {
      kind: "enum",
      name,
      ...(visibility === undefined ? {} : { visibility }),
      values,
      reservedRanges,
      reservedNames,
      options,
      span: spanFromTokens(start, end, documentationStart),
    };
  }

  private parseReserved(enumNumbers = false): { ranges: NumberRange[]; names: string[] } {
    this.expectText("reserved");
    const ranges: NumberRange[] = [];
    const names: string[] = [];
    if (this.current().kind === "string") {
      if (this.syntax === "editions") this.fail("invalid-declaration", "Reserved names must be identifiers in editions, not string literals.");
      do names.push(this.parseStringLiteral()); while (this.matchText(","));
    } else if (this.current().kind === "identifier") {
      if (this.syntax !== "editions") this.fail("invalid-declaration", "Reserved names must be string literals. (Only editions supports identifiers.)");
      do names.push(this.expectIdentifier().text); while (this.matchText(","));
    } else {
      ranges.push(numberRangeValue(this.parseNumberRange(enumNumbers)));
      while (this.matchText(",")) {
        ranges.push(numberRangeValue(this.parseNumberRange(enumNumbers)));
      }
    }
    this.expectText(";");
    return { ranges, names };
  }

  private parseNumberRange(allowNegative = false, maximum = maxFieldNumber): ParsedNumberRange {
    const startToken = this.current();
    const start = this.parseIntegerAsNumber("range start", allowNegative);
    if (!this.matchText("to")) return { start, end: start, span: spanFromTokens(startToken, this.previous()) };
    let end: number;
    if (this.matchText("max")) {
      end = allowNegative ? 2_147_483_647 : maximum;
      return { start, end, usesMax: true, span: spanFromTokens(startToken, this.previous()) };
    }
    end = this.parseIntegerAsNumber("range end", allowNegative);
    return { start, end, span: spanFromTokens(startToken, this.previous()) };
  }

  private parseExtensionRanges(): ParsedExtensionRange[] {
    const start = this.expectText("extensions");
    const ranges: ParsedNumberRange[] = [this.parseNumberRange(false, maxMessageSetExtensionNumber)];
    while (this.matchText(",")) ranges.push(this.parseNumberRange(false, maxMessageSetExtensionNumber));
    const options = this.parseFieldOptions();
    let verification: ExtensionRange["verification"] = "unverified";
    const declarations: ExtensionDeclaration[] = [];
    const rangeOptions: ProtoOption[] = [];
    for (const option of options) {
      if (option.name === "verification") {
        const value = identifierConstant(option.value);
        if (value === "DECLARATION") verification = "declaration";
        else if (value === "UNVERIFIED") verification = "unverified";
        else this.fail("invalid-option", "Extension range verification must be DECLARATION or UNVERIFIED.");
      } else if (option.name === "declaration") {
        declarations.push(this.parseExtensionDeclaration(option.value, option.span));
      } else if (option.name === "features" || option.name.startsWith("features.") || option.name.startsWith("(")) {
        rangeOptions.push(option);
      } else {
        this.fail("invalid-option", `Unsupported extension range option ${JSON.stringify(option.name)}.`);
      }
    }
    const end = this.expectText(";");
    const span = spanFromTokens(start, end);
    return ranges.map((range) => ({ ...range, verification, declarations, options: rangeOptions, span }));
  }

  private finalizeExtensionRanges(
    ranges: readonly ParsedExtensionRange[],
    options: readonly ProtoOption[],
  ): ExtensionRange[] {
    const messageSet = options.some((option) => option.name === "message_set_wire_format" && option.value === true);
    return ranges.map(({ usesMax, ...range }) => ({
      ...range,
      end: usesMax ? (messageSet ? maxMessageSetExtensionNumber : maxFieldNumber) : range.end,
    }));
  }

  private parseExtensionDeclaration(value: ProtoConstant, span: ProtoOption["span"]): ExtensionDeclaration {
    if (!isProtoAggregate(value)) this.fail("invalid-option", "An extension declaration must be an aggregate value.");
    const values = new Map<string, ProtoConstant>();
    for (const entry of value.entries) {
      if (!new Set(["number", "full_name", "type", "reserved", "repeated"]).has(entry.name)) {
        this.fail("invalid-option", `Unknown extension declaration field ${JSON.stringify(entry.name)}.`);
      }
      if (values.has(entry.name)) this.fail("invalid-option", `Extension declaration field ${JSON.stringify(entry.name)} appears more than once.`);
      values.set(entry.name, entry.value);
    }
    const numberValue = values.get("number");
    const number = typeof numberValue === "bigint" && numberValue <= BigInt(Number.MAX_SAFE_INTEGER) && numberValue >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(numberValue)
      : typeof numberValue === "number" && Number.isSafeInteger(numberValue)
        ? numberValue
        : undefined;
    const fullName = stringConstant(values.get("full_name"));
    const type = stringConstant(values.get("type")) ?? identifierConstant(values.get("type"));
    const reserved = values.get("reserved") ?? false;
    const repeated = values.get("repeated") ?? false;
    if (typeof reserved !== "boolean" || typeof repeated !== "boolean") {
      this.fail("invalid-option", "Extension declaration reserved and repeated fields must be booleans.");
    }
    if (number === undefined || (!reserved && (fullName === undefined || type === undefined))) {
      this.fail("invalid-option", "An extension declaration requires number, full_name, and type fields.");
    }
    return { number, fullName: fullName ?? "", type: type ?? "", reserved, repeated, span };
  }

  private parseExtend(): ProtoExtend {
    const start = this.expectText("extend");
    const extendee = this.parseTypeName();
    const fields: ProtoField[] = [];
    const groups: ProtoMessage[] = [];
    this.expectText("{");
    while (!this.isText("}") && !this.atEnd()) {
      if (this.matchText(";")) continue;
      const parsed = this.parseFieldOrGroup();
      fields.push(parsed.field);
      if (parsed.group !== undefined) groups.push(parsed.group);
    }
    const end = this.expectText("}");
    return { kind: "extend", extendee, fields, ...(groups.length === 0 ? {} : { groups }), span: spanFromTokens(start, end) };
  }

  private parseService(): ProtoService {
    const start = this.expectText("service");
    const name = this.expectIdentifier().text;
    const methods: ProtoMethod[] = [];
    const options: ProtoOption[] = [];
    this.expectText("{");
    while (!this.isText("}") && !this.atEnd()) {
      if (this.matchText(";")) continue;
      if (this.isText("option")) {
        options.push(...this.parseOptionStatement());
      } else if (this.isText("rpc")) {
        methods.push(this.parseMethod());
      } else {
        this.fail("invalid-declaration", `Expected an option or RPC method, got ${this.describe(this.current())}.`);
      }
    }
    const end = this.expectText("}");
    return { kind: "service", name, methods, options, span: spanFromTokens(start, end) };
  }

  private parseMethod(): ProtoMethod {
    const start = this.expectText("rpc");
    const name = this.expectIdentifier().text;
    this.expectText("(");
    const clientStreaming = this.matchText("stream");
    const inputType = this.parseTypeName();
    this.expectText(")");
    this.expectText("returns");
    this.expectText("(");
    const serverStreaming = this.matchText("stream");
    const outputType = this.parseTypeName();
    this.expectText(")");
    const options: ProtoOption[] = [];
    let end: Token;
    if (this.matchText(";")) {
      end = this.previous();
    } else {
      this.expectText("{");
      while (!this.isText("}") && !this.atEnd()) {
        if (this.matchText(";")) continue;
        options.push(...this.parseOptionStatement());
      }
      end = this.expectText("}");
    }
    return {
      name,
      inputType,
      outputType,
      clientStreaming,
      serverStreaming,
      options,
      span: spanFromTokens(start, end),
    };
  }

  private parseTypeName(): string {
    if (this.current().kind !== "identifier" && !this.isText(".")) {
      this.fail("unexpected-token", `Expected a type name, got ${this.describe(this.current())}.`);
    }
    return this.parseQualifiedName(true);
  }

  private parseVisibilityModifier(): VisibilityModifier | undefined {
    if ((this.isText("local") || this.isText("export")) && (this.peekToken(1).text === "message" || this.peekToken(1).text === "enum")) {
      const token = this.advance();
      if ((this.edition ?? 0) < 2024) {
        throw new ProtoDiagnostic("invalid-declaration", "Symbol visibility requires Edition 2024 or later.", token.location);
      }
      return { value: token.text as "local" | "export", token };
    }
    return undefined;
  }

  private parseQualifiedName(allowLeadingDot: boolean): string {
    const leadingDot = allowLeadingDot && this.matchText(".") ? "." : "";
    const parts = [this.expectIdentifier().text];
    while (this.matchText(".")) parts.push(this.expectIdentifier().text);
    return leadingDot + parts.join(".");
  }

  private parseIntegerAsNumber(context: string, allowNegative = false): number {
    let sign = 1n;
    if (this.matchText("-")) {
      if (!allowNegative) this.fail("unexpected-token", `${context} cannot be negative.`);
      sign = -1n;
    }
    const token = this.current();
    if (!isIntegerToken(token)) this.fail("unexpected-token", `Expected an integer for ${context}.`);
    this.advance();
    const value = sign * parseIntegerToken(token);
    const number = Number(value);
    if (!Number.isSafeInteger(number)) {
      throw new ProtoDiagnostic("unexpected-token", `${context} is outside the supported integer range.`, token.location);
    }
    return number;
  }

  private parseStringLiteral(): string {
    const token = this.current();
    if (token.kind !== "string") this.fail("unexpected-token", `Expected a string literal, got ${this.describe(token)}.`);
    const chunks = [token.stringBytes!];
    this.advance();
    while (this.current().kind === "string") {
      chunks.push(this.current().stringBytes!);
      this.advance();
    }
    const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  }

  private isTypeAllowedAsMapKey(type: string): boolean {
    return new Set([
      "int32", "int64", "uint32", "uint64", "sint32", "sint64", "fixed32", "fixed64",
      "sfixed32", "sfixed64", "bool", "string",
    ]).has(type);
  }

  private current(): Token {
    return this.tokens[this.index] ?? this.tokens.at(-1)!;
  }

  private peekToken(ahead: number): Token {
    return this.tokens[this.index + ahead] ?? this.tokens.at(-1)!;
  }

  private previous(): Token {
    return this.tokens[Math.max(0, this.index - 1)]!;
  }

  private advance(): Token {
    const token = this.current();
    if (token.kind !== "eof") this.index++;
    return token;
  }

  private atEnd(): boolean {
    return this.current().kind === "eof";
  }

  private isText(text: string): boolean {
    return this.current().text === text;
  }

  private matchText(text: string): boolean {
    if (!this.isText(text)) return false;
    this.advance();
    return true;
  }

  private expectText(text: string): Token {
    if (!this.isText(text)) this.fail("unexpected-token", `Expected ${JSON.stringify(text)}, got ${this.describe(this.current())}.`);
    return this.advance();
  }

  private expectIdentifier(): Token {
    if (this.current().kind !== "identifier") {
      this.fail("unexpected-token", `Expected an identifier, got ${this.describe(this.current())}.`);
    }
    return this.advance();
  }

  private describe(token: Token): string {
    return token.kind === "eof" ? "end of file" : JSON.stringify(token.text);
  }

  private fail(code: DiagnosticCode, message: string): never {
    throw new ProtoDiagnostic(code, message, this.current().location);
  }

}

function spanFromTokens(start: Token, end: Token, commentStart: Token | null = start): ReturnType<typeof spanFrom> {
  return spanFrom(start.location, end.location, {
    ...(commentStart?.leadingComments === undefined ? {} : { leadingComments: commentStart.leadingComments }),
    ...(commentStart?.leadingDetachedComments === undefined ? {} : { leadingDetachedComments: commentStart.leadingDetachedComments }),
    ...(end.trailingComments === undefined ? {} : { trailingComments: end.trailingComments }),
  });
}

function numberRangeValue(range: ParsedNumberRange): NumberRange {
  return {
    start: range.start,
    end: range.end,
    ...(range.span === undefined ? {} : { span: range.span }),
  };
}

function isProtoAggregate(value: ProtoConstant): value is ProtoAggregate {
  return typeof value === "object" && value !== null && "entries" in value && Array.isArray(value.entries);
}

/** Reports whether a value may follow a field name without a colon. */
function isMessageValue(value: ProtoConstant): boolean {
  return Array.isArray(value) ? value.length > 0 && value.every(isMessageValue) : isProtoAggregate(value);
}

function expandFeatureOption(option: ProtoOption): ProtoOption[] {
  if (option.name !== "features" || !isProtoAggregate(option.value) || option.value.entries.length === 0) return [option];
  const result: ProtoOption[] = [];
  const add = (name: string, value: ProtoConstant): void => {
    if (name.startsWith("(") && isProtoAggregate(value) && value.entries.length > 0) {
      for (const entry of value.entries) add(`${name}.${entry.name}`, entry.value);
      return;
    }
    const enumName = typeof value === "bigint" ? featureValuesByName.get(name)?.get(Number(value)) : undefined;
    result.push({ name: `features.${name}`, value: enumName === undefined ? value : { identifier: enumName }, span: option.span });
  };
  for (const entry of option.value.entries) {
    const name = entry.name.startsWith("[") && entry.name.endsWith("]")
      ? `(${entry.name.slice(1, -1)})` : entry.name;
    add(name, entry.value);
  }
  return result;
}

function stringConstant(value: ProtoConstant | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function identifierConstant(value: ProtoConstant | undefined): string | undefined {
  return typeof value === "object" && value !== null && "identifier" in value ? value.identifier : undefined;
}

export function parseProto(input: string, sourceName = "<input>"): ProtoFile {
  const tokens = tokenizeProto(input, sourceName);
  return new ProtoParser(tokens, sourceName).parse();
}

export type ProtoParseOutcome =
  | { readonly ok: true; readonly file: ProtoFile }
  | { readonly ok: false; readonly diagnostics: readonly ProtoDiagnostic[] };

/** Parse a source and return syntax diagnostics in the same shape as linking errors. */
export function tryParseProto(input: string, sourceName = "<input>"): ProtoParseOutcome {
  try {
    return { ok: true, file: parseProto(input, sourceName) };
  } catch (error) {
    if (error instanceof ProtoDiagnostic) return { ok: false, diagnostics: [error] };
    throw error;
  }
}
