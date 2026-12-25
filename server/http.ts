// What both doors share: reading a JSON body, checking its shape, and answering.
// A shape is the types the event needs, nothing more: whether a command is taken is
// `step`'s to say.

export const MAX_BODY = 1 << 20; // characters

// Every JSON answer, whatever its status: never stored, and read as JSON only.
export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });

export const noContent = (): Response => new Response(null, { status: 204 });

// The request's Idempotency-Key, or the 400 that refuses it.
export function idempotencyKey(req: Request): string | Response {
  const key = req.headers.get("idempotency-key");
  return key === null || !/^[\x21-\x7e]{1,200}$/.test(key) ? json(400, { error: "Idempotency-Key: 1 to 200 printable characters" }) : key;
}

// The 409 for a key whose first request was another: another kind of event, another target or another body.
export const keyUsed = (): Response =>
  json(409, { error: "this Idempotency-Key was used for another request: nothing was done; send this one with a new key" });

// The 400 that refuses a content type other than JSON, or null.
export const jsonType = (req: Request): Response | null =>
  /^application\/json\s*(;|$)/i.test(req.headers.get("content-type") ?? "") ? null : json(400, { error: "content-type: application/json" });

// The body as a JSON object, or the answer that refuses it.
export async function objectBody(req: Request): Promise<Record<string, unknown> | Response> {
  const raw = await req.text();
  if (raw.length > MAX_BODY) return json(413, { error: "body too large" });
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return json(400, { error: "body is not JSON" });
  }
  return isObject(v) ? v : json(400, { error: "body is not an object" });
}

export type Check = (v: unknown) => boolean;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const text: Check = (v) => typeof v === "string";
export const flag: Check = (v) => typeof v === "boolean";
export const count: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
export const positive: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 1;
export const maybe = (c: Check): Check => (v) => v === null || c(v);
export const oneOf = (values: readonly string[]): Check => (v) => typeof v === "string" && values.includes(v);
export const list = (c: Check): Check => (v) => Array.isArray(v) && v.every(c);

// An object with exactly these keys, each of its kind. An optional key may be left out.
export const shaped = (spec: Record<string, Check>, optional: readonly string[] = []): Check => (v) =>
  isObject(v) &&
  Object.keys(v).every((k) => Object.hasOwn(spec, k)) &&
  Object.entries(spec).every(([k, c]) => (Object.hasOwn(v, k) ? c(v[k]) : optional.includes(k)));

// A path's id segment: a positive integer, written plainly.
export const idOf = (segment: string | undefined): number | null =>
  segment !== undefined && /^[1-9][0-9]{0,14}$/.test(segment) ? Number(segment) : null;
