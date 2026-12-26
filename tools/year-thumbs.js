#!/usr/bin/env node
// The picture shown when a yearly page is shared: takes the group photo at the top of each site/year2025/
// with Chrome and writes it over site/og/year2025.jpg (1200x630), where build-site.js has put the common og.jpg.
// Run after build-site.js. A year that can't be taken keeps the common picture; it never fails the build.
// Chrome: $CHROME, or the one of GitHub's runners, or the Mac app.
const fs = require("fs"), path = require("path"), os = require("os"), http = require("http");
const { spawn } = require("child_process");
const SITE = path.resolve(process.argv[2] || path.join(__dirname, "..", "site"));
const CHROME = [process.env.CHROME, "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(p => p && fs.existsSync(p));
const TYPES = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const wait = ms => new Promise(ok => setTimeout(ok, ms));
// Only the photo, the year and the page's title (シザキカノトの2025年), filling the picture.
const CSS = `.stage{height:630px!important}.years a,.themesw,.godown,#cap{display:none!important}
.stage.bare h1{top:50%;transform:translateY(-44%)}
.years::before{content:TITLE;font:800 40px/1 var(--f-mincho);letter-spacing:.04em;padding:22px 0 0 10px}`;

function serve() {
  const server = http.createServer((req, res) => {
    let f = path.join(SITE, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (f.endsWith(path.sep)) f = path.join(f, "index.html");
    if (!f.startsWith(SITE + path.sep) || !fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise(ok => server.listen(0, "127.0.0.1", () => ok(server)));
}

async function take(cdp, url, file) {
  await cdp("Page.navigate", { url });
  const until = Date.now() + 40000;
  const ready = `(async () => { if (document.querySelector(".stage.bare")) { await document.fonts.ready; return 1; } const i = [...document.querySelectorAll(".fig img")]; if (!i.length || !i.every(x => x.complete && x.naturalWidth)) return 0; await document.fonts.ready; return i.length; })()`;
  let n = 0;
  while (!n && Date.now() < until) { await wait(500); n = (await cdp("Runtime.evaluate", { expression: ready, awaitPromise: true, returnByValue: true })).result?.value || 0; }
  if (!n) throw new Error("集合写真が出ませんでした");
  await wait(500);
  const { data } = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 86 });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  return n;
}

async function main() {
  const years = fs.readdirSync(SITE).filter(d => /^year\d{4}$/.test(d)).sort();
  if (!CHROME) { console.log("Chromeがないので、年ごとのサムネは共通の画像のままにします"); return; }
  const server = await serve(), profile = fs.mkdtempSync(path.join(os.tmpdir(), "year-thumbs-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--window-size=1200,630",
    ...(process.env.CI ? ["--no-sandbox"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  try {
    const port = await new Promise((ok, no) => {
      let err = ""; const t = setTimeout(() => no(new Error("Chromeが起動しませんでした")), 20000);
      chrome.on("error", no);
      chrome.stderr.on("data", d => { err += d; const m = err.match(/DevTools listening on ws:\/\/[^:]+:(\d+)/); if (m) { clearTimeout(t); ok(m[1]); } });
    });
    const tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === "page");
    const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map();
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    ws.onmessage = e => { const m = JSON.parse(e.data), w = waiting.get(m.id); if (w) { waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); } };
    let id = 0;
    const cdp = (method, params = {}) => new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params })); });
    await cdp("Page.enable");
    await cdp("Emulation.setDeviceMetricsOverride", { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false });
    await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: "light" }] });
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: `document.addEventListener("DOMContentLoaded", () => { const s = document.createElement("style"); s.textContent = ${JSON.stringify(CSS)}.replace("TITLE", JSON.stringify(document.title)); document.head.append(s); });` });
    for (const y of years) {
      try { console.log(`${y}のサムネ: ${await take(cdp, `http://127.0.0.1:${server.address().port}/${y}/`, path.join(SITE, "og", `${y}.jpg`))}人`); }
      catch (e) { console.log(`${y}のサムネは共通の画像のままにします (${e.message})`); }
    }
    ws.close();
  } finally {
    const gone = new Promise(ok => chrome.once("exit", ok));
    if (chrome.kill()) await Promise.race([gone, wait(5000)]);
    server.close();
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}   // Chrome may still be writing there
  }
}
main().catch(e => console.log(`年ごとのサムネを作れませんでした (${e.message})。共通の画像のままにします。`)).then(() => process.exit(0));
