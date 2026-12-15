// What the local server (bookemb/shelf_app.py) did, done in the browser: keep shelves in localStorage and answer the
// same questions the JSON API answered. The model itself runs in a worker (worker.js), so scoring never blocks the page.
import { shelfOrder } from "./engine.js";

const KEY = "bookemb.shelves.v1", K = 6;

export async function boot(base = "./") {
  const need = async (name, how) => { const r = await fetch(base + name); if (!r.ok) throw new Error(`could not load ${name}`); return r[how](); };
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" }), waiting = new Map();
  let next = 0;
  worker.onmessage = e => { const { id, result, error } = e.data, w = waiting.get(id); waiting.delete(id); error ? w.reject(new Error(error)) : w.resolve(result); };
  worker.onerror = e => { for (const w of waiting.values()) w.reject(new Error(e.message || "the scoring worker failed")); waiting.clear(); };
  const call = (method, args) => new Promise((resolve, reject) => { waiting.set(++next, { resolve, reject }); worker.postMessage({ id: next, method, args }); });
  const init = call("init", { base: new URL(base, location.href).href });     // vectors download and decode while books.json loads
  const books = await need("books.json", "json");
  await init;
  await call("authors", { author: Int32Array.from(books.author) });
  return new App(call, books);
}

class App {
  constructor(call, B) {
    this.call = call; this.B = B; this.n = B.title.length;
    this.searchText = B.title.map((t, i) => `${t} ${B.authors[i] || ""}`.toLowerCase());
    this.popOrder = Array.from({ length: this.n }, (_, i) => i).sort((a, b) => B.pop[b] - B.pop[a]);
    this.index = new Map(B.gid.map((g, i) => [g, i]));               // shelves are saved by stable book id, not by position
    const ids = l => (l || []).map(g => this.index.get(g)).filter(i => i !== undefined);
    let saved = null; try { saved = JSON.parse(localStorage.getItem(KEY)); } catch (e) { /* start fresh */ }
    this.state = (saved && saved.shelves || []).map(s => ({
      id: s.id, name: s.name, rows: (s.rows || []).map(ids).filter(r => r.length), want: ids(s.want), rejected: ids(s.rejected),
      shown: Object.fromEntries(Object.entries(s.shown || {}).filter(([g]) => this.index.has(+g)).map(([g, c]) => [this.index.get(+g), c])),
      seed: s.seed || 0, prefer_unread: !!s.prefer_unread,
    }));
    if (!this.state.length) this.create("My shelf");
  }
  save() {
    const g = l => l.map(i => this.B.gid[i]);
    localStorage.setItem(KEY, JSON.stringify({ shelves: this.state.map(s => ({
      ...s, rows: s.rows.map(g), want: g(s.want), rejected: g(s.rejected),
      shown: Object.fromEntries(Object.entries(s.shown).map(([i, c]) => [this.B.gid[i], c])),
    })) }));
  }

  // ---- books
  book(i, extra = {}) {
    const B = this.B, img = B.img[i];
    return { id: i, title: B.title[i], authors: B.authors[i] || "", year: B.year[i], rating: B.rating[i],
             img: img ? (img.startsWith("http") ? img : B.img_prefix + img) : null, ...extra };
  }
  search(q, limit = 12) {
    const words = q.toLowerCase().trim().split(/\s+/).filter(Boolean), out = [];
    if (!words.length) return out;
    for (const i of this.popOrder) {
      const text = this.searchText[i];
      if (words.every(w => text.includes(w))) { out.push(this.book(i)); if (out.length >= limit) break; }
    }
    return out;
  }

  // ---- shelves
  shelves() { return this.state.map(s => ({ id: s.id, name: s.name, n: s.rows.flat().length })); }
  create(name) {
    const sh = { id: Math.random().toString(16).slice(2, 10), name: (name || "Shelf").slice(0, 80), rows: [], want: [], rejected: [], shown: {}, seed: 0, prefer_unread: false };
    this.state.push(sh); this.save();
    return sh;
  }
  remove(id) {
    this.state = this.state.filter(s => s.id !== id);
    if (!this.state.length) this.create("My shelf");
    this.save();
  }
  get(id) { const sh = this.state.find(s => s.id === id) || this.state[0]; return sh; }
  async update(id, body = {}) {
    const sh = this.get(id), n = this.n, seen = new Set();
    const clean = l => (l || []).map(Number).filter(b => Number.isInteger(b) && b >= 0 && b < n && !seen.has(b) && seen.add(b));
    if (body.name) sh.name = String(body.name).slice(0, 80);
    if ("prefer_unread" in body) sh.prefer_unread = !!body.prefer_unread;
    if (body.rows) {
      sh.rows = body.rows.map(clean).filter(r => r.length);
      sh.want = clean(body.want); sh.rejected = clean(body.rejected);
    }
    this.save();
    const out = await this.view(sh, body.keep || [], body.ignored || []);
    this.save();
    return out;
  }
  // Everything the page needs for one shelf, with a batch of books to show.
  async view(sh, keep = [], ignored = []) {
    for (const b of ignored) sh.shown[b] = (sh.shown[b] || 0) + 1;
    const order = shelfOrder(sh.rows), has = order.length + sh.want.length > 0;
    const otherRead = this.state.filter(s => s.id !== sh.id).flatMap(s => s.rows.flat());
    sh.seed += 1;
    const view = { rows: sh.rows.map(r => r.slice()), want: sh.want.slice(), rejected: sh.rejected.slice() };   // as scored, whatever happens meanwhile
    const r = await this.call("recommend", { ...view, opts: { otherRead, shown: { ...sh.shown }, k: K, seed: sh.seed, keep: keep.map(Number), preferUnread: sh.prefer_unread } });
    const dec = ids => ids.map(b => this.book(b, { fit: r.fit[b], enjoy: r.enjoy[b] }));
    return { id: sh.id, name: sh.name, prefer_unread: sh.prefer_unread, rows: view.rows.map(dec), want: dec(view.want), rejected: dec(view.rejected),
             recs: r.picks.map(p => this.book(p.id, p)), summary: this.summary(r.nFit, r.best, has) };
  }
  // How many books fit, and the tags most over-represented among the best-fitting ones (`best`, from the worker).
  summary(nFit, best, has) {
    if (!has || !this.B.tags) return { n_fit: nFit, tags: [] };
    const count = new Map();
    for (const i of best) for (const t of this.B.tags[i]) count.set(t, (count.get(t) || 0) + 1);
    return { n_fit: nFit, tags: [...count].filter(([, c]) => c >= best.length * 0.25).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t]) => this.B.tag_names[t]) };
  }

  // ---- map
  mapMeta() {
    const B = this.B;
    return { title: B.title, author: B.authors, year: B.year, rating: B.rating, pop: B.pop, genre: B.genre, genres: B.genres,
             img: B.img.map(u => u ? (u.startsWith("http") ? u : B.img_prefix + u) : null) };
  }
  // The map's coordinates for one shelf: see mapView in worker.js for what layout and mode mean.
  async mapView(id, weight, layout = "pca", mode = "away", wantZ = true) {
    const sh = this.get(id), view = { rows: sh.rows.map(r => r.slice()), want: sh.want.slice(), rejected: sh.rejected.slice() };
    const r = await this.call("mapView", { ...view, weight: Math.min(Math.max(weight, 0), 1), layout, mode, wantZ });
    return { id: sh.id, name: sh.name, ...view, fit: r.fit, xyz: r.xyz, share: r.share, layout, mode };
  }
}
