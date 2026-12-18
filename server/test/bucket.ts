// An object bucket in memory, for tests: R2 as the export sees it, every write recorded, and a
// write that can be made to fail, as a restart in the middle of an export would leave it.
import type { ObjectBucket } from "../export.ts";

export class MemoryBucket implements ObjectBucket {
  readonly objects = new Map<string, string>();
  readonly puts: string[] = [];
  readonly deletes: string[] = [];
  failAfter = Infinity; // writes (puts and deletes) allowed before every next one throws

  private write(key: string): void {
    if (this.puts.length + this.deletes.length >= this.failAfter) throw new Error(`write of ${key} cut short`);
  }
  async get(key: string): Promise<string | null> {
    return this.objects.get(key) ?? null;
  }
  async put(key: string, body: string): Promise<void> {
    this.write(key);
    this.puts.push(key);
    this.objects.set(key, body);
  }
  async delete(key: string): Promise<void> {
    this.write(key);
    this.deletes.push(key);
    this.objects.delete(key);
  }
  async list(prefix: string): Promise<readonly string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  copy(): MemoryBucket {
    const b = new MemoryBucket();
    for (const [k, v] of this.objects) b.objects.set(k, v);
    return b;
  }
}
