export type SyntaxVersion = "proto2" | "proto3" | "editions";

export interface SourceLocation {
  readonly source: string;
  readonly offset?: number;
  readonly line: number;
  readonly column: number;
}

export interface SourceSpan {
  readonly start: SourceLocation;
  readonly end: SourceLocation;
  readonly leadingComments?: string;
  readonly trailingComments?: string;
  readonly leadingDetachedComments?: readonly string[];
}

export type ProtoConstant =
  | string
  | number
  | bigint
  | boolean
  | Uint8Array
  | ProtoIdentifier
  | ProtoAggregate
  | readonly ProtoConstant[];

export interface ProtoIdentifier {
  readonly identifier: string;
}

export interface ProtoAggregate {
  readonly entries: readonly ProtoAggregateEntry[];
}

export interface ProtoAggregateEntry {
  readonly name: string;
  readonly value: ProtoConstant;
}

export interface ProtoOption {
  readonly name: string;
  readonly value: ProtoConstant;
  readonly span: SourceSpan;
  readonly numericValueKind?: "integer" | "number";
  readonly numericValueSign?: "positive" | "negative";
  readonly stringValueBytes?: Uint8Array;
  readonly rawFeatureSet?: string;
  readonly rawOptionsBytes?: Uint8Array;
}

export interface ProtoImport {
  readonly path: string;
  readonly modifier: "normal" | "public" | "weak" | "option";
  readonly span: SourceSpan;
}

export interface ProtoFile {
  readonly sourceName: string;
  readonly syntax: SyntaxVersion;
  readonly edition?: number;
  readonly packageName?: string;
  readonly imports: readonly ProtoImport[];
  readonly options: readonly ProtoOption[];
  readonly declarations: readonly ProtoDeclaration[];
  readonly span: SourceSpan;
  /**
   * Set for a file made from a `FileDescriptorProto`. Another compiler has
   * checked it, and its options no longer have their source names.
   */
  readonly isFromDescriptor?: boolean;
}

export type ProtoDeclaration =
  | ProtoMessage
  | ProtoEnum
  | ProtoService
  | ProtoExtend;

