#!/usr/bin/env node
// Builds the GitHub Pages site: reads every sheet in the Notion database and writes
// site/index.html (the viewer page), site/gallery.html (the character introduction page)
// and site/data.json (the sheets).
//
//   NOTION_TOKEN=... node tools/build-site.js [--previous https://<user>.github.io/<repo>/data.json]
//
// With --previous, a sheet whose Notion page has not changed since that build reuses its
// memo and chat palette instead of reading the page body again.

const fs = require("fs");
const path = require("path");
const { gsImageFor } = require("../extension/gsheet.js");
const { NOTION_DEFAULT_DB, NOTION_GAP_MS, notionDbId, notionRequest, notionSleep, notionSplitHo, notionScenarioKey, notionSameScenario } = require("../extension/notion.js");
const { RUNS_DB, STAND_IN_SYSTEMS } = require("../extension/runs.js");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "site");

const text = rich => (rich || []).map(t => t.plain_text ?? t.text?.content ?? "").join("");
function prop(p) {
  if (!p) return null;
  switch (p.type) {
    case "title": return text(p.title);
    case "rich_text": return text(p.rich_text);
    case "number": return p.number;
    case "select": return p.select?.name ?? null;
    case "multi_select": return p.multi_select.map(o => o.name);
    case "url": return p.url;
    case "last_edited_time": return p.last_edited_time;
    case "relation": return p.relation.map(r => r.id.replace(/-/g, ""));
    case "date": return p.date?.start ?? null;
    default: return null;
  }
}

async function allPages(token, db) {
  const pages = [];
  let cursor;
  do {
    const r = await notionRequest(token, `/databases/${db}/query`, { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) });
    pages.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
    await notionSleep(NOTION_GAP_MS);
  } while (cursor);
  return pages;
}

// The page body as written by notionBlocks(): "メモ" paragraphs, "チャットパレット" and "ココフォリア駒" code blocks.
async function pageBody(token, id) {
  const blocks = [];
  let cursor;
  do {
    const r = await notionRequest(token, `/blocks/${id}/children?page_size=100${cursor ? "&start_cursor=" + cursor : ""}`);
    blocks.push(...r.results);
    cursor = r.has_more ? r.next_cursor : null;
    await notionSleep(NOTION_GAP_MS);
  } while (cursor);
  const out = { notes: [], palette: "", piece: null };
  let heading = "";
  for (const b of blocks) {
    const v = b[b.type] || {};
    if (b.type.startsWith("heading_")) { heading = text(v.rich_text); continue; }
    const t = text(v.rich_text);
    if (heading === "メモ") { if (t.trim()) out.notes.push(t); }
    else if (heading === "チャットパレット" && b.type === "code") out.palette = t;
    else if (heading.startsWith("ココフォリア駒") && b.type === "code") { try { out.piece = JSON.parse(t); } catch {} }
  }
  return { notes: out.notes.join("\n\n"), palette: out.palette, piece: out.piece };
}

function toChar(page, body) {
  const p = page.properties;
  const get = name => prop(p[name]);
  // タグ holds the edition and similar marks; シナリオ holds scenario names and HO, one per line.
  const tags = [...(get("タグ") || []), ...String(get("シナリオ") || "").split("\n").map(s => s.trim()).filter(Boolean)];
  if (get("状態") === "ロスト") tags.push("ロスト");
  const resources = ["HP", "MP", "SAN"].filter(k => get(k) != null || get(k + "最大") != null)
    .map(k => ({ label: k, cur: get(k) ?? 0, max: get(k + "最大") ?? 0 }));
  const split = s => String(s || "").split(" / ").map(x => x.trim()).filter(Boolean);
  return {
    id: page.url, name: get("名前") || "", ruby: get("ふりがな") || "", system: get("システム") || "", sourceSite: get("サイト") || "",
    sourceUrl: get("元シート") || "", image: get("立ち絵") || "", summary: get("概要") || "", tags, resources,
    stats: split(get("能力値")).map(s => { const m = s.match(/^(.*\S)\s+(-?\d+)$/); return m ? { label: m[1], value: m[2] } : { label: s, value: "" }; }),
    skills: split(get("技能")).map(s => { const m = s.match(/^(.*?)(-?\d+)$/); return m ? { label: m[1], value: m[2] } : { label: s, value: "" }; }),
    updatedAt: Date.parse(page.last_edited_time) || 0,
    galleryHidden: get("ギャラリー非表示") === "非表示",   // left out of gallery.html
    ...body,
  };
}

async function previousBuild(url) {
  if (!url) return new Map();
  try {
    const r = await fetch(url);
    if (!r.ok) return new Map();
    const data = await r.json();
    return new Map((data.chars || []).map(c => [c.id, c]));
  } catch { return new Map(); }
}

// Pictures from Google Sheets refuse to show on other sites (Cross-Origin-Resource-Policy:
// same-site) and their URLs expire, so each build reads them fresh from the sheet and the
// site carries its own copy under img/.
const SHEET = /^https:\/\/docs\.google\.com\/spreadsheets\//;
async function copyBlockedImages(chars) {
  const dir = path.join(OUT, "img");
  let copied = 0;
  for (const c of chars) {
    if (!SHEET.test(c.sourceUrl)) continue;
    const name = require("crypto").createHash("sha1").update(c.sourceUrl).digest("hex").slice(0, 16);
    try {
      const url = await gsImageFor(c.sourceUrl);
      if (!url) { c.image = ""; continue; }
      const r = await fetch(url);
      const type = r.headers.get("content-type") || "";
      if (!r.ok || !type.startsWith("image/")) throw new Error(`${r.status} ${type}`);
      const ext = { "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" }[type] || ".png";
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, name + ext), Buffer.from(await r.arrayBuffer()));
      c.image = `img/${name}${ext}`;
      copied++;
    } catch (e) {
      console.log(`立ち絵をコピーできませんでした: ${c.name} (${e.message})`);
      c.image = "";
    }
  }
  if (copied) console.log(`立ち絵 ${copied}枚をサイトにコピーしました`);
}

