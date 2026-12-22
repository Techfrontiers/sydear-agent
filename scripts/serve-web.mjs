import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json" };

// Allowlist only: the web shell, its modules and bundled skill definitions.
// Everything else in the repo (.env, .git, tests, channels, docs) is 404.
export function isWebPath(pathname) {
  let path;
  try { path = decodeURIComponent(pathname); } catch { return false; }
  if (path === "/") path = "/index.html";
  if (path.includes("\\") || path.split("/").some(part => part.startsWith("."))) return false;
  return path === "/index.html" || path === "/manifest.webmanifest" ||
    /^\/src\/[a-z0-9-]+\.js$/.test(path) ||
    path === "/src/vendor/sweetalert2.all.min.js" ||
    /^\/skills\/[a-z0-9-]+\/skill\.json$/.test(path);
}

export function createWebServer(root = process.cwd()) {
  return createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if ((req.method !== "GET" && req.method !== "HEAD") || !isWebPath(url.pathname)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
    const rel = url.pathname === "/" ? "index.html" : normalize(url.pathname.slice(1));
    try {
      const body = await readFile(join(root, rel));
      res.writeHead(200, { "Content-Type": TYPES[extname(rel)] || "application/octet-stream",
        "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : "ไม่พบไฟล์");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8080);
  createWebServer().listen(port, "127.0.0.1", () =>
    console.log(`SYDEAR Agent web: http://127.0.0.1:${port}`));
}
