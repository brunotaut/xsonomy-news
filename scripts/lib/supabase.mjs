// Tiny Supabase REST helpers (no SDK — just fetch against PostgREST).
// Writes use the SERVICE ROLE key (bypasses RLS); reads can use anon or service.

function env(name, required = true) {
  const v = process.env[name];
  if (!v && required) throw new Error(`${name} is not set.`);
  return v;
}

export function sbConfig() {
  return {
    url: env("SUPABASE_URL").replace(/\/+$/, ""),
    serviceKey: env("SUPABASE_SERVICE_KEY", false),
    anonKey: env("SUPABASE_ANON_KEY", false),
  };
}

// ---------------------------------------------------------------------------
// Every request goes through here so a transient gateway error does not kill a
// whole run. The first live weekly digest died on two 504s in a row from
// Supabase — on a 3-row table and a 200-row query — with the database perfectly
// healthy 30 minutes later.
//
// Retries follow plain HTTP semantics:
//   * GET / HEAD are idempotent, so 502/503/504 are retried freely.
//   * Writes are retried ONLY when the request never reached the server (a
//     network error). A 504 on a write means "unknown whether it committed",
//     and a blind retry of a plain INSERT could duplicate. Those surface as-is.
// ---------------------------------------------------------------------------
const RETRIES = Number(process.env.SB_RETRIES ?? 4);
const RETRY_BASE_MS = Number(process.env.SB_RETRY_BASE_MS ?? 1000);
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sbFetch(input, init = {}, { retries = RETRIES } = {}) {
  const method = (init.method || "GET").toUpperCase();
  const idempotent = method === "GET" || method === "HEAD";
  const label = `${method} ${String(input).replace(/\?.*$/, "")}`;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(input, init);
    } catch (e) {
      if (attempt >= retries) throw e;
      const wait = RETRY_BASE_MS * 2 ** attempt;
      console.error(`supabase: ${label} — ${e.message}; retry ${attempt + 1}/${retries} in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    if (idempotent && RETRYABLE_STATUS.has(res.status) && attempt < retries) {
      const wait = RETRY_BASE_MS * 2 ** attempt;
      console.error(`supabase: ${label} — HTTP ${res.status}; retry ${attempt + 1}/${retries} in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    return res;
  }
}

// Upsert rows on conflict(url). Chunks to keep request bodies reasonable.
export async function upsertArticles(rows, { chunk = 200 } = {}) {
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  let written = 0;
  for (let i = 0; i < rows.length; i += chunk) {
    const batch = rows.slice(i, i + chunk);
    const res = await sbFetch(`${url}/rest/v1/articles?on_conflict=url`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      throw new Error(`Supabase upsert ${res.status}: ${await res.text()}`);
    }
    written += batch.length;
  }
  return written;
}

// Given a list of URLs, return the Set of those already analyzed
// (analyzed_at IS NOT NULL). Used by ingest to skip work it's already done.
// Chunks the IN() list to keep URLs out of overlong query strings.
export async function fetchAnalyzedUrls(urls, { chunk = 100 } = {}) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const done = new Set();
  for (let i = 0; i < urls.length; i += chunk) {
    const batch = urls.slice(i, i + chunk);
    const inList = batch.map((u) => `"${u.replace(/"/g, '""')}"`).join(",");
    const q = new URL(`${url}/rest/v1/articles`);
    q.searchParams.set("select", "url");
    q.searchParams.set("analyzed_at", "not.is.null");
    q.searchParams.set("url", `in.(${inList})`);
    const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
    for (const row of await res.json()) done.add(row.url);
  }
  return done;
}

// Fetch a page of not-yet-analyzed rows (analyzed_at IS NULL), newest first.
// Because the backfill stamps analyzed_at as it goes, calling this repeatedly
// with offset 0 walks the whole table without needing pagination bookkeeping.
const historicalImport = "eq.2026-12-07T06:58:30.114209Z";

