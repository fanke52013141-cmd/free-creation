/**
 * Roll back only fields owned by an optimistic binding change. A different owner of a
 * binding/result wins; never put an entire old canvas snapshot over later edits.
 */
export function rollbackOwnedBinding<T extends {props:object;meta:object}>(before:T,applied:T,current:T):T|null {
  const restored = {...current}
  for (const name of ['props','meta'] as const) {
    const original = before[name] as Record<string,unknown>, next = applied[name] as Record<string,unknown>
    const latest = current[name] as Record<string,unknown>, result = {...latest}
    for (const key of new Set([...Object.keys(original),...Object.keys(next)])) {
      if (Object.hasOwn(original,key)===Object.hasOwn(next,key) && Object.is(original[key],next[key])) continue
      if (Object.hasOwn(latest,key)!==Object.hasOwn(next,key) || !Object.is(latest[key],next[key])) return null
      if (Object.hasOwn(original,key)) result[key]=original[key]; else delete result[key]
    }
    restored[name]=result as T[typeof name]
  }
  return restored
}
