import * as Schema from "effect/Schema";

/**
 * Measurements are stored once, in canonical UCUM units at full precision, and converted only for
 * entry and display. Converting never rounds what is stored; display rounds.
 */
export const UNIT_SYSTEMS = ["metric", "us-customary"] as const;
export const UnitSystem = Schema.Literals(UNIT_SYSTEMS);
export type UnitSystem = typeof UnitSystem.Type;

interface Conversion {
  /** The US customary UCUM unit. */
  readonly unit: string;
  readonly fromCanonical: (value: number) => number;
  readonly toCanonical: (value: number) => number;
}

const POUND_KG = 0.45359237;
const INCH_CM = 2.54;

/** Canonical (metric) UCUM unit → its US customary counterpart. Units missing here display as stored. */
const US_CUSTOMARY: Readonly<Record<string, Conversion>> = {
  Cel: { unit: "[degF]", fromCanonical: (c) => (c * 9) / 5 + 32, toCanonical: (f) => ((f - 32) * 5) / 9 },
  cm: { unit: "[in_i]", fromCanonical: (cm) => cm / INCH_CM, toCanonical: (inches) => inches * INCH_CM },
  kg: { unit: "[lb_av]", fromCanonical: (kg) => kg / POUND_KG, toCanonical: (lb) => lb * POUND_KG },
};

/** Human-readable symbols for UCUM units. */
export const UNIT_SYMBOLS: Readonly<Record<string, string>> = {
  Cel: "°C",
  "[degF]": "°F",
  cm: "cm",
  "[in_i]": "in",
  kg: "kg",
  "[lb_av]": "lb",
  "mm[Hg]": "mmHg",
  "/min": "/min",
  "%": "%",
  "kg/m2": "kg/m²",
  ug: "µg",
  "[iU]": "IU",
  "{tablet}": "tablet",
  "{capsule}": "capsule",
  "{puff}": "puff",
  "{drop}": "drop",
  "{patch}": "patch",
  "{application}": "application",
  "10*3/uL": "×10³/µL",
  "10*6/uL": "×10⁶/µL",
  "mL/min/{1.73_m2}": "mL/min/1.73m²",
  "{INR}": "INR",
  "1": "",
};

const own = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined;

export const unitSymbol = (ucum: string): string => own(UNIT_SYMBOLS, ucum) ?? ucum;

/** The unit a canonical measurement displays in for a unit system. */
export const displayUnit = (canonicalUnit: string, system: UnitSystem): string =>
  system === "us-customary" ? (own(US_CUSTOMARY, canonicalUnit)?.unit ?? canonicalUnit) : canonicalUnit;

/** A canonical measurement converted for display in `system`, unrounded. */
export function toDisplay(value: number, canonicalUnit: string, system: UnitSystem): { value: number; unit: string } {
  const c = system === "us-customary" ? own(US_CUSTOMARY, canonicalUnit) : undefined;
  return c ? { value: c.fromCanonical(value), unit: c.unit } : { value, unit: canonicalUnit };
}

/** A value entered in `system`'s unit for a canonical measurement, converted back to the canonical unit. */
export function fromDisplay(value: number, canonicalUnit: string, system: UnitSystem): number {
  const c = system === "us-customary" ? own(US_CUSTOMARY, canonicalUnit) : undefined;
  return c ? c.toCanonical(value) : value;
}

/** Rounds for display without trailing zeros: 98.60 → "98.6", 70.0 → "70". */
export function roundForDisplay(value: number, digits = 1): string {
  const factor = 10 ** digits;
  return String(Math.round(value * factor) / factor);
}

/** A canonical measurement as text in `system`, e.g. `98.6 °F`. */
export function formatMeasurement(value: number, canonicalUnit: string, system: UnitSystem, digits = 1): string {
  const shown = toDisplay(value, canonicalUnit, system);
  const symbol = unitSymbol(shown.unit);
  if (symbol === "") return roundForDisplay(shown.value, digits);
  return symbol === "%"
    ? `${roundForDisplay(shown.value, digits)}%`
    : `${roundForDisplay(shown.value, digits)} ${symbol}`;
}