// Characters whose pictures on every sheet are taken from their sheet of this system: キャラクターシート倉庫 keeps
// only a small copy (250px high) of the same drawing.
const PICTURE_OF = { "一文字紅": /^クトゥルフ/ };
// Sheets shown with another of their pictures than the first (いあきゃら holds several, the sheet book keeps one).
const SHEET_PICTURE = {
  "https://iachara.com/view/6400658": "https://image.iaproject.app/5c13b6fb-6da2-409b-8705-4081e5d805f1",   // 須蛇宮 合歓彦: the 2nd
  "https://iachara.com/view/15750901": "standing/hiyori.webp",   // 朝衣 日和: the 2nd, full-length (image.iaproject.app/a859a2e8-a88a-4eab-bc42-96dba8fc62fb), its rough edge smoothed
  "https://iachara.com/view/15062304": "standing/ryuji-kube.webp",   // Ryuji Kube: given by the owner, not on いあきゃら
};
function usePictureOf(chars) {
  for (const c of chars) if (SHEET_PICTURE[c.sourceUrl]) c.image = SHEET_PICTURE[c.sourceUrl];
  const key = c => String(c.name || "").normalize("NFKC").replace(/\s+/g, "");
  for (const [name, system] of Object.entries(PICTURE_OF)) {
    const sheets = chars.filter(c => key(c) === name), from = sheets.find(c => system.test(c.system || "") && c.image);
    if (from) for (const c of sheets) c.image = from.image;
  }
}
// The yearly group photo cuts those lost in the year out of their background, which a page can only do with
// pictures it may read: いあきゃら allows it, the others (Firebase) don't, so the site carries a copy of those.
async function copyLostImages(chars) {
  await Promise.all(chars.filter(c => (c.tags || []).includes("ロスト") && /^https:/.test(c.image) && !/^https:\/\/image\.iaproject\.app\//.test(c.image)).map(async c => {
    try { c.image = await copyNotionImage(c.image, c.image); }
    catch (e) { console.log(`ロストしたキャラの立ち絵をコピーできませんでした: ${c.name} (${e.message})`); }
  }));
}

// ケダモノオペラ characters live in their own Notion database ("ケダモノオペラCS"): one page per
// ケダモノ, with 設定・メモ as notes. From the page body only the first picture (the 擬似餌; the cover
// when there is none) and the links to 卓報告 pages, as the scenarios played, are read. They are added to the
// sheet book as system "ケダモノオペラ". Notion file URLs expire, so the picture is copied under img/.
const KEDAMONO_DB = "20c1b663c48f8089b06ec8b31f89f6c6";
const KEDAMONO_FIELDS = ["ケダモノ種", "亜種", "権能", "欲望", "伝説", "疑似餌の姿", "住処", "群れ"];
// Session logs (卓報告) linked from a ケダモノ page body (@-mentions or page links) are the scenarios it played.
// Only links to pages in the 卓報告 database count; their title (シナリオ) is the scenario name.
const TAKU_DB = "1351b663c48f803db061e20fee803137", TAKU_DS = "1351b663c48f8178bd49000b5c5cdd72";
const bare = id => String(id || "").replace(/-/g, "");
// The small picture of a 卓報告 (its カバー画像), "cover/<name>.webp", made afterwards by covers.js from this list.
// The name changes with the picture. "" when there is none.
const COVERS = {};
const notionFile = f => f?.type === "external" ? f.external.url : f?.file?.url;
function coverOf(pg) {
  const url = notionFile(pg.properties["カバー画像"]?.files?.[0]) || notionFile(pg.cover);
  if (!url) return "";
  const name = require("crypto").createHash("sha1").update(pg.id + url.split("?")[0]).digest("hex").slice(0, 16);
  COVERS[name] = url;
  return `cover/${name}.webp`;
}
// Characters kept in their own Notion database (ケダモノオペラCS, ほうかご探報, マモノスクランブルCS) have no
// 通過記録 rows: the sessions picked in their 「卓報告」 column, and the 卓報告 pages linked from the page body,
// are what they played. [{name, date}] by date, one per scenario (its earliest session).
async function takuPlayed(token, ids) {
  const found = [];
  for (const id of new Set(ids.map(bare))) {
    try {
      const pg = await notionRequest(token, `/pages/${id}`);
      await notionSleep(NOTION_GAP_MS);
      if (bare(pg.parent?.database_id) !== TAKU_DB && bare(pg.parent?.data_source_id) !== TAKU_DS) continue;
      const name = text(Object.values(pg.properties || {}).find(p => p.type === "title")?.title).trim();
      if (name) found.push({ name, date: prop(pg.properties["日付"]) || "", cover: coverOf(pg) });
    } catch (e) { console.log(`リンク先の卓報告を読めませんでした: ${id} (${e.message})`); }
  }
  return playedOnce(found);
}
function playedOnce(found) {
  const at = t => String(t.date || "9999");
  const out = [];
  for (const t of [...found].sort((a, b) => at(a).localeCompare(at(b)))) if (!out.some(x => x.name === t.name)) out.push(t);
  return out;
}
// The tags and dates of a character from what takuPlayed gives.
function playedFields(played) {
  const dated = played.filter(t => t.date).map(t => [t.name, t.date]);
  const covers = played.filter(t => t.cover).map(t => [t.name, t.cover]);
  return { tags: played.map(t => t.name), ...(dated.length ? { dates: Object.fromEntries(dated) } : {}), ...(covers.length ? { covers: Object.fromEntries(covers) } : {}) };
}
async function kedamonoBody(token, pageId) {
  const ids = [];
  let picture = "";
  let cursor;
  do {
    const r = await notionRequest(token, `/blocks/${pageId}/children?page_size=100${cursor ? "&start_cursor=" + cursor : ""}`);
    for (const b of r.results) {
      // The first picture in the body is the 擬似餌 (the cover is the ケダモノ itself).
      if (!picture && b.type === "image") picture = b.image.type === "external" ? b.image.external.url : b.image.file?.url || "";
      if (b.type === "link_to_page" && b.link_to_page.page_id && !ids.includes(b.link_to_page.page_id)) ids.push(b.link_to_page.page_id);
      for (const t of b[b.type]?.rich_text || [])
        if (t.type === "mention" && t.mention?.type === "page" && !ids.includes(t.mention.page.id)) ids.push(t.mention.page.id);
    }
    cursor = r.has_more ? r.next_cursor : null;
    await notionSleep(NOTION_GAP_MS);
  } while (cursor);
  return { ids, picture };
}

