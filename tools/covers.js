#!/usr/bin/env node
// The small pictures of the sessions that fan out around a character on the yearly pages. build-site.js lists the
// カバー画像 of the 卓報告 that characters played in .covers/list.json ({name: Notion's URL, which expires in an
// hour}); this makes .covers/<name>.webp (420px wide) for those not made yet and copies all of them to site/cover/.
// .covers is kept between builds (actions/cache), so only new pictures are downloaded. It never fails the build:
// the page shows the scenario's name where there is no picture.
const fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, ".."), KEEP = path.join(ROOT, ".covers"), OUT = path.join(ROOT, "site", "cover");
async function main() {
  const sharp = require(require.resolve("sharp", { paths: [process.cwd(), ROOT] }));
  const list = Object.entries(JSON.parse(fs.readFileSync(path.join(KEEP, "list.json"), "utf8"))).filter(([name]) => /^[0-9a-f]+$/.test(name));
  fs.rmSync(path.join(KEEP, "list.json"));   // the URLs are not to be kept
  fs.mkdirSync(OUT, { recursive: true });
  const todo = list.filter(([name]) => !fs.existsSync(path.join(KEEP, name + ".webp")));
  let made = 0, bad = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let x; (x = todo.pop());) {
      try {
        const r = await fetch(x[1], { signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error(r.status);
        const out = await sharp(Buffer.from(await r.arrayBuffer())).resize(420, 420, { fit: "inside", withoutEnlargement: true }).webp({ quality: 74 }).toBuffer();
        fs.writeFileSync(path.join(KEEP, x[0] + ".webp"), out); made++;
      } catch { bad++; }
    }
  }));
  let size = 0;
  const used = new Set(list.map(([name]) => name + ".webp"));
  for (const f of fs.readdirSync(KEEP).filter(f => f.endsWith(".webp"))) {
    if (!used.has(f)) { fs.rmSync(path.join(KEEP, f)); continue; }
    fs.copyFileSync(path.join(KEEP, f), path.join(OUT, f)); size += fs.statSync(path.join(KEEP, f)).size;
  }
  console.log(`卓のカバー画像 ${list.length}枚（新しく ${made}枚・作れなかった ${bad}枚・計${Math.round(size / 1024)}KB）`);
}
main().catch(e => console.log(`卓のカバー画像を用意できませんでした (${e.message})`));
