// Vinyl Crate — Discogs → Worker sync
// Runs on GitHub Actions (a clean IP, not Cloudflare's shared pool). Pulls the
// full collection from Discogs and POSTs the finished snapshot to the Worker,
// which stores it in R2 and serves it to the dashboard.
//
// Env (set as GitHub repo secrets):
//   DISCOGS_TOKEN  your Discogs personal access token
//   DISCOGS_USER   your Discogs username (TroyLovatt)
//   WORKER_URL     https://vinyl-crate-sync.troy-l-lovatt.workers.dev
//   UPLOAD_KEY     same value you set on the Worker (blank if you set none)

const TOKEN = process.env.DISCOGS_TOKEN;
const USER = process.env.DISCOGS_USER;
const WORKER_URL = (process.env.WORKER_URL || "").replace(/\/$/, "");
const UPLOAD_KEY = process.env.UPLOAD_KEY || "";

if (!TOKEN || !USER || !WORKER_URL) {
  console.error("Missing DISCOGS_TOKEN, DISCOGS_USER or WORKER_URL");
  process.exit(1);
}

const auth = {
  "Authorization": "Discogs token=" + TOKEN,
  "User-Agent": "VinylCrateSync/1.0 (+github-actions)",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dfetch(url, retries = 4) {
  for (let a = 0; ; a++) {
    const r = await fetch(url, { headers: auth });
    if (r.status !== 429 || a >= retries) return r;
    const ra = parseFloat(r.headers.get("Retry-After") || "");
    await sleep(Number.isFinite(ra) ? ra * 1000 + 500 : 2000 * (a + 1));
  }
}

async function main() {
  const base = "https://api.discogs.com/users/" + encodeURIComponent(USER);

  // folder id -> name
  const folderName = {};
  try {
    const fr = await dfetch(base + "/collection/folders");
    if (fr.ok) { const fd = await fr.json(); for (const f of (fd.folders || [])) folderName[f.id] = f.name; }
  } catch (e) { /* non-fatal */ }

  // which custom fields are free-text (your personal notes)
  const noteFieldIds = new Set();
  try {
    const cf = await dfetch(base + "/collection/fields");
    if (cf.ok) { const cd = await cf.json(); for (const f of (cd.fields || [])) if (f.type === "textarea") noteFieldIds.add(f.id); }
  } catch (e) { /* non-fatal */ }

  // all pages of the collection
  const perPage = 100;
  let page = 1, pages = 1;
  const out = [];
  do {
    const url = base + "/collection/folders/0/releases?per_page=" + perPage + "&page=" + page + "&sort=added&sort_order=desc";
    const r = await dfetch(url);
    if (!r.ok) {
      const t = await r.text().catch(() => "");
      throw new Error("Discogs " + r.status + " on page " + page + " " + t.slice(0, 160));
    }
    const data = await r.json();
    pages = (data.pagination && data.pagination.pages) || 1;
    for (const it of (data.releases || [])) {
      const bi = it.basic_information || {};
      let note = "";
      if (Array.isArray(it.notes)) {
        const picked = it.notes.filter((n) => noteFieldIds.size ? noteFieldIds.has(n.field_id) : n.field_id === 3);
        note = picked.map((n) => n.value).filter(Boolean).join("\n").trim();
      }
      out.push({
        id: bi.id,
        title: bi.title || "",
        artist: (bi.artists && bi.artists.map((a) => a.name).join(" / ")) || "",
        year: bi.year || 0,
        labels: (bi.labels || []).map((l) => l.name),
        genres: bi.genres || [],
        styles: bi.styles || [],
        cover: bi.cover_image || bi.thumb || "",
        formats: (bi.formats || []).map((f) => f.name),
        formatDesc: [].concat(...((bi.formats || []).map((f) => f.descriptions || []))),
        formatText: (bi.formats || []).map((f) => f.text || "").filter(Boolean).join(", "),
        added: it.date_added || "",
        folder_id: it.folder_id,
        folder: folderName[it.folder_id] || "",
        notes: note,
      });
    }
    page++;
    if (page <= pages) await sleep(1200); // pace under Discogs' 60/min
  } while (page <= pages);

  if (!out.length) throw new Error("No records pulled — aborting so we don't overwrite a good snapshot with an empty one.");

  const payload = JSON.stringify({ ok: true, count: out.length, updated: new Date().toISOString(), records: out });
  const push = await fetch(WORKER_URL + "/api/collection", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Upload-Key": UPLOAD_KEY },
    body: payload,
  });
  const res = await push.json().catch(() => ({}));
  if (!push.ok || !res.ok) throw new Error("Push to Worker failed: HTTP " + push.status + " " + JSON.stringify(res));
  console.log("Pushed " + out.length + " records to the Worker.");
}

main().catch((e) => { console.error(String(e && e.message || e)); process.exit(1); });
