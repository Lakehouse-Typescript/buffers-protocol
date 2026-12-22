export const featureNames = new Map<number, string>([
  [1, "field_presence"], [2, "enum_type"], [3, "repeated_field_encoding"],
  [4, "utf8_validation"], [5, "message_encoding"], [6, "json_format"],
  [7, "enforce_naming_style"], [8, "default_symbol_visibility"], [9, "enforce_proto_limits"],
]);

export const featureValues = new Map<number, ReadonlyMap<number, string>>([
  [1, new Map([[1, "EXPLICIT"], [2, "IMPLICIT"], [3, "LEGACY_REQUIRED"]])],
  [2, new Map([[1, "OPEN"], [2, "CLOSED"]])],
  [3, new Map([[1, "PACKED"], [2, "EXPANDED"]])],
  [4, new Map([[2, "VERIFY"], [3, "NONE"]])],
  [5, new Map([[1, "LENGTH_PREFIXED"], [2, "DELIMITED"]])],
  [6, new Map([[1, "ALLOW"], [2, "LEGACY_BEST_EFFORT"]])],
  [7, new Map([[1, "STYLE2024"], [2, "STYLE_LEGACY"], [3, "STYLE2026"]])],
  [8, new Map([[1, "EXPORT_ALL"], [2, "EXPORT_TOP_LEVEL"], [3, "LOCAL_ALL"], [4, "STRICT"]])],
  [9, new Map([[1, "LEGACY_NO_EXPLICIT_LIMITS"], [2, "PROTO_LIMITS2026"]])],
]);

export const featureValuesByName = new Map(
  [...featureNames].map(([number, name]) => [name, featureValues.get(number)!] as const),
);
