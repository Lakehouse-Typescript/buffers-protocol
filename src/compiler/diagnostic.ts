import type { SourceLocation, SourceSpan } from "../schema.js";

export type DiagnosticCode =
  | "invalid-character"
  | "unterminated-comment"
  | "unterminated-string"
  | "invalid-escape"
  | "unexpected-token"
  | "invalid-syntax"
  | "invalid-declaration"
  | "invalid-field-number"
  | "duplicate-symbol"
  | "unresolved-type"
  | "invalid-option"
  | "invalid-edition";

export type DiagnosticSeverity = "error" | "warning";

export class ProtoDiagnostic extends Error {
  readonly name = "ProtoDiagnostic";

  constructor(
    readonly code: DiagnosticCode,
    message: string,
    readonly location: SourceLocation,
    readonly severity: DiagnosticSeverity = "error",
  ) {
    super(`${location.source}:${location.line}:${location.column}: ${message}`);
  }
}

export function spanFrom(
  start: SourceLocation,
  end: SourceLocation,
  documentation: Pick<SourceSpan, "leadingComments" | "trailingComments" | "leadingDetachedComments"> = {},
): SourceSpan {
  return { start, end, ...documentation };
}

/** Match ProtoDiagnostic and optionally narrow its code. */
export function isProtoDiagnostic<
  Value extends ProtoDiagnostic["code"],
>(
  error: unknown, code: Value, ...others: Value[]
): error is ProtoDiagnostic & { readonly code: Value };
export function isProtoDiagnostic(
  error: unknown, ...codes: ProtoDiagnostic["code"][]
): error is ProtoDiagnostic;
export function isProtoDiagnostic(
  error: unknown, ...codes: ProtoDiagnostic["code"][]
): error is ProtoDiagnostic {
  return error instanceof ProtoDiagnostic &&
    (codes.length === 0 || codes.includes(error.code));
}
