// The status page (issue 19): one HTML file and one script, served as they are, to anyone
// who reaches the Worker. Neither holds data or a credential: every read and command goes
// through the owner's door (server/owner.ts), which signs the owner in. The policy lets the
// page run its own script and style, talk to its own origin, and nothing else.
import HTML from "./page/index.html";
import SCRIPT from "./page/page.js";

const STYLE = /<style>([^<]*)<\/style>/.exec(HTML)![1]!;

async function base64Sha256(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...digest));
}

const POLICY = base64Sha256(STYLE).then((style) => [
  "default-src 'none'", "script-src 'self'", "connect-src 'self'", `style-src 'sha256-${style}'`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'", "require-trusted-types-for 'script'",
].join("; "));

const COMMON = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };

// The page's answer to a request, or null if the request is not for the page.
export async function page(req: Request): Promise<Response | null> {
  if (req.method !== "GET") return null;
  const path = new URL(req.url).pathname;
  if (path === "/") {
    return new Response(HTML, { headers: { ...COMMON, "content-type": "text/html; charset=utf-8", "content-security-policy": await POLICY } });
  }
  if (path === "/page.js") return new Response(SCRIPT, { headers: { ...COMMON, "content-type": "text/javascript; charset=utf-8" } });
  return null;
}
