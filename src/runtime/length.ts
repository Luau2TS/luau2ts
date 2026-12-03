import { getMetamethod } from './metatable.js';

export function lualen(value: unknown): number {
  if (typeof value === 'string') {
    return new TextEncoder().encode(value).length;
  }
  if (value && typeof value === 'object') {
    const mm = getMetamethod(value, '__len');
    if (typeof mm === 'function') {
      return Number((mm as (v: unknown) => unknown)(value));
    }
    if (Array.isArray(value)) {
      let n = value.length;
      while (n > 0 && (value[n - 1] === undefined || value[n - 1] === null)) n -= 1;
      return n;
    }
    // For string-keyed plain objects (used to represent string-keyed Lua
    // tables), Lua's # returns 0. Same here.
    return 0;
  }
  throw new TypeError(`attempt to get length of a ${typeof value} value`);
}
