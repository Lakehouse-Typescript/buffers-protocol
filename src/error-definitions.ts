export class PluginWireError extends Error {
  readonly name = 'PluginWireError';
}

export class WireFormatError extends Error {
  readonly name = 'WireFormatError';
  /** Nested message fields traversed before a binary decode failed, outermost first. */
  readonly fieldPath: string[] = [];
}
