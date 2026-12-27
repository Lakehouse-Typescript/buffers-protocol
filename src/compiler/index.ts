export { ProtoDiagnostic } from "./diagnostic.js";
export type { DiagnosticCode, DiagnosticSeverity } from "./diagnostic.js";
export { ProtoLexer, tokenizeProto } from "./lexer.js";
export type { Token, TokenKind } from "./lexer.js";
export { ProtoParser, parseProto, tryParseProto, type ProtoParseOutcome } from "./parser.js";
export { compileProtoFiles, compileProtoFilesWithDiagnostics, tryCompileProtoFiles, ProtoCompileError } from "./linker.js";
export type { ProtoCompileResult, ProtoCompileOutcome } from "./linker.js";
export { getWellKnownProtoSource, includeWellKnownImports, wellKnownProtoSources } from "./well-known.js";
