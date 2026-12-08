// TLA+ functions as records, shared by core/lease.ts and core/queue.ts.

export type Fn<K extends string, V> = Readonly<Record<K, V>>;

// f[k], for k in DOMAIN f
export function at<V>(f: Fn<string, V>, k: string): V {
  const v = f[k];
  if (v === undefined) throw new Error(`${k} is not in the domain`);
  return v;
}

// [f EXCEPT ![k] = v]
export function except<V>(f: Fn<string, V>, k: string, v: V): Fn<string, V> {
  at(f, k);
  return { ...f, [k]: v };
}