// ほうかご探報 characters live in their own Notion database ("ほうかご探報"): one page per PC,
// with only 名前 as a property. The body is written by hand:
//   PC：真砂 宙継（まさご そらつぐ） / PL：…
//   【キャラ背景】 学年：２年生 / 特徴：… / …   -> the profile
//   【人間関係】 …                               -> the notes (any other 【…】 section too)
//   pictures: the first is not the 立ち絵 and is skipped; a second one is the face (copied under
//   img/, the URL expires)
// The scenarios are the 卓報告 pages in the 卓報告 column or linked from the body; with none linked, a database of one PC
// takes every ほうかご探報 session in 卓報告 (who else could have played them).
const HOUKAGO_DB = "2d91b663c48f8023bc3af3ce0b9e5b1c";
async function houkagoBody(token, pageId) {
  const paras = [], ids = [], pictures = [];
  let cursor;
  do {
    const r = await notionRequest(token, `/blocks/${pageId}/children?page_size=100${cursor ? "&start_cursor=" + cursor : ""}`);
    for (const b of r.results) {
      if (b.type === "image") pictures.push(b.image.type === "external" ? b.image.external.url : b.image.file?.url || "");
      if (b.type === "link_to_page" && b.link_to_page.page_id) ids.push(b.link_to_page.page_id);
      const rich = b[b.type]?.rich_text || [];
      for (const t of rich) if (t.type === "mention" && t.mention?.type === "page") ids.push(t.mention.page.id);
      const t = text(rich).trim();
      if (t && ["paragraph", "quote", "callout", "bulleted_list_item", "numbered_list_item"].includes(b.type)) paras.push(t);
    }
    cursor = r.has_more ? r.next_cursor : null;
    await notionSleep(NOTION_GAP_MS);
  } while (cursor);
  return { paras, ids: [...new Set(ids)], picture: pictures[1] || "" };   // the first picture is not the 立ち絵
}
async function houkagoChars(token) {
  const db = notionDbId(process.env.NOTION_HOUKAGO_DB_ID) || HOUKAGO_DB;
  let pages;
  try { pages = await allPages(token, db); }
  catch (e) { console.log(`ほうかご探報を読めませんでした (${e.message})。インテグレーションをこのデータベースにつないでください。`); return []; }
  // Every ほうかご探報 session in 卓報告, for a body that links none.
  let sessions = [];
  try {
    const r = await notionRequest(token, `/databases/${TAKU_DB}/query`, { page_size: 100, filter: { property: "システム", select: { equals: "ほうかご探報" } } });
    sessions = r.results.map(pg => ({ id: bare(pg.id), name: text(Object.values(pg.properties).find(p => p.type === "title")?.title).trim(), date: prop(pg.properties["日付"]) || "", role: prop(pg.properties["PL/GM"]) || "" }))
      .filter(t => t.name && t.role === "PL");
    await notionSleep(NOTION_GAP_MS);
  } catch (e) { console.log(`卓報告のほうかご探報を読めませんでした (${e.message})`); }
  const out = [];
  for (const page of pages) {
    const name = text(Object.values(page.properties).find(p => p.type === "title")?.title).trim();
    if (!name) continue;
    const body = await houkagoBody(token, page.id);
    let ruby = "", summary = "";
    const profile = [], notes = [];
    for (const para of body.paras) {
      const lines = para.split("\n").map(l => l.trim()).filter(Boolean);
      const pc = lines.find(l => /^PC[：:]/.test(l));
      if (pc) { ruby = (pc.match(/[（(]([^（）()]+)[）)]\s*$/) || [])[1] || ruby; continue; }
      const head = (lines[0].match(/^【([^】]+)】$/) || [])[1];
      if (head === "キャラ背景") {
        for (const l of lines.slice(1)) {
          const m = l.match(/^([^：:]{1,12})[：:]\s*(.+)$/);
          if (m) profile.push({ label: m[1].trim(), value: m[2].trim() });
        }
        continue;
      }
      if (lines.every(l => /^P[CL][：:]/.test(l))) continue;
      notes.push(lines.join("\n"));
    }
    summary = profile.find(x => x.label === "学年")?.value || "";
    // Scenarios: the linked 卓報告 pages, else (one PC) all ほうかご探報 sessions.
    const linked = await takuPlayed(token, [...(prop(page.properties["卓報告"]) || []), ...body.ids]);
    const played = linked.length ? linked : pages.length === 1 ? playedOnce(sessions) : [];
    let image = "";
    if (body.picture) {
      try { image = await copyNotionImage(body.picture, page.id); }
      catch (e) { console.log(`立ち絵をコピーできませんでした: ${name} (${e.message})`); }
    }
    out.push({
      id: page.url, name, ruby, system: "ほうかご探報", sourceSite: "Notion", sourceUrl: "",
      image, summary, ...playedFields(played), resources: [], stats: [], skills: [], profile,
      updatedAt: Date.parse(page.last_edited_time) || 0, galleryHidden: false,
      notes: notes.join("\n\n"), palette: "", piece: null,
    });
  }
  console.log(`ほうかご探報 ${out.length}人を読みました`);
  return out;
}

