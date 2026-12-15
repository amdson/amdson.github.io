// The model lives here, off the page's thread: scoring 25,000 books takes tens of milliseconds, and the page
// should keep painting and dragging meanwhile. app.js sends { id, method, args } and gets { id, result | error } back.
import { Model, parsePack, shelfOrder, SIG } from "./engine.js";

let model = null, layout = null;

const methods = {
  async init({ base }) {
    const r = await fetch(base + "vectors.bin");
    if (!r.ok) throw new Error("could not load vectors.bin");
    const pack = parsePack(await r.arrayBuffer());
    model = new Model(pack); layout = pack.layout;
    return { result: { n: model.n, version: pack.version } };
  },
  authors({ author }) { model.authors = author; return { result: true }; },
  // A batch of books to show, plus the scores the page displays for the books already placed.
  recommend({ rows, want, rejected, opts }) {
    const n = model.n, r = model.recommend(rows, want, rejected, opts), has = rows.flat().length + want.length > 0;
    const fit = has ? Float32Array.from(r.fit) : new Float32Array(n), enjoy = Float32Array.from(r.enjoy);
    let nFit = 0; for (let i = 0; i < n; i++) if (fit[i] > 0.5) nFit++;
    const best = has ? Array.from({ length: n }, (_, i) => i).sort((a, b) => fit[b] - fit[a]).slice(0, 60) : [];
    return { result: { picks: r.picks, fit, enjoy, nFit, best }, transfer: [fit.buffer, enjoy.buffer] };
  },
  // layout: "pca" or "umap". mode (how the shelf shapes a PCA): "away" = distances in the shelf's Gaussian, axes about
  // its centre; "metric" = the same normalisation, ordinary PCA; "weight" = weight the shelf's books when choosing axes.
  mapView({ rows, want, rejected, weight, layout: lay, mode, wantZ }) {
    const n = model.n, order = shelfOrder(rows), has = order.length + want.length > 0, fit = new Float32Array(n);
    if (has) { const l = model.fitLogit(order, want, rejected); for (let i = 0; i < n; i++) fit[i] = SIG(l[i]); }
    let pr = { xyz: new Float32Array(3 * n), share: [0, 0, 0] };
    if (lay !== "umap" || wantZ) pr = mode === "weight" ? model.projection(order, Math.min(weight, 0.99)) : model.projectionMetric(order, want, weight, mode === "away" ? "shelf" : "data");
    if (lay === "umap") {                              // saved layout, area-expanded around the shelf; depth from the PCA
      const xy = model.warpUmap(layout, [...order, ...want], weight, fit);
      for (let i = 0; i < n; i++) { pr.xyz[3 * i] = xy[2 * i]; pr.xyz[3 * i + 1] = xy[2 * i + 1]; }
    }
    return { result: { xyz: pr.xyz, share: pr.share, fit }, transfer: [pr.xyz.buffer, fit.buffer] };
  },
};

let queue = Promise.resolve();                         // one request at a time, in order (init is asynchronous)
self.onmessage = e => {
  const { id, method, args } = e.data;
  queue = queue.then(async () => {
    try { const { result, transfer } = await methods[method](args); self.postMessage({ id, result }, transfer || []); }
    catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
  });
};
