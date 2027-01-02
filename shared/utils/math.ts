/**
 * Canonical numeric precision, step quantization, and deterministic PRNG utilities
 * shared across risk math, exchange clients, market data, and strategy lab engines.
 */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function roundTo(value: number, decimals: number = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

/**
 * Determines exact decimal places required to represent a positive exchange step size
 * (handles decimal strings like 0.25 -> 2 and scientific notation like 1e-5 -> 5).
 */
export function getStepDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0) return 0;
  const s = step.toString();
  if (s.includes('e-')) {
    const [, exp] = s.split('e-');
    return Number(exp);
  }
  const dot = s.indexOf('.');
  return dot === -1 ? 0 : s.length - dot - 1;
}

/**
 * Rounds a number to the nearest multiple of `step` without floating-point drift.
 */
export function roundToStep(value: number, step: number): number {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = getStepDecimals(step);
  const rounded = Math.round(value / step) * step;
  return Number(rounded.toFixed(decimals));
}

/**
 * Floors a number to the nearest multiple of `step` using a small epsilon to prevent
 * binary floating-point under-flooring (e.g. 0.3 / 0.1 = 2.9999999999999996).
 */
export function floorToStep(value: number, step: number): number {
  if (!Number.isFinite(value)) return 0;
  if (!Number.isFinite(step) || step <= 0) return value;
  const decimals = getStepDecimals(step);
  const epsilon = 1e-12;
  const floored = Math.floor(value / step + epsilon) * step;
  return Number(floored.toFixed(decimals));
}

/**
 * Deterministic 32-bit PRNG (Mulberry32) used for reproducible synthetic datasets
 * and fallback market simulations.
 */
export function createSeededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