async function copyNotionImage(url, key) {
  const r = await fetch(url);
  const type = r.headers.get("content-type") || "";
  if (!r.ok || !type.startsWith("image/")) throw new Error(`${r.status} ${type}`);
  const ext = { "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" }[type] || ".png";
  const name = require("crypto").createHash("sha1").update(key).digest("hex").slice(0, 16);
  fs.mkdirSync(path.join(OUT, "img"), { recursive: true });
  fs.writeFileSync(path.join(OUT, "img", name + ext), Buffer.from(await r.arrayBuffer()));
  return `img/${name}${ext}`;
}

async function kedamonoChars(token) {
  const db = notionDbId(process.env.NOTION_KEDAMONO_DB_ID) || KEDAMONO_DB;
  let pages;
  try { pages = await allPages(token, db); }
  catch (e) { console.log(`ケダモノオペラCSを読めませんでした (${e.message})。インテグレーションをこのデータベースにつないでください。`); return []; }
  const out = [];
  for (const page of pages) {
    const p = page.properties;
    const get = name => prop(p[name]);
    const fileUrl = f => f?.type === "external" ? f.external.url : f?.file?.url;
    const body = await kedamonoBody(token, page.id);
    const picture = body.picture || fileUrl(page.cover);
    let image = "";
    if (picture) {
      try { image = await copyNotionImage(picture, page.id); }
      catch (e) { console.log(`立ち絵をコピーできませんでした: ${get("ケダモノ名")} (${e.message})`); }
    }
    const profile = KEDAMONO_FIELDS.map(k => { const v = get(k); return [k, Array.isArray(v) ? v.join("・") : String(v || "").trim()]; })
      .filter(([, v]) => v).map(([label, value]) => ({ label, value }));
    out.push({
      id: page.url, name: get("ケダモノ名") || "", ruby: "", system: "ケダモノオペラ", sourceSite: "Notion", sourceUrl: "",
      image, summary: get("ケダモノ種") || "", ...playedFields(await takuPlayed(token, [...(get("卓報告") || []), ...body.ids])), resources: [], stats: [], skills: [], profile,
      updatedAt: Date.parse(page.last_edited_time) || 0, galleryHidden: false,
      notes: String(get("設定・メモ") || "").trim(), palette: "", piece: null,
    });
  }
  console.log(`ケダモノオペラCS ${out.length}体を読みました`);
  return out;
}

// マモノスクランブル characters live in their own Notion database ("マモノスクランブルCS"), with the columns of the
// sheet as properties. The body gives the picture (else the cover) and any more 卓報告 links.
const MAMONO_DB = "41a1b663c48f8043a0e9f1dbc0c8beb9";
const MAMONO_FIELDS = ["分類名", "根源", "出身地", "住所", "経緯", "所属クラン名", "クランへの感情", "身体の特性", "異質の特性", "社会の特性", "マギ"];
async function mamonoChars(token) {
  const db = notionDbId(process.env.NOTION_MAMONO_DB_ID) || MAMONO_DB;
  let pages;
  try { pages = await allPages(token, db); }
  catch (e) { console.log(`マモノスクランブルCSを読めませんでした (${e.message})。インテグレーションをこのデータベースにつないでください。`); return []; }
  const out = [];
  for (const page of pages) {
    const get = name => prop(page.properties[name]);
    const name = String(get("名前") || "").trim();
    if (!name) continue;
    const body = await kedamonoBody(token, page.id);
    const cover = page.cover?.type === "external" ? page.cover.external.url : page.cover?.file?.url;
    let image = "";
    if (body.picture || cover) {
      try { image = await copyNotionImage(body.picture || cover, page.id); }
      catch (e) { console.log(`立ち絵をコピーできませんでした: ${name} (${e.message})`); }
    }
    const hp = get("耐久値");
    out.push({
      id: page.url, name, ruby: get("ふりがな") || "", system: "マモノスクランブル", sourceSite: get("元シート") ? "ゆとシート" : "Notion", sourceUrl: get("元シート") || "",
      image, summary: get("分類名") || "", ...playedFields(await takuPlayed(token, [...(get("卓報告") || []), ...body.ids])),
      resources: hp == null ? [] : [{ label: "耐久値", cur: hp, max: hp }],
      stats: ["強度", "身体", "異質", "社会"].filter(k => get(k) != null).map(k => ({ label: k, value: String(get(k)) })), skills: [],
      profile: MAMONO_FIELDS.map(k => ({ label: k, value: String(get(k) || "").trim() })).filter(x => x.value),
      updatedAt: Date.parse(page.last_edited_time) || 0, galleryHidden: false,
      notes: String(get("設定・メモ") || "").trim(), palette: "", piece: null,
    });
  }
  console.log(`マモノスクランブルCS ${out.length}人を読みました`);
  return out;
}