export interface ProtoMessage {
  readonly kind: "message";
  readonly name: string;
  readonly visibility?: "local" | "export";
  readonly fields: readonly ProtoField[];
  readonly oneofs: readonly ProtoOneof[];
  readonly messages: readonly ProtoMessage[];
  readonly enums: readonly ProtoEnum[];
  readonly extends: readonly ProtoExtend[];
  readonly extensionRanges: readonly ExtensionRange[];
  readonly reservedRanges: readonly NumberRange[];
  readonly reservedNames: readonly string[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoField {
  readonly kind: "field";
  readonly name: string;
  readonly number: number;
  readonly type: string;
  readonly label: "optional" | "required" | "repeated";
  readonly labelSpecified: boolean;
  readonly mapKeyType?: string;
  readonly oneof?: string;
  readonly group?: ProtoMessage;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoOneof {
  readonly name: string;
  readonly fields: readonly ProtoField[];
  readonly options: readonly ProtoOption[];
  readonly synthetic: boolean;
  readonly span: SourceSpan;
}

export interface ProtoEnum {
  readonly kind: "enum";
  readonly name: string;
  readonly visibility?: "local" | "export";
  readonly values: readonly ProtoEnumValue[];
  readonly reservedRanges: readonly NumberRange[];
  readonly reservedNames: readonly string[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoEnumValue {
  readonly name: string;
  readonly number: number;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoService {
  readonly kind: "service";
  readonly name: string;
  readonly methods: readonly ProtoMethod[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoMethod {
  readonly name: string;
  readonly inputType: string;
  readonly outputType: string;
  readonly clientStreaming: boolean;
  readonly serverStreaming: boolean;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ProtoExtend {
  readonly kind: "extend";
  readonly extendee: string;
  readonly fields: readonly ProtoField[];
  readonly groups?: readonly ProtoMessage[];
  readonly span: SourceSpan;
}

export interface NumberRange {
  readonly start: number;
  readonly end: number;
  readonly span?: SourceSpan;
}

export interface ExtensionRange extends NumberRange {
  readonly verification: "declaration" | "unverified";
  readonly declarations: readonly ExtensionDeclaration[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ExtensionDeclaration {
  readonly number: number;
  readonly fullName: string;
  readonly type: string;
  readonly reserved: boolean;
  readonly repeated: boolean;
  readonly span?: SourceSpan;
}

export type ScalarType =
  | "double"
  | "float"
  | "int32"
  | "int64"
  | "uint32"
  | "uint64"
  | "sint32"
  | "sint64"
  | "fixed32"
  | "fixed64"
  | "sfixed32"
  | "sfixed64"
  | "bool"
  | "string"
  | "bytes";

export type FieldType = ScalarType | { readonly enum: string } | { readonly message: string };

export interface FieldDescriptor {
  readonly name: string;
  readonly propertyName: string;
  readonly jsonName: string;
  readonly number: number;
  readonly type: FieldType;
  readonly label: "optional" | "required" | "repeated";
  readonly presence: "implicit" | "explicit" | "required";
  readonly packed: boolean;
  readonly utf8Validation?: "verify" | "none";
  readonly oneof?: string;
  readonly oneofPropertyName?: string;
  readonly mapKeyType?: Exclude<ScalarType, "float" | "double" | "bytes">;
  readonly messageEncoding?: "length-delimited" | "delimited";
  readonly group?: boolean;
  readonly defaultValue?: ProtoConstant;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface EnumDescriptor {
  readonly fullName: string;
  readonly values: ReadonlyMap<string, number>;
  readonly options: readonly ProtoOption[];
  readonly valueOptions: ReadonlyMap<string, readonly ProtoOption[]>;
  readonly span: SourceSpan;
  readonly valueSpans: ReadonlyMap<string, SourceSpan>;
  readonly namesByNumber: ReadonlyMap<number, readonly string[]>;
  readonly jsonNameByNumber: ReadonlyMap<number, string>;
  readonly numberByJsonName: ReadonlyMap<string, number>;
  readonly allowAlias: boolean;
  readonly open: boolean;
}

export interface MessageDescriptor {
  readonly fullName: string;
  readonly fields: readonly FieldDescriptor[];
  readonly reservedNames?: readonly string[];
  readonly fieldsByName: ReadonlyMap<string, FieldDescriptor>;
  readonly fieldsByPropertyName: ReadonlyMap<string, FieldDescriptor>;
  readonly fieldsByNumber: ReadonlyMap<number, FieldDescriptor>;
  readonly oneofs: ReadonlyMap<string, readonly FieldDescriptor[]>;
  readonly oneofOptions: ReadonlyMap<string, readonly ProtoOption[]>;
  readonly oneofSpans: ReadonlyMap<string, SourceSpan>;
  readonly extensionRanges: readonly ExtensionRange[];
  readonly syntax: SyntaxVersion;
  readonly edition?: number;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ExtensionDescriptor<Extendee extends string = string, Value = unknown> {
  readonly fullName: string;
  readonly extendee: Extendee;
  readonly field: FieldDescriptor;
  readonly fileName: string;
  readonly __value?: Value;
}

export interface MethodDescriptor {
  readonly name: string;
  readonly inputType: string;
  readonly outputType: string;
  readonly clientStreaming: boolean;
  readonly serverStreaming: boolean;
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface ServiceDescriptor {
  readonly fullName: string;
  readonly methods: readonly MethodDescriptor[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
}

export interface FileDescriptor {
  readonly name: string;
  readonly packageName?: string;
  readonly syntax: SyntaxVersion;
  readonly edition?: number;
  readonly imports: readonly ProtoImport[];
  readonly options: readonly ProtoOption[];
  readonly span: SourceSpan;
  readonly messages: ReadonlyMap<string, MessageDescriptor>;
  readonly enums: ReadonlyMap<string, EnumDescriptor>;
  readonly services: ReadonlyMap<string, ServiceDescriptor>;
  readonly extensions: ReadonlyMap<string, ExtensionDescriptor>;
}

export interface SchemaDescriptor {
  readonly files: ReadonlyMap<string, FileDescriptor>;
  readonly messages: ReadonlyMap<string, MessageDescriptor>;
  readonly enums: ReadonlyMap<string, EnumDescriptor>;
  readonly services: ReadonlyMap<string, ServiceDescriptor>;
  readonly extensions: ReadonlyMap<string, ExtensionDescriptor>;
}
