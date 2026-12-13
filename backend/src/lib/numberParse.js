"use strict";

/**
 * Parse a finite number from a numeric value or non-empty numeric string.
 * Rejects null, undefined, booleans, empty/whitespace strings, NaN, and Infinity
 * (preventing JS `Number(null) === 0` / `Number("") === 0` coercion bugs).
 */
function toFiniteNumberOrNull(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  if (value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

module.exports = { toFiniteNumberOrNull };
