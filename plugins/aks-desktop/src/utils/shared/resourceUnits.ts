// Copyright (c) Microsoft Corporation.
// Licensed under the Apache 2.0.

import { unparseRam } from '@kinvolk/headlamp-plugin/lib/lib/units';

/** Exact base-10 scaled integer representing `sign * digits * 10^scale`. */
export interface ExactQuantity {
  readonly sign: -1 | 0 | 1;
  readonly digits: string;
  readonly scale: number;
}

/** Exact zero quantity. */
export const ZERO_QUANTITY: ExactQuantity = { sign: 0, digits: '0', scale: 0 };

const CPU_FACTORS: Record<string, [decimalShift: number, binaryPower: number]> = {
  '': [3, 0],
  n: [-6, 0],
  u: [-3, 0],
  µ: [-3, 0],
  m: [0, 0],
  k: [6, 0],
  M: [9, 0],
  G: [12, 0],
  T: [15, 0],
  P: [18, 0],
  E: [21, 0],
  Ki: [3, 10],
  Mi: [3, 20],
  Gi: [3, 30],
  Ti: [3, 40],
  Pi: [3, 50],
  Ei: [3, 60],
};

const MEMORY_FACTORS: Record<string, [decimalShift: number, binaryPower: number]> = {
  '': [0, 0],
  m: [-3, 0],
  u: [-6, 0],
  n: [-9, 0],
  k: [3, 0],
  Ki: [0, 10],
  M: [6, 0],
  Mi: [0, 20],
  G: [9, 0],
  Gi: [0, 30],
  T: [12, 0],
  Ti: [0, 40],
  P: [15, 0],
  Pi: [0, 50],
  E: [18, 0],
  Ei: [0, 60],
};

const SCALAR_FACTORS: Record<string, [decimalShift: number, binaryPower: number]> = {
  '': [0, 0],
};

/** Parses a Kubernetes CPU quantity string into an exact millicore decimal. */
export function parseExactCpuMillicores(val: string): ExactQuantity {
  return parseExactQuantity(String(val), CPU_FACTORS);
}

/** Parses a Kubernetes memory quantity string into an exact byte decimal. */
export function parseExactMemoryBytes(val: string): ExactQuantity {
  return parseExactQuantity(String(val), MEMORY_FACTORS);
}

/**
 * Parses a Kubernetes CPU quantity string to millicores.
 * Preserves DecimalSI, BinarySI, fractional, and sub-millicore precision.
 *
 * @example parseCpuToMillicores("100m")  // 100
 * @example parseCpuToMillicores("1")     // 1000
 * @example parseCpuToMillicores("0.5")   // 500
 */
export function parseCpuToMillicores(val: string): number {
  return exactQuantityToNumber(parseExactCpuMillicores(val));
}

/**
 * Parses a Kubernetes memory quantity string to bytes.
 * Supports DecimalSI, BinarySI, fractional, exponent, and decimal-unit quantities.
 *
 * @example parseMemoryToBytes("128Mi")  // 134217728
 * @example parseMemoryToBytes("1Gi")    // 1073741824
 * @example parseMemoryToBytes("512Ki")  // 524288
 * @example parseMemoryToBytes("1000")   // 1000
 */
export function parseMemoryToBytes(val: string): number {
  return exactQuantityToNumber(parseExactMemoryBytes(val));
}

function normalizeExact(sign: -1 | 0 | 1, digits: string, scale: number): ExactQuantity {
  const trimmed = digits.replace(/^0+/, '');
  if (!trimmed || sign === 0) return ZERO_QUANTITY;
  let end = trimmed.length;
  while (end > 1 && trimmed[end - 1] === '0') end -= 1;
  return { sign, digits: trimmed.slice(0, end), scale: scale + (trimmed.length - end) };
}

function parseExactQuantity(
  input: string,
  factors: Record<string, [decimalShift: number, binaryPower: number]>
): ExactQuantity {
  const value = input.trim();
  if (!value || value.length > 1000) return ZERO_QUANTITY;
  const match =
    /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))([eE][+-]?\d+)?(Ki|Mi|Gi|Ti|Pi|Ei|n|u|µ|m|k|M|G|T|P|E)?$/.exec(
      value
    );
  if (!match) return ZERO_QUANTITY;
  const [, sign, whole = '0', fractionAfterWhole, fractionOnly, exponentText, unit = ''] = match;
  if (exponentText && unit) return ZERO_QUANTITY;
  const fraction = fractionOnly ?? fractionAfterWhole ?? '';
  const exponent = Number(exponentText?.slice(1) ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) return ZERO_QUANTITY;
  const factor = factors[unit];
  if (!factor) return ZERO_QUANTITY;
  const [decimalShift, binaryPower] = factor;
  let digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '');
  if (digits === '0') return ZERO_QUANTITY;
  for (let power = 0; power < binaryPower; power += 1) digits = doubleInteger(digits);
  return normalizeExact(sign === '-' ? -1 : 1, digits, exponent - fraction.length + decimalShift);
}

