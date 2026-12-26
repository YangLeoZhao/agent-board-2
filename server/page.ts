// The owner's pages (issue 19): HTML, a script and fonts, served as they are, to anyone who reaches
// the Worker. None holds data or a credential: every read and command goes through the owner's door
// (server/owner.ts), which signs the owner in. Its fonts (server/page/fonts.ts) are served here too,
// since a page loads nothing from another site.
// - `/` is the front page (server/page/board.html): what each runner did in the last 24 hours, the
//   merges per hour, and the factory's health. Its one command pauses or unpauses a runner
//   (PUT /runners/<id>). Its script is inline: its policy names the hashes of its one script and one style.
// - `/settings` is the same document, which draws the settings page at that path: the same status line
//   and "Needs you", then the owner's two switches, the reviews a change needs and the doctor's door
//   (POST /factory/seats and /factory/door), and the limits the factory runs with. One document, so one policy.
// - `/work` is the old page (server/page/index.html, with /page.js): the tickets, and the only buttons
//   to approve, stop, halt, resume and acknowledge, until the front page's "Needs you" holds them.
//   Its policy lets it run its own script and style, talk to its own origin, and nothing else.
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
  if (path === "/work") {
    return new Response(HTML, { headers: { ...COMMON, "content-type": "text/html; charset=utf-8", "content-security-policy": await POLICY } });
  }
  if (path === "/" || path === "/settings") {
    return new Response(BOARD, { headers: { ...COMMON, "content-type": "text/html; charset=utf-8", "content-security-policy": await BOARD_POLICY } });
  }
  if (path === "/page.js") return new Response(SCRIPT, { headers: { ...COMMON, "content-type": "text/javascript; charset=utf-8" } });
  if (Object.hasOwn(FONTS, path)) {
    const bytes = Uint8Array.from(atob(FONTS[path]!), (c) => c.charCodeAt(0));
    return new Response(bytes, { headers: { ...COMMON, "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" } });
  }
  return null;
}