// When each character played each scenario: 通過記録's 通過日 (filled in by hand for a campaign whose episodes
// share one 卓報告; its first day counts), or else the date of the row's 卓報告. Without a 通過日, only a row
// tied to one 卓報告 has a date: a row tied to several (すごろくしないと出られない部屋, played
// five times with different characters) can't tell which session was this character's.
// Every row also gives its PL人数 (1PL〜5PL以上, for the sheet book's HO傾向), dated or not.
// シリーズ: the series an episode belongs to (the sheet book shows the episodes as one scenario).
// Map of sheet page id -> [{title, date, solo, pl, series}]. Empty when they can't be read.
async function runDates(token) {
  const out = new Map();
  try {
    const sessions = await allPages(token, TAKU_DB);
    const planned = await plannedSessions(token), passed = [], events = await calendarEvents();
    markPlayed(planned, events);
    const reported = calendarDays(sessions.map(pg => ({ id: pg.id.replace(/-/g, ""), title: prop(pg.properties["シナリオ"]) || "", date: dayInJapan(prop(pg.properties["日付"])), role: prop(pg.properties["PL/GM"]) || "", names: namesIn(`${prop(pg.properties["GM"]) || ""}、${prop(pg.properties["PL"]) || ""}`) })), events);
    const endsOf = id => [...(planned.ends?.get(id) || []), ...(reported.get(id) || [])];
    out.years = takuYears(sessions.map(pg => ({ date: prop(pg.properties["日付"]), system: prop(pg.properties["システム"]), role: prop(pg.properties["PL/GM"]), title: prop(pg.properties["シナリオ"]), created: pg.created_time, id: pg.id, end: endsOf(pg.id.replace(/-/g, "")) })), planned);
    addDays(out.years, planned.played || []);
    addDays(out.years, sessions.flatMap(pg => (reported.get(pg.id.replace(/-/g, "")) || []).map(date => ({ date, roles: [prop(pg.properties["PL/GM"]) || ""] }))));
    // The picture of each last session: its 卓報告's カバー画像 (else the page cover), copied because its URL expires.
    const fileUrl = f => f?.type === "external" ? f.external.url : f?.file?.url;
    for (const { last } of Object.values(out.years)) for (const l of Object.values(last)) {
      const pg = l.id && sessions.find(s => s.id === l.id);
      delete l.id;
      const cover = pg && (fileUrl(pg.properties["カバー画像"]?.files?.[0]) || fileUrl(pg.cover));
      if (cover) try { l.image = await copyNotionImage(cover, pg.id); }
      catch (e) { console.log(`卓報告のカバー画像をコピーできませんでした: ${l.title} (${e.message})`); }
    }
    const taku = new Map(sessions.map(pg => [pg.id.replace(/-/g, ""), prop(pg.properties["日付"])]));
    const reports = new Map(sessions.map(pg => [pg.id.replace(/-/g, ""), pg]));
    for (const pg of await allPages(token, RUNS_DB)) {
      const cover = (prop(pg.properties["卓報告"]) || []).map(id => reports.get(id)).filter(Boolean).map(coverOf).find(Boolean) || "";
      const dates = (prop(pg.properties["卓報告"]) || []).map(id => taku.get(id));
      const date = prop(pg.properties["通過日"]) || (dates.length === 1 && dates[0]) || "";
      if (prop(pg.properties["通過日"])) passed.push({ date: prop(pg.properties["通過日"]), roles: (prop(pg.properties["卓報告"]) || []).map(id => reports.get(id)).filter(Boolean).map(r => prop(r.properties["PL/GM"]) || "").slice(0, 1) });
      const solo = prop(pg.properties["立場"]) === "GMレス";
      const pl = prop(pg.properties["PL人数"]) || "";
      const title = prop(pg.properties["シナリオ"]) || "";
      const series = prop(pg.properties["シリーズ"]) || "";
      for (const id of prop(pg.properties["キャラ"]) || []) {
        if (!out.has(id)) out.set(id, []);
        out.get(id).push({ title, date, solo, pl, series, cover });
      }
    }
    addDays(out.years, passed);
  } catch (e) { console.log(`通過記録・卓報告を読めませんでした (${e.message})。ギャラリーの最初のシナリオはシートの順になります。`); }
  return out;
}
// The 卓報告 of each year, up to today in Japan, for the yearly pages:
//   systems  {"CoC": {PL: 87, GM: 84, SGM: 1, 見学: 1}}; KP and DL are GM, SKP is SGM
//   order    each system's sessions by date, one letter each: {"CoC": "PGGP見"} (P: PL, G: GM and SGM, 見: 見学)
//   last     the last session of the year as PL and as GM: {PL: {date, title}, GM: {date, title}}; one of several days
//            counts by the last of them in that year (`end`, see lastDays), with its 卓報告's own date in `from`; the days of
//            plans (卓予定) that have no 卓報告 yet count here too (plan: true; played: true when its day is over and in the calendar, so it is no longer 「予定」), but not in the numbers. image: the 卓報告's カバー画像
//   unset    titles of the sessions whose PL/GM is empty, which are counted nowhere
//   days     the days with a session: {"0412": "P"} (P: PL, G: GM, B: both, 見: 見学 or not known); see addDays
const TAKU_SIDE = { PL: "PL", GM: "GM", KP: "GM", DL: "GM", SKP: "SGM", "見学": "見学" };
function takuYears(sessions, plans = [], today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  const years = {};
  const when = s => (s.date || "").slice(0, 10) + (s.created || "");
  for (const { date, system, role, title, created, id, end } of [...sessions].sort((a, b) => when(a) < when(b) ? -1 : when(a) > when(b) ? 1 : 0)) {
    if (!date || date.slice(0, 10) > today) continue;
    const y = years[date.slice(0, 4)] ||= { systems: {}, order: {}, days: {}, last: {}, unset: [] };
    const side = TAKU_SIDE[role];
    addDays(years, [{ date, roles: [role] }], today);
    if (!side) { y.unset.push(title || "名前なし"); continue; }
    const of = y.systems[system || "他システム"] ||= {};
    of[side] = (of[side] || 0) + 1;
    y.order[system || "他システム"] = (y.order[system || "他システム"] || "") + (side === "SGM" ? "G" : side[0]);
    const from = date.slice(0, 10), day = (end || []).filter(d => d > from && d <= today && d.slice(0, 4) === from.slice(0, 4)).sort().pop() || from;
    const at = day + (created || ""), was = y.last[side];
    if ((side === "PL" || side === "GM") && (!was || at > was.at)) y.last[side] = { date: day, title: title || "", at, ...(day !== from ? { from } : {}), ...(id ? { id } : {}) };
  }
  for (const { date, roles, title, played } of plans) {
    const y = years[date.slice(0, 4)], at = date + "~"; // on the same day, after a 卓報告
    for (const side of y ? roles.map(r => TAKU_SIDE[r]) : [])
      if ((side === "PL" || side === "GM") && !(y.last[side]?.at >= at)) y.last[side] = { date, title, plan: true, ...(played ? { played } : {}), at };
  }
  for (const y of Object.values(years)) for (const l of Object.values(y.last)) delete l.at;
  return years;
}
// Days with a session, added to years[…].days: a 卓報告 has only one date however many days it took, so the days of
// セッション日程 (until the plan is finished), those of the calendar and 通過日 of 通過記録 come on top. A year without any 卓報告 is left alone.
function addDays(years, list, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  for (const { date, roles } of list) {
    const days = date && date.slice(0, 10) <= today && years[date.slice(0, 4)]?.days;
    if (!days) continue;
    const k = date.slice(5, 7) + date.slice(8, 10);
    for (const r of roles.length ? roles : [""]) {
      const now = { PL: "P", GM: "G", SGM: "G" }[TAKU_SIDE[r]] || "見", was = days[k];
      days[k] = !was || was === "見" ? now : now === "見" || now === was ? was : "B";
    }
  }
}
// Every day of the plans in 卓予定 without a 卓報告: [{date, roles, title}]. The days are the rows of セッション日程
// that are not 中止, or, for a plan without rows, its セッション日時. Plans that are 流卓 or 完了 are left out.
const PLAN_DB = "2bb1b663c48f80c89b7ff591a58c0ef4", PLAN_DAYS_DB = "0b00b44ee8924605aee017867238d069";
const dayInJapan = d => !d ? "" : d.length > 10 ? new Date(Date.parse(d) + 9 * 3600e3).toISOString().slice(0, 10) : d;
function planDays(plans, days, open = p => !p.reports.length && !["流卓", "完了"].includes(p.status)) {
  const out = [];
  for (const p of plans) {
    if (!open(p)) continue;
    const own = days.filter(d => d.plans.includes(p.id));
    for (const date of (own.length ? own.filter(d => !d.off).map(d => d.date) : [p.date]).map(dayInJapan).filter(Boolean)) out.push({ date, roles: p.roles, title: p.title });
  }
  return out;
}
// The days of each 卓報告 that is the only one of its plan: Map of 卓報告 id -> [day]. Where a plan has several, each
// is an episode with a date of its own.
function lastDays(plans, days) {
  return new Map(plans.filter(p => p.reports.length === 1 && p.status !== "流卓").map(p => [p.reports[0], days.filter(d => !d.off && d.plans.includes(p.id)).map(d => dayInJapan(d.date)).filter(Boolean)]));
}
// The days of the sessions from the owner's Google calendar "TRPG" (its secret iCal address, in the secret
// CALENDAR_ICS_URL), where they stay after a session is over (the bot's `/卓 終了` moves the plan's rows in セッション日程 to the trash,
// which Notion's API does not show): [{date, title, names}]. The names, from the lines
// 「GM：」「PL：」 of the description, only tell sessions apart and go nowhere else; neither does the address.
const namesIn = s => String(s || "").normalize("NFKC").toLowerCase().split(/[、,\/\s]+/).filter(n => n && n !== "しざき");
const plainTitle = s => String(s || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
function icsEvents(ics, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  const text = v => v.replace(/\\n/gi, "\n").replace(/\\([,;\\])/g, "$1");
  const dayOf = v => {
    const d = String(v).match(/^(\d{4})(\d\d)(\d\d)(?:T(\d\d)(\d\d)(\d\d)(Z?))?/);
    return !d ? "" : d[7] ? dayInJapan(`${d[1]}-${d[2]}-${d[3]}T${d[4]}:${d[5]}:${d[6]}Z`) : `${d[1]}-${d[2]}-${d[3]}`;
  };
  const read = ics.replace(/\r?\n[ \t]/g, "").split(/^BEGIN:VEVENT\r?$/m).slice(1).map(e => {
    const own = e.split(/^BEGIN:VALARM/m)[0], all = k => [...own.matchAll(new RegExp(`^${k}(?:;[^:\\r\\n]*)?:(.*?)\\r?$`, "gm"))].map(m => m[1]), get = k => all(k)[0] || "";
    const about = text(get("DESCRIPTION")), who = k => (about.match(new RegExp(`^\\s*${k}\\s*[：:；;](.*)$`, "m")) || [])[1] || "";
    return { uid: get("UID"), of: dayOf(get("RECURRENCE-ID")), rule: get("RRULE"), not: all("EXDATE").flatMap(v => v.split(",")).map(dayOf), off: get("STATUS") === "CANCELLED",
      date: dayOf(get("DTSTART")), title: text(get("SUMMARY")), names: namesIn(`${who("GM")}、${who("PL")}`) };
  });
  // A repeating event is one entry; its days moved or cancelled one by one are entries of their own, with the day they stood for
  const own = new Map();
  for (const e of read) if (e.of) own.set(e.uid, [...(own.get(e.uid) || []), e.of]);
  return read.filter(e => e.date && !e.off).flatMap(e => (e.rule && !e.of ? repeats(e.date, e.rule, dayOf, today).filter(d => !e.not.includes(d) && !(own.get(e.uid) || []).includes(d)) : [e.date])
    .map(date => ({ date, title: e.title, names: e.names })));
}
// The days of a repeating event up to today: every n days, or every n weeks on some weekdays (others: the first day only)
function repeats(first, rule, dayOf, today) {
  const r = Object.fromEntries(rule.split(";").map(x => x.split("="))), n = +r.INTERVAL || 1, DAY = 864e5, t0 = Date.parse(first), week = t => Math.floor((t / DAY + 3) / 7);   // weeks from Monday
  if (r.FREQ !== "DAILY" && r.FREQ !== "WEEKLY") return [first];
  const on = r.BYDAY ? r.BYDAY.split(",").map(d => ["SU", "MO", "TU", "WE", "TH", "FR", "SA"].indexOf(d)) : r.FREQ === "WEEKLY" ? [new Date(t0).getUTCDay()] : null;
  const end = [r.UNTIL ? dayOf(r.UNTIL) : today, today].sort()[0], days = [];
  for (let t = t0; days.length < (+r.COUNT || Infinity); t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    if (day > end) break;
    if ((r.FREQ === "DAILY" ? (t - t0) / DAY : week(t) - week(t0)) % n === 0 && (!on || on.includes(new Date(t).getUTCDay()))) days.push(day);
  }
  return days;
}
// Marks the plans' days that are over and have an event of the same name in the calendar as played.
function markPlayed(plans, events, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  const held = new Set(events.map(e => e.date + plainTitle(e.title)));
  for (const p of plans) if (p.date.slice(0, 10) < today && held.has(p.date.slice(0, 10) + plainTitle(p.title))) p.played = true;
}
async function calendarEvents() {
  if (!process.env.CALENDAR_ICS_URL) { console.log("CALENDAR_ICS_URLがないので、カレンダーは読みません"); return []; }
  try {
    const r = await fetch(process.env.CALENDAR_ICS_URL.trim()), body = r.ok ? await r.text() : "";
    const events = icsEvents(body);
    console.log(body.includes("BEGIN:VCALENDAR") ? `カレンダーの予定 ${events.length}件を読みました` : `カレンダーを読めませんでした（${r.status}）`);
    return events;
  } catch { console.log("カレンダーを読めませんでした"); return []; }   // the error may have the address in it
}
// The days after the first of each 卓報告: Map of its id -> [day]. An event belongs to the latest 卓報告 of its name up to
// that day; of several, to the one with the same people. reports: [{id, title, date, names}].
function calendarDays(reports, events, today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)) {
  const by = new Map(), out = new Map();
  for (const r of reports) if (r.date && plainTitle(r.title)) by.set(plainTitle(r.title), [...(by.get(plainTitle(r.title)) || []), r]);
  for (const e of events) {
    if (e.date > today) continue;
    const all = by.get(plainTitle(e.title)) || [], near = r => { const both = r.names.filter(n => e.names.includes(n)).length; return both / (new Set([...r.names, ...e.names]).size || 1); };
    const known = r => r.names.length && e.names.length, fit = all.filter(r => r.date <= e.date && (all.length === 1 || !known(r) || near(r) > 0));
    const best = fit.sort((a, b) => near(b) - near(a) || b.date.localeCompare(a.date))[0];
    if (best && e.date > best.date) out.set(best.id, [...new Set([...(out.get(best.id) || []), e.date])]);
  }
  return out;
}
async function plannedSessions(token) {
  try {
    const plans = (await allPages(token, PLAN_DB)).map(pg => ({ id: pg.id.replace(/-/g, ""), title: prop(pg.properties["シナリオ名"]) || "", date: prop(pg.properties["セッション日時"]),
      roles: prop(pg.properties["PL/GM"]) || [], status: pg.properties["状況"]?.status?.name || "", reports: prop(pg.properties["卓報告"]) || [] }));
    const days = (await allPages(token, PLAN_DAYS_DB)).map(pg => ({ date: prop(pg.properties["日時"]), off: !!pg.properties["中止"]?.checkbox, plans: prop(pg.properties["卓"]) || [] }));
    const out = planDays(plans, days);
    console.log(`卓報告のない予定 ${out.length}日分を読みました`);
    // Days already played (before today): of every plan that has rows, and of those still without a 卓報告.
    const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
    out.played = planDays(plans, days, p => p.status !== "流卓" && (days.some(d => d.plans.includes(p.id)) || !p.reports.length && p.status !== "完了")).filter(d => d.date < today);
    out.ends = lastDays(plans, days);
    return out;
  } catch (e) { console.log(`卓予定を読めませんでした (${e.message})。卓納めは卓報告だけから出します。`); return []; }
}
// The date and PL人数 of each of a sheet's シナリオ lines, from its 通過記録 rows
// ({dates: {line: "YYYY-MM-DD"}, pls: {line: "4PL" | "不明"}, series: {line: "シリーズ名"}}).
function linesDated(page, runs) {
  const dates = {}, pls = {}, series = {}, covers = {};
  for (const line of String(prop(page.properties["シナリオ"]) || "").split("\n").map(s => s.trim()).filter(Boolean)) {
    const base = notionSplitHo(line.replace(/\s*(?:KPC|NPC|[KG]Pレス|GMレス)$/i, ""))[0].trim(), k = notionScenarioKey(base);
    // A name that only contains the other (TRASH / TRASH2) counts when no row has the very name.
    const exact = runs.filter(r => notionSameScenario(r.title, base));
    const rows = exact.length ? exact : runs.filter(r => { const t = notionScenarioKey(r.title); return t.length >= 4 && k.length >= 4 && (k.includes(t) || t.includes(k)); });
    const hit = rows.map(r => r.date).filter(Boolean).sort()[0];
    if (hit) dates[line] = hit;
    // A line with a 通過記録 row always gets an entry ("不明" when its PL人数 is empty): the sheet book's
    // HO傾向 counts only lines that have one.
    if (rows.length) pls[line] = rows.map(r => r.pl).find(Boolean) || "不明";
    const ser = rows.map(r => r.series).find(Boolean);
    if (ser) series[line] = ser;
    const cover = [...rows].sort((a, b) => (b.date === hit) - (a.date === hit)).map(r => r.cover).find(Boolean);
    if (cover) covers[line] = cover;
  }
  return { dates, pls, series, covers };
}

