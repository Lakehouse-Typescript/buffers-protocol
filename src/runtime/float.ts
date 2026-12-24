const maxFloat = 3.4028234663852886e38;

/**
 * The number with the fewest digits, but at least six, that is still the same
 * 32-bit float. Google's runtimes print floats in the same way. The result
 * stays in the range of a float, because other parsers reject more.
 */
export function shortestFloat(value: number): number {
  if (Number.isInteger(value) && Math.abs(value) <= 0x100_0000) return value;
  for (let digits = 6; digits < 9; digits++) {
    const candidate = Number(value.toPrecision(digits));
    if (Math.fround(candidate) === value && Math.abs(candidate) <= maxFloat) return candidate;
  }
  return value === maxFloat || value === -maxFloat ? value : Number(value.toPrecision(9));
}
