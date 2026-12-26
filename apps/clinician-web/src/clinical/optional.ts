/** Drops one optional key, so a cleared field leaves no `undefined` behind in the canonical content. */
export function without<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _, ...rest } = value;
  return rest;
}

/** Sets or clears one optional key. */
export function put<T extends object, K extends keyof T>(value: T, key: K, next: T[K] | undefined | ""): T {
  return next === undefined || next === "" ? (without(value, key) as T) : { ...value, [key]: next };
}
