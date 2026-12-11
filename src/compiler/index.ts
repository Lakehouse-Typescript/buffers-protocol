export { ProtoDiagnostic } from "./diagnostic.js";
export type { DiagnosticCode, DiagnosticSeverity } from "./diagnostic.js";
export { ProtoLexer, tokenizeProto } from "./lexer.js";
export type { Token, TokenKind } from "./lexer.js";
export { ProtoParser, parseProto } from "./parser.js";
export { compileProtoFiles, compileProtoFilesWithDiagnostics, ProtoCompileError } from "./linker.js";
export type { ProtoCompileResult } from "./linker.js";
export { getWellKnownProtoSource, includeWellKnownImports, wellKnownProtoSources } from "./well-known.js";
