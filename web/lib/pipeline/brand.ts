/**
 * Turbopack loads `instrumentation.ts` in its own module layer, so the scheduler started at boot can hold a second
 * copy of a module. An error thrown by one copy then fails `instanceof` against the class from the other copy, and a
 * safe 4xx turns into a generic 5xx. Error classes that cross that boundary mark their instances with a registry-wide
 * symbol and check that mark instead of the prototype chain.
 */
export function markBrand(target: object, brand: symbol): void {
  Object.defineProperty(target, brand, { value: true });
}

export function hasBrand(value: unknown, brand: symbol): boolean {
  return typeof value === "object" && value !== null && (value as { [key: symbol]: unknown })[brand] === true;
}