export async function fetchUnanalyzedBatch(limit = 50) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("select", "url,title,summary");
  q.searchParams.set("analyzed_at", "is.null");
  q.searchParams.set("scraped_at", historicalImport);
  q.searchParams.set("order", "published_at.desc.nullslast");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Count rows still needing analysis (analyzed_at IS NULL).
export async function countUnanalyzed() {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  const res = await sbFetch(`${url}/rest/v1/articles?select=id&analyzed_at=is.null&scraped_at=${encodeURIComponent(historicalImport)}`, {
    method: "HEAD",
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact", Range: "0-0" },
  });
  const cr = res.headers.get("content-range") || "";
  const m = cr.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

// Patch a single article's analysis result by URL. Uses HTTP PATCH (= UPDATE),
// not upsert, so NOT NULL columns we don't touch are never disturbed. Always
// stamps analyzed_at so the row won't be re-analyzed on the next run.
export async function patchAnalysis(articleUrl, { companies = [], products = [], evidence = null } = {}) {
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("url", `eq.${articleUrl}`);
  const res = await sbFetch(q, {
    method: "PATCH",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({
      companies, products,
      // Null would wipe evidence captured by an earlier run; omit instead.
      ...(evidence ? { entity_evidence: evidence } : {}),
      analyzed_at: new Date().toISOString(),
    }),
  });
  if (!res.ok) throw new Error(`Supabase patch ${res.status}: ${await res.text()}`);
  return true;
}

// ---------------------------------------------------------------------------
// Company catalogue enrichment (public.companies)
// ---------------------------------------------------------------------------

// Fetch a page of companies not yet enriched (enrichment_status IS NULL), with
// all columns so the caller can avoid overwriting curated values. Resumable:
// rows drop out once enrichment_status is stamped, so re-call with no offset.
export async function fetchUnenrichedCompanies(limit = 25) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/companies`);
  q.searchParams.set("select", "*");
  q.searchParams.set("enrichment_status", "is.null");
  q.searchParams.set("order", "name.asc");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Count companies still needing enrichment.
export async function countUnenriched() {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  const res = await sbFetch(`${url}/rest/v1/companies?select=id&enrichment_status=is.null`, {
    method: "HEAD",
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact", Range: "0-0" },
  });
  const cr = res.headers.get("content-range") || "";
  const m = cr.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

// Patch one company by id. `fields` is the (already emptiness-filtered) payload;
// always stamps enrichment_status + confidence + updated_at so it won't re-run.
export async function patchCompany(id, fields = {}, { confidence = null, status = "llm" } = {}) {
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/companies`);
  q.searchParams.set("id", `eq.${id}`);
  const body = { ...fields, enrichment_status: status, updated_at: new Date().toISOString() };
  if (confidence) body.confidence = confidence;
  const res = await sbFetch(q, {
    method: "PATCH",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Supabase patch ${res.status}: ${await res.text()}`);
  return true;
}

// Fetch a page of companies (all columns), name-ordered — for full-catalogue
// passes such as the Wikidata enricher. Paginate with offset.
export async function fetchCompaniesPage(limit = 50, offset = 0) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/companies`);
  q.searchParams.set("select", "*");
  q.searchParams.set("order", "name.asc");
  q.searchParams.set("limit", String(limit));
  q.searchParams.set("offset", String(offset));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Patch arbitrary company fields by id WITHOUT touching enrichment_status/confidence.
// Used by source-specific enrichers (e.g. Wikidata). Stamps updated_at only.
export async function patchCompanyFields(id, fields = {}) {
  if (!Object.keys(fields).length) return false;
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/companies`);
  q.searchParams.set("id", `eq.${id}`);
  const res = await sbFetch(q, {
    method: "PATCH",
    headers: {
      apikey: serviceKey, Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json", Prefer: "return=minimal",
    },
    body: JSON.stringify({ ...fields, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) throw new Error(`Supabase patch ${res.status}: ${await res.text()}`);
  return true;
}

// Read newsletter subscribers (needs the SERVICE key — RLS hides them from anon).
// Used by the digest to merge website sign-ups into the recipient list.
export async function fetchSubscribers() {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY to read subscribers.");
  const get = async (select) => {
    const q = new URL(`${url}/rest/v1/subscribers`);
    q.searchParams.set("select", select);
    q.searchParams.set("order", "created_at.asc");
    q.searchParams.set("limit", "10000");
    return fetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  };

  // daily/weekly/monthly say which digests each person wants.
  let res = await get("email,name,confirmed,daily,weekly,monthly,unsub_token");
  if (!res.ok) {
    // Older database without the preference columns: fall back to the plain
    // shape and treat everyone as subscribed to everything, which is what they
    // were receiving before the choice existed.
    const detail = await res.text().catch(() => "");
    if (res.status === 400 && /daily|weekly|monthly|unsub_token|column|PGRST/i.test(detail)) {
      console.error("subscribers: no daily/weekly/monthly columns yet — treating everyone as subscribed to all.");
      res = await get("email,name,confirmed");
      if (!res.ok) throw new Error(`Supabase subscribers ${res.status}: ${await res.text()}`);
      return (await res.json()).map((r) => ({ ...r, daily: true, weekly: true, monthly: true }));
    }
    throw new Error(`Supabase subscribers ${res.status}: ${detail}`);
  }
  return res.json();
}

// Read the most recent N rows (used by the build step).
export async function fetchRecent(limit = 500) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("select",
    "url,title,summary,image_url,source,source_url,country,lang,tags,companies,products,published_at");
  q.searchParams.set("order", "published_at.desc.nullslast");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Read rows added since an ISO timestamp (by scraped_at = when WE ingested them).
// Used by the email digest to find "new" items.
export async function fetchSince(sinceISO, limit = 500) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("select",
    "url,title,summary,image_url,source,source_url,country,lang,tags,published_at,scraped_at");
  q.searchParams.set("scraped_at", `gte.${sinceISO}`);
  q.searchParams.set("order", "published_at.desc.nullslast");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Entity resolution (resolve-entities.mjs)
// ---------------------------------------------------------------------------

function writeHeaders(serviceKey, extra = {}) {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json",
    ...extra,
  };
}

// Fetch analyzed-but-unresolved articles (tags present, junctions not built).
// Articles already analysed but carrying no identity evidence, limited to the
// ones still waiting to be resolved — the only ones where missing evidence can
// still change an outcome. Used by `analyze-backfill --missing-evidence`.
export async function fetchMissingEvidenceBatch(limit = 50) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("select", "id,url,title,summary,products");
  q.searchParams.set("analyzed_at", "not.is.null");
  q.searchParams.set("entities_resolved_at", "is.null");
  q.searchParams.set("entity_evidence", "is.null");
  q.searchParams.set("products", "neq.{}");
  q.searchParams.set("order", "published_at.desc.nullslast");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Write ONLY entity_evidence. Deliberately does not touch companies, products
// or analyzed_at: this adds evidence that was never captured, it does not
// re-extract or rewrite an article's stored entity lists.
export async function patchEvidenceOnly(articleUrl, evidence) {
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("url", `eq.${articleUrl}`);
  const res = await sbFetch(q, {
    method: "PATCH",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify({ entity_evidence: evidence }),
  });
  if (!res.ok) throw new Error(`Supabase evidence patch ${res.status}: ${await res.text()}`);
}

export async function fetchUnresolvedArticles(limit = 150) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const q = new URL(`${url}/rest/v1/articles`);
  q.searchParams.set("select", "id,url,title,companies,products,entity_evidence");
  q.searchParams.set("analyzed_at", "not.is.null");
  q.searchParams.set("entities_resolved_at", "is.null");
  q.searchParams.set("scraped_at", historicalImport);
  q.searchParams.set("order", "published_at.desc.nullslast");
  q.searchParams.set("limit", String(limit));
  const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
  return res.json();
}

// Fetch ALL rows of a table, paginated past PostgREST's per-request cap.
export async function fetchAllRows(table, select, { pageSize = 1000 } = {}) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const q = new URL(`${url}/rest/v1/${table}`);
    q.searchParams.set("select", select);
    q.searchParams.set("limit", String(pageSize));
    q.searchParams.set("offset", String(offset));
    const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`Supabase read ${table} ${res.status}: ${await res.text()}`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

// Generic insert. ignoreDuplicates needs onConflict (comma-separated columns).
// returning=true asks PostgREST for the created rows (to get generated ids).
export async function insertRows(table, rows, { onConflict, ignoreDuplicates = false, returning = false } = {}) {
  if (!rows.length) return [];
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/${table}`);
  if (onConflict) q.searchParams.set("on_conflict", onConflict);
  const prefer = [
    ignoreDuplicates ? "resolution=ignore-duplicates" : null,
    returning ? "return=representation" : "return=minimal",
  ].filter(Boolean).join(",");
  const res = await sbFetch(q, {
    method: "POST",
    headers: writeHeaders(serviceKey, { Prefer: prefer }),
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase insert ${table} ${res.status}: ${await res.text()}`);
  return returning ? res.json() : [];
}

// Delete resolution-cache rows by id (used to heal stale cache entries).
export async function deleteTagResolutions(ids) {
  if (!ids.length) return;
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  const q = new URL(`${url}/rest/v1/tag_resolutions`);
  q.searchParams.set("id", `in.(${ids.join(",")})`);
  const res = await sbFetch(q, { method: "DELETE", headers: writeHeaders(serviceKey, { Prefer: "return=minimal" }) });
  if (!res.ok) throw new Error(`Supabase delete tag_resolutions ${res.status}: ${await res.text()}`);
}

// Stamp entities_resolved_at on fully-processed articles.
export async function stampEntitiesResolved(ids, { chunk = 100 } = {}) {
  if (!ids.length) return;
  const { url, serviceKey } = sbConfig();
  if (!serviceKey) throw new Error("SUPABASE_SERVICE_KEY is required for writes.");
  for (let i = 0; i < ids.length; i += chunk) {
    const q = new URL(`${url}/rest/v1/articles`);
    q.searchParams.set("id", `in.(${ids.slice(i, i + chunk).join(",")})`);
    const res = await sbFetch(q, {
      method: "PATCH",
      headers: writeHeaders(serviceKey, { Prefer: "return=minimal" }),
      body: JSON.stringify({ entities_resolved_at: new Date().toISOString() }),
    });
    if (!res.ok) throw new Error(`Supabase stamp ${res.status}: ${await res.text()}`);
  }
}

// ---------------------------------------------------------------------------
// Trends (weekly / monthly digest). Reads two windows of articles and the
// entity links hanging off them. All reads — nothing here writes.
// ---------------------------------------------------------------------------

// Articles whose news date falls inside [sinceISO, untilISO).
//
// "News date" is published_at, falling back to scraped_at for the ~8% of rows
// where the feed gave us no date. That matters: a third of the table was
// back-filled, so scraped_at alone would date old stories to the backfill run.
// Done as two simple requests rather than one `or=()` filter, to stay with the
// query patterns already used in this file.
export async function fetchArticlesBetween(sinceISO, untilISO, { pageSize = 1000 } = {}) {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  // companies/products come along for topic clustering (which entities a story
  // is about), so topics need no extra round trip.
  const select = "id,url,title,summary,source,source_url,tags,companies,products,published_at,scraped_at";

  async function page(build) {
    const out = [];
    for (let offset = 0; ; offset += pageSize) {
      const q = new URL(`${url}/rest/v1/articles`);
      q.searchParams.set("select", select);
      build(q);
      q.searchParams.set("order", "published_at.desc.nullslast");
      q.searchParams.set("limit", String(pageSize));
      q.searchParams.set("offset", String(offset));
      const res = await sbFetch(q, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
      const rows = await res.json();
      out.push(...rows);
      if (rows.length < pageSize) return out;
    }
  }

  const dated = await page((q) => {
    q.searchParams.append("published_at", `gte.${sinceISO}`);
    q.searchParams.append("published_at", `lt.${untilISO}`);
  });
  const undated = await page((q) => {
    q.searchParams.set("published_at", "is.null");
    q.searchParams.append("scraped_at", `gte.${sinceISO}`);
    q.searchParams.append("scraped_at", `lt.${untilISO}`);
  });

  const seen = new Set();
  return [...dated, ...undated].filter((r) => !seen.has(r.id) && seen.add(r.id));
}

// Entity names mentioned by the given articles, ONE ENTRY PER MENTION (so the
// caller can just count them). kind is "company" or "product".
export async function fetchEntityMentions(articleIds, kind = "company", opts = {}) {
  return (await fetchEntityLinks(articleIds, kind, opts)).map((l) => l.name);
}

// article_id -> resolved entity name, one row per link.
//
// Prefer this over the raw `articles.companies` text array whenever names are
// compared or grouped: the resolver has already folded aliases together, so
// "AV" and "AeroVironment", or "Terra Drone" and "Terra Drone Corporation",
// arrive as one name instead of two.
export async function fetchEntityLinks(articleIds, kind = "company", { chunk = 100 } = {}) {
  if (!articleIds.length) return [];
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  if (!key) throw new Error("Need SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY to read.");
  const headers = { apikey: key, Authorization: `Bearer ${key}` };

  const junction = kind === "product" ? "article_products" : "article_companies";
  const fk = kind === "product" ? "product_id" : "company_id";
  const entityTable = kind === "product" ? "products" : "companies";

  // 1. article -> entity id links (duplicates are meaningful: they are mentions)
  const links = [];
  for (let i = 0; i < articleIds.length; i += chunk) {
    const q = new URL(`${url}/rest/v1/${junction}`);
    q.searchParams.set("select", `article_id,${fk}`);
    q.searchParams.set("article_id", `in.(${articleIds.slice(i, i + chunk).join(",")})`);
    q.searchParams.set("limit", "10000");
    const res = await sbFetch(q, { headers });
    if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
    for (const row of await res.json()) {
      if (row[fk]) links.push({ article_id: row.article_id, entity_id: row[fk] });
    }
  }
  if (!links.length) return [];

  // 2. resolve those ids to display names
  const names = new Map();
  const unique = [...new Set(links.map((l) => l.entity_id))];
  for (let i = 0; i < unique.length; i += chunk) {
    const q = new URL(`${url}/rest/v1/${entityTable}`);
    q.searchParams.set("select", "id,name");
    q.searchParams.set("id", `in.(${unique.slice(i, i + chunk).join(",")})`);
    q.searchParams.set("limit", "10000");
    const res = await sbFetch(q, { headers });
    if (!res.ok) throw new Error(`Supabase read ${res.status}: ${await res.text()}`);
    for (const row of await res.json()) names.set(row.id, row.name);
  }

  return links
    .map((l) => ({ article_id: l.article_id, name: names.get(l.entity_id) }))
    .filter((l) => l.name);
}

// Count total rows (HEAD with count header).
export async function countArticles() {
  const { url, serviceKey, anonKey } = sbConfig();
  const key = serviceKey || anonKey;
  const res = await sbFetch(`${url}/rest/v1/articles?select=id`, {
    method: "HEAD",
    headers: { apikey: key, Authorization: `Bearer ${key}`, Prefer: "count=exact", Range: "0-0" },
  });
  const cr = res.headers.get("content-range") || "";
  const m = cr.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

// Private feedback inbox RPCs. Body and response errors deliberately never enter CI logs.
export async function feedbackRpc(name,args={}) {
 const allowed=new Set(['claim_landscape_feedback_notifications','finish_landscape_feedback_notification']);
 if(!allowed.has(name))throw new Error('Unsupported feedback operation');
 const {url,serviceKey}=sbConfig();if(!serviceKey)throw new Error('Feedback worker requires service access');
 const res=await sbFetch(`${url}/rest/v1/rpc/${name}`,{method:'POST',headers:{apikey:serviceKey,Authorization:`Bearer ${serviceKey}`,'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(20000)},{retries:0});
 if(!res.ok)throw new Error(`Feedback database operation failed (HTTP ${res.status})`);
 return res.status===204?null:res.json();
}