async function main() {
  const args = process.argv.slice(2);
  const prevAt = args.indexOf("--previous");
  const token = process.env.NOTION_TOKEN;
  if (!token) { console.error("NOTION_TOKEN がありません。"); process.exit(2); }
  const db = notionDbId(process.env.NOTION_DATABASE_ID) || NOTION_DEFAULT_DB;

  const prev = await previousBuild(prevAt >= 0 ? args[prevAt + 1] : "");
  const pages = await allPages(token, db);
  const runs = await runDates(token);
  const chars = [];
  let reused = 0;
  for (const page of pages) {
    // These only stand in for the キャラ column of 通過記録: the characters themselves are read from their own databases.
    if (STAND_IN_SYSTEMS.has(prop(page.properties["システム"]))) continue;
    const old = prev.get(page.url);
    const same = old && old.updatedAt === (Date.parse(page.last_edited_time) || 0);
    const body = same ? { notes: old.notes, palette: old.palette, piece: old.piece } : await pageBody(token, page.id);
    if (same) reused++;
    const c = toChar(page, body);
    const { dates: dated, pls, series, covers } = linesDated(page, runs.get(page.id.replace(/-/g, "")) || []);
    if (Object.keys(dated).length) c.dates = dated;
    if (Object.keys(pls).length) c.pls = pls;
    if (Object.keys(series).length) c.series = series;
    if (Object.keys(covers).length) c.covers = covers;
    // A scenario whose 通過記録 says 立場 GMレス shows as "シナリオ名GMレス" (the role badge in the gallery).
    const solo = (runs.get(page.id.replace(/-/g, "")) || []).filter(r => r.solo);
    if (solo.length) c.tags = c.tags.map(t => {
      if (/(?:KPC|NPC|[KG]Pレス|GMレス)$/i.test(t) || !solo.some(r => notionSameScenario(r.title, notionSplitHo(t)[0].trim()))) return t;
      if (c.dates?.[t]) { c.dates[t + "GMレス"] = c.dates[t]; delete c.dates[t]; }
      if (c.pls?.[t]) { c.pls[t + "GMレス"] = c.pls[t]; delete c.pls[t]; }
      if (c.series?.[t]) { c.series[t + "GMレス"] = c.series[t]; delete c.series[t]; }
      if (c.covers?.[t]) { c.covers[t + "GMレス"] = c.covers[t]; delete c.covers[t]; }
      return t + "GMレス";
    });
    chars.push(c);
  }

  fs.mkdirSync(OUT, { recursive: true });
  await copyBlockedImages(chars);
  usePictureOf(chars);
  await copyLostImages(chars);
  chars.push(...await kedamonoChars(token));
  chars.push(...await houkagoChars(token));
  chars.push(...await mamonoChars(token));
  fs.writeFileSync(path.join(OUT, "data.json"), JSON.stringify({ generatedAt: new Date().toISOString(), years: runs.years, chars }));
  fs.cpSync(path.join(ROOT, "web", "standing"), path.join(OUT, "standing"), { recursive: true });   // pictures the site carries itself
  for (const f of ["favicon.svg", "banner.svg", "gallery.html", "year.html", "crowla-light.png", "crowla-dark.png", "og.jpg"]) fs.copyFileSync(path.join(ROOT, "web", f), path.join(OUT, f));
  // …/year2022/: one copy of year.html for each year with a 卓報告 date. Its links and files are those of the folder above.
  const yearPage = fs.readFileSync(path.join(ROOT, "web", "year.html"), "utf8");
  // og/year2022.jpg: the picture when the page is shared, the common one until year-thumbs.js takes the group photo.
  fs.mkdirSync(path.join(OUT, "og"), { recursive: true });
  const latest = yearsOf(chars, runs.years).sort().at(-1);
  if (latest) fs.writeFileSync(path.join(OUT, "year.html"), sharedPicture(yearPage, latest));
  for (const y of yearsOf(chars, runs.years)) {
    fs.copyFileSync(path.join(ROOT, "web", "og.jpg"), path.join(OUT, "og", `year${y}.jpg`));
    fs.mkdirSync(path.join(OUT, `year${y}`), { recursive: true });
    fs.writeFileSync(path.join(OUT, `year${y}`, "index.html"), sharedPicture(yearPageFor(yearPage, y), y));
  }
  fs.mkdirSync(path.join(ROOT, ".covers"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, ".covers", "list.json"), JSON.stringify(COVERS));
  const page = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
  fs.writeFileSync(path.join(OUT, "index.html"),
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="robots" content="noindex,nofollow,noarchive,noimageindex"><link rel="icon" href="favicon.svg" type="image/svg+xml"></head><body>\n${page}\n</body></html>\n`);
  console.log(`${chars.length}枚を書き出しました（本文を読み直し ${chars.length - reused}枚・前回分を再利用 ${reused}枚）`);
}

// The years with a character's 通過記録 or, without one, with a 卓報告.
const yearsOf = (chars, years = {}) => [...new Set([...chars.flatMap(c => Object.values(c.dates || {})).map(d => String(d).slice(0, 4)), ...Object.keys(years).filter(y => Object.keys(years[y].systems || {}).length)].filter(y => /^\d{4}$/.test(y)))].sort();
const yearPageFor = (html, y) => html.replaceAll("シザキカノトの一年", `シザキカノトの${y}年`).replace("trpg_charsheet_book/year.html\"", `trpg_charsheet_book/year${y}/"`)
  .replace('<meta charset="utf-8">', '<meta charset="utf-8">\n<base href="../">');

const sharedPicture = (html, y) => html.replace("trpg_charsheet_book/og.jpg\"", `trpg_charsheet_book/og/year${y}.jpg"`);
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
else module.exports = { usePictureOf, copyLostImages, linesDated, sharedPicture, addDays, takuYears, planDays, lastDays, icsEvents, markPlayed, calendarDays, namesIn, yearsOf, yearPageFor, kedamonoChars, houkagoChars, mamonoChars };