function compareUnsigned(a: string, b: string): -1 | 0 | 1 {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function addUnsigned(a: string, b: string): string {
  let carry = 0;
  let output = '';
  let i = a.length - 1;
  let j = b.length - 1;
  while (i >= 0 || j >= 0 || carry > 0) {
    const sum = (i >= 0 ? Number(a[i]) : 0) + (j >= 0 ? Number(b[j]) : 0) + carry;
    output = `${sum % 10}${output}`;
    carry = Math.floor(sum / 10);
    i -= 1;
    j -= 1;
  }
  return output;
}

function subtractUnsigned(larger: string, smaller: string): string {
  let borrow = 0;
  let output = '';
  let i = larger.length - 1;
  let j = smaller.length - 1;
  while (i >= 0) {
    let diff = Number(larger[i]) - (j >= 0 ? Number(smaller[j]) : 0) - borrow;
    if (diff < 0) {
      diff += 10;
      borrow = 1;
    } else {
      borrow = 0;
    }
    output = `${diff}${output}`;
    i -= 1;
    j -= 1;
  }
  return output;
}

function multiplyUnsigned(a: string, b: string): string {
  const result = new Array<number>(a.length + b.length).fill(0);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const digitA = Number(a[i]);
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const sum = digitA * Number(b[j]) + result[i + j + 1];
      result[i + j + 1] = sum % 10;
      result[i + j] += Math.floor(sum / 10);
    }
  }
  return result.join('').replace(/^0+(?=\d)/, '');
}

/** Returns the exact sum of two quantities. */
export function addExactQuantities(a: ExactQuantity, b: ExactQuantity): ExactQuantity {
  if (a.sign === 0) return b;
  if (b.sign === 0) return a;
  const scale = Math.min(a.scale, b.scale);
  const scaledA = `${a.digits}${'0'.repeat(a.scale - scale)}`;
  const scaledB = `${b.digits}${'0'.repeat(b.scale - scale)}`;
  if (a.sign === b.sign) {
    return normalizeExact(a.sign, addUnsigned(scaledA, scaledB), scale);
  }
  const cmp = compareUnsigned(scaledA, scaledB);
  if (cmp === 0) return ZERO_QUANTITY;
  return cmp > 0
    ? normalizeExact(a.sign, subtractUnsigned(scaledA, scaledB), scale)
    : normalizeExact(b.sign, subtractUnsigned(scaledB, scaledA), scale);
}

/** Returns the exact difference `a - b`. */
export function subtractExactQuantities(a: ExactQuantity, b: ExactQuantity): ExactQuantity {
  if (b.sign === 0) return a;
  return addExactQuantities(a, { ...b, sign: b.sign === 1 ? -1 : 1 });
}

/** Multiplies an exact quantity by a finite numeric factor (such as replica count). */
export function multiplyExactQuantity(a: ExactQuantity, factor: number): ExactQuantity {
  if (a.sign === 0 || !Number.isFinite(factor) || factor === 0) return ZERO_QUANTITY;
  const b = parseExactQuantity(String(factor), SCALAR_FACTORS);
  if (b.sign === 0) return ZERO_QUANTITY;
  return normalizeExact(
    (a.sign * b.sign) as -1 | 1,
    multiplyUnsigned(a.digits, b.digits),
    a.scale + b.scale
  );
}

/** Compares two exact quantities, returning -1, 0, or 1. */
export function compareExactQuantities(a: ExactQuantity, b: ExactQuantity): -1 | 0 | 1 {
  return subtractExactQuantities(a, b).sign;
}

/** Converts an exact quantity to a finite JS number (falling back to 0 on overflow). */
export function exactQuantityToNumber(quantity: ExactQuantity): number {
  if (quantity.sign === 0) return 0;
  let decimal: string;
  if (quantity.scale >= 0) {
    decimal = `${quantity.digits}${'0'.repeat(quantity.scale)}`;
  } else {
    const point = quantity.digits.length + quantity.scale;
    decimal =
      point > 0
        ? `${quantity.digits.slice(0, point)}.${quantity.digits.slice(point)}`
        : `0.${'0'.repeat(-point)}${quantity.digits}`;
  }
  const result = Number(`${quantity.sign < 0 ? '-' : ''}${decimal}`);
  return Number.isFinite(result) ? result : 0;
}

function doubleInteger(input: string): string {
  let carry = 0;
  let output = '';
  for (let index = input.length - 1; index >= 0; index -= 1) {
    const value = Number(input[index]) * 2 + carry;
    output = `${value % 10}${output}`;
    carry = Math.floor(value / 10);
  }
  return `${carry || ''}${output}`.replace(/^0+(?=\d)/, '');
}

/**
 * Formats bytes as a human-readable memory string using binary suffixes.
 */
export function formatMemory(bytes: number): string {
  const { value, unit } = unparseRam(bytes);
  return `${value}${unit}`;
}

/**
 * Formats millicores as a human-readable CPU string.
 *
 * Values < 1000m use millicore notation (e.g. "500m").
 * Values >= 1000m use core notation with precision derived from millicores:
 *   divisible by 1000 → integer cores ("2"), by 100 → one decimal ("1.5"),
 *   by 10 → two decimals ("1.25"), otherwise falls back to millicores ("1234m").
 */
export function formatCpu(millicores: number): string {
  if (millicores < 1000) {
    return `${millicores}m`;
  }
  if (millicores % 1000 === 0) {
    return `${millicores / 1000}`;
  }
  if (millicores % 100 === 0) {
    return (millicores / 1000).toFixed(1);
  }
  if (millicores % 10 === 0) {
    return (millicores / 1000).toFixed(2);
  }
  return `${millicores}m`;
}
