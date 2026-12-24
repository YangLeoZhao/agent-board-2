// The status page (issue 19): one HTML file and one script, served as they are, to anyone
// who reaches the Worker. Neither holds data or a credential: every read and command goes
// through the owner's door (server/owner.ts), which signs the owner in. The policy lets the
// page run its own script and style, talk to its own origin, and nothing else. Its fonts
// (server/page/fonts.ts) are served here too, since the page loads nothing from another site.
// The owner's new page (server/page/board.html) is served beside it at /board, with its
// script inline: its policy names the hashes of its one script and one style.
import BOARD from "./page/board.html";
import { FONTS } from "./page/fonts.ts";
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

const BOARD_STYLE = /<style>([^<]*)<\/style>/.exec(BOARD)![1]!;
const BOARD_SCRIPT = /<script>([\s\S]*?)<\/script>/.exec(BOARD)![1]!;

const BOARD_POLICY = Promise.all([base64Sha256(BOARD_SCRIPT), base64Sha256(BOARD_STYLE)]).then(([script, style]) => [
  "default-src 'none'", `script-src 'sha256-${script}'`, "connect-src 'self'", "font-src 'self'", "img-src data:", `style-src 'sha256-${style}'`,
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
  if (path === "/board") {
    return new Response(BOARD, { headers: { ...COMMON, "content-type": "text/html; charset=utf-8", "content-security-policy": await BOARD_POLICY } });
  }
  if (path === "/page.js") return new Response(SCRIPT, { headers: { ...COMMON, "content-type": "text/javascript; charset=utf-8" } });
  if (Object.hasOwn(FONTS, path)) {
    const bytes = Uint8Array.from(atob(FONTS[path]!), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { ...COMMON, "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } });
  }
  return null;
}
