import { readFile, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canonicalUrl, hashUrl, stripHtml, clip } from "./lib/feed.mjs";
import { isRelevant, tagItem } from "./lib/enrich.mjs";

const [start, end, output, only] = process.argv.slice(2);
if (![start, end].every(d => /^\d{4}-\d{2}-\d{2}$/.test(d ?? "") && Number.isFinite(Date.parse(d))) || end < start || !output) {
  throw Error("Usage: node scripts/collect-history.mjs START END OUTPUT [SOURCE_ID]");
}
const curl = promisify(execFile);
const { sources } = JSON.parse(await readFile(new URL("../sources.json", import.meta.url)));
const jobs = sources.filter(s => s.rss && s.id !== 8 && (!only || String(s.id) === only));
const host = url => url.hostname.replace(/^www\./, "");

async function collect(source) {
  const site = new URL(source.website);
  const endpoint = new URL("/wp-json/wp/v2/posts", site);
  const english = /^\/en\/?$/.test(site.pathname);
  const params = new URLSearchParams({
    after: start + "T00:00:00", before: end + "T23:59:59", per_page: "100",
    _fields: "date,link,title,excerpt",
  });
  if (english) params.set("lang", "en");
  const posts = [];
  let total = Infinity;
  for (let page = 1; page <= 20 && posts.length < total; page++) {
    params.set("page", String(page));
    const { stdout } = await curl("curl", [
      "-fsSL", "-i", "--max-time", "20", endpoint + "?" + params,
    ], { maxBuffer: 8e6 });
    const bodyStart = stdout.indexOf("\r\n\r\n[");
    if (bodyStart < 0) throw Error("Unexpected archive response");
    const items = JSON.parse(stdout.slice(bodyStart + 4));
    const headerTotal = stdout.slice(0, bodyStart).match(/^x-wp-total:\s*(\d+)/im);
    total = headerTotal ? Number(headerTotal[1]) : (items.length < 100 ? posts.length + items.length : Infinity);
    posts.push(...items);
  }
  if (posts.length !== total) throw Error("Incomplete archive");
  const rows = [];
  let examined = 0;
  for (const post of posts) {
    const date = post.date?.slice(0, 10);
    if (!post.link || !date || date < start || date > end) continue;
    const link = new URL(post.link);
    if (host(site) !== host(link) || (english && !link.pathname.startsWith("/en/"))) continue;
    examined++;
    const item = { title: stripHtml(post.title?.rendered || ""),
      summary: clip(stripHtml(post.excerpt?.rendered || ""), 400), categories: [] };
    if (!item.title || !isRelevant(item, source)) continue;
    const url = canonicalUrl(post.link);
    rows.push({ url, url_hash: hashUrl(url), title: item.title, summary: item.summary,
      source: source.name, source_id: source.id, source_url: source.website, country: source.country,
      lang: source.lang, tags: tagItem(item, source), published_at: date + "T00:00:00Z" });
  }
  return { source: source.name, examined, rows };
}

const results = [];
let cursor = 0;
await Promise.all(Array.from({ length: 16 }, async () => {
  while (cursor < jobs.length) {
    const source = jobs[cursor++];
    try { results.push(await collect(source)); }
    catch (error) { results.push({ source: source.name, error: String(error.code || error.message) }); }
  }
}));
const rows = results.flatMap(result => result.rows || []).sort((a, b) => a.source_id - b.source_id || a.url.localeCompare(b.url));
const coverage = results.map(({ rows, ...result }) => ({ ...result, relevant: rows?.length }));
await writeFile(output, JSON.stringify({ start, end, rows, coverage }));
console.log(JSON.stringify({ start, end, candidates: rows.length,
  sources: coverage.filter(source => source.examined > 0).length }));
