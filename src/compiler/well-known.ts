import type { ProtoFile } from "../schema.js";
import { parseProto } from "./parser.js";
import { standardProtoSources } from "./standard-protos.js";

export const wellKnownProtoSources = standardProtoSources;

export function includeWellKnownImports(files: readonly ProtoFile[]): readonly ProtoFile[] {
  const included = new Set(files.map((file) => normalize(file.sourceName)));
  const result = [...files];
  const pending = [...files];
  while (pending.length > 0) {
    const file = pending.pop()!;
    for (const imported of file.imports) {
      const path = normalize(imported.path);
      if (included.has(path)) continue;
      const source = wellKnownProtoSources.get(path);
      if (source === undefined) continue;
      const parsed = parseProto(source, path);
      included.add(path);
      result.push(parsed);
      pending.push(parsed);
    }
  }
  return result;
}

export function getWellKnownProtoSource(path: string): string | undefined {
  return wellKnownProtoSources.get(normalize(path));
}

function normalize(path: string): string {
  const parts: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}
