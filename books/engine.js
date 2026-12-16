// Shelf model in the browser: the same maths as bookemb/shelf.py, over the int8 pack written by
// `python -m bookemb.web --export`. No DOM here, so it also runs in a bare JS shell for testing.
//
// Catalogue-sized work is kept to O(n * d) per query: the theme covariance is identity plus a rank-m
// term (m = books on the shelf), so its inverse and determinant come from an m x m Cholesky factor.

const SIG = x => 1 / (1 + Math.exp(-Math.min(40, Math.max(-40, x))));
const NDTR = x => {
  const ax = Math.abs(x) * 0.7071067811865475, t = 1 / (1 + 0.3275911 * ax);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erfc = poly * Math.exp(-ax * ax);
  return x >= 0 ? 1 - 0.5 * erfc : 0.5 * erfc;
};
const softplusNeg = z => Math.max(-z, 0) + Math.log1p(Math.exp(-Math.abs(z)));      // log(1 + e^-z)

// Top-k indices of `arr` by descending value, breaking ties by smaller index (matches np.argsort(-arr, kind="stable")[:k]).
function topKIdx(arr, n, k) {
  k = Math.min(k, n);
  if (k <= 0) return new Uint32Array(0);
  const hIdx = new Uint32Array(k), hVal = new Float64Array(k);
  let size = 0;
  const worse = (va, ia, vb, ib) => va < vb || (va === vb && ia > ib);
  const siftUp = i => {
    while (i > 0) {
      const par = (i - 1) >> 1;
      if (!worse(hVal[i], hIdx[i], hVal[par], hIdx[par])) break;
      const tv = hVal[i], ti = hIdx[i]; hVal[i] = hVal[par]; hIdx[i] = hIdx[par]; hVal[par] = tv; hIdx[par] = ti;
      i = par;
    }
  };
  const siftDown = i => {
    for (;;) {
      let l = (i << 1) + 1, r = l + 1, w = i;
      if (l < size && worse(hVal[l], hIdx[l], hVal[w], hIdx[w])) w = l;
      if (r < size && worse(hVal[r], hIdx[r], hVal[w], hIdx[w])) w = r;
      if (w === i) break;
      const tv = hVal[i], ti = hIdx[i]; hVal[i] = hVal[w]; hIdx[i] = hIdx[w]; hVal[w] = tv; hIdx[w] = ti;
      i = w;
    }
  };
  for (let i = 0; i < n; i++) {
    const v = arr[i];
    if (size < k) { hVal[size] = v; hIdx[size] = i; siftUp(size++); }
    else if (worse(hVal[0], hIdx[0], v, i)) { hVal[0] = v; hIdx[0] = i; siftDown(0); }
  }
  return hIdx.sort((a, b) => arr[b] - arr[a] || a - b);
}

// Small, closure-free kernel for empty-shelf cosine diversity.
function fadeRawPass(X, div, n, t, b) {
  const xb = b * t, invT = 1 / t;
  for (let j = 0; j < n; j++) {
    let s = 0; const xj = j * t;
    for (let c = 0; c < t; c++) s += X[xj + c] * X[xb + c];
    const f = 1 - Math.min(Math.max(s * invT, 0), 0.999);
    if (f < div[j]) div[j] = f;
  }
}

// Small, closure-free kernel for the NIW Bartlett quadratic forms (stays well inside JS FTL/TurboFan JIT limits).
function niwParticlePass(LwT, YA, uS, x2A, uRej, Es, uwNov, dShelf, phiS, Us, Vs, nEval, t, S, s, invScaleDf, halfLd, fitA, fitC, enjoyScale) {
  for (let i = 0; i < nEval; i++) {
    let q = 0;
    const yOff = i * t;
    for (let r = 0; r < t; r++) {
      let acc = -uS[r];
      const row = r * t;
      let c = r;
      for (; c + 3 < t; c += 4) {
        acc += LwT[row + c] * YA[yOff + c] + LwT[row + c + 1] * YA[yOff + c + 1]
             + LwT[row + c + 2] * YA[yOff + c + 2] + LwT[row + c + 3] * YA[yOff + c + 3];
      }
      for (; c < t; c++) acc += LwT[row + c] * YA[yOff + c];
      q += acc * acc;
    }
    const llr = -0.5 * q * invScaleDf - halfLd + 0.5 * x2A[i];
    const idx = i * S + s;
    const ph = SIG(fitA * llr + fitC + uRej[i]);
    const uVal = ph * SIG(enjoyScale * Es[idx]) * uwNov[i];
    phiS[idx] = ph;
    Us[idx] = uVal;
    Vs[idx] = uVal * dShelf[i];
  }
}

// Small, closure-free kernel for 3-outcome decision-relevant variance gain across active contenders.
function vidsGvarPass(candPos, act, phiS, Es, Vs, vBar, wContend, gAll, S, invSigY) {
  const nCand = candPos.length, nAct = act.length, invS = 1 / S;
  const L0 = new Float64Array(S), L1 = new Float64Array(S), L2 = new Float64Array(S);
  for (let ci = 0; ci < nCand; ci++) {
    const pos = candPos[ci], base = pos * S;
    let s0 = 0, s1 = 0, s2 = 0;
    for (let s = 0; s < S; s++) {
      const ph = phiS[base + s], ps = NDTR(Es[base + s] * invSigY);
      const l0 = 1 - ph, l1 = ph * (1 - ps), l2 = ph * ps;
      L0[s] = l0; L1[s] = l1; L2[s] = l2; s0 += l0; s1 += l1; s2 += l2;
    }
    const p0 = Math.max(s0 * invS, 1e-9), p1 = Math.max(s1 * invS, 1e-9), p2 = Math.max(s2 * invS, 1e-9);
    const ip0 = invS / p0, ip1 = invS / p1, ip2 = invS / p2;
    let gv = 0;
    for (let ai = 0; ai < nAct; ai++) {
      const j = act[ai], vjBase = j * S, vb = vBar[j], wj = wContend[j];
      let m0 = 0, m1 = 0, m2 = 0;
      for (let s = 0; s < S; s++) { const v = Vs[vjBase + s]; m0 += L0[s] * v; m1 += L1[s] * v; m2 += L2[s] * v; }
      const d0 = m0 * ip0 - vb, d1 = m1 * ip1 - vb, d2 = m2 * ip2 - vb;
      gv += wj * (p0 * d0 * d0 + p1 * d1 * d1 + p2 * d2 * d2);
    }
    gAll[pos] = gv;
  }
}

// ---- small dense linear algebra (row-major Float64Array)
function cholesky(A, n) {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) for (let j = 0; j <= i; j++) {
    let s = A[i * n + j];
    for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
    if (i === j) { if (!(s > 0)) throw new Error("matrix is not positive definite"); L[i * n + i] = Math.sqrt(s); }
    else L[i * n + j] = s / L[j * n + j];
  }
  return L;
}
function solveLower(L, n, b) {                       // L x = b
  const x = Float64Array.from(b);
  for (let i = 0; i < n; i++) { let s = x[i]; for (let k = 0; k < i; k++) s -= L[i * n + k] * x[k]; x[i] = s / L[i * n + i]; }
  return x;
}
function solveUpper(L, n, b) {                       // L^T x = b
  const x = Float64Array.from(b);
  for (let i = n - 1; i >= 0; i--) { let s = x[i]; for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k]; x[i] = s / L[i * n + i]; }
  return x;
}
const cholSolve = (L, n, b) => solveUpper(L, n, solveLower(L, n, b));
function inverse(A, n) {
  const L = cholesky(A, n), out = new Float64Array(n * n), e = new Float64Array(n);
  for (let j = 0; j < n; j++) { e.fill(0); e[j] = 1; const col = cholSolve(L, n, e); for (let i = 0; i < n; i++) out[i * n + j] = col[i]; }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) out[i * n + j] = out[j * n + i] = 0.5 * (out[i * n + j] + out[j * n + i]);
  return out;
}

// Eigen-decomposition of a symmetric matrix (cyclic Jacobi). Returns values, largest first, and vectors as columns.
function eigSym(A, n) {
  const a = Float64Array.from(A), v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0, diag = 0;
    for (let i = 0; i < n; i++) { diag += a[i * n + i] ** 2; for (let j = 0; j < i; j++) off += a[i * n + j] ** 2; }
    if (off <= 1e-26 * (diag + off)) break;
    for (let p = 0; p < n - 1; p++) for (let q = p + 1; q < n; q++) {
      const apq = a[p * n + q];
      if (Math.abs(apq) < 1e-300) continue;
      const th = (a[q * n + q] - a[p * n + p]) / (2 * apq), t = (th >= 0 ? 1 : -1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const x = a[k * n + p], y = a[k * n + q]; a[k * n + p] = c * x - s * y; a[k * n + q] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = a[p * n + k], y = a[q * n + k]; a[p * n + k] = c * x - s * y; a[q * n + k] = s * x + c * y; }
      for (let k = 0; k < n; k++) { const x = v[k * n + p], y = v[k * n + q]; v[k * n + p] = c * x - s * y; v[k * n + q] = s * x + c * y; }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[j * n + j] - a[i * n + i]);
  const vals = Float64Array.from(order, i => a[i * n + i]), vecs = new Float64Array(n * n);
  order.forEach((src, k) => { for (let i = 0; i < n; i++) vecs[i * n + k] = v[i * n + src]; });
  return { vals, vecs };
}

function makeRng(seed) {                             // mulberry32 + Box-Muller
  let a = (seed >>> 0) || 1, spare = null;
  const uniform = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const normal = () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const r = Math.sqrt(-2 * Math.log(1 - uniform())), th = 6.283185307179586 * uniform();
    spare = r * Math.sin(th); return r * Math.cos(th);
  };
  return { uniform, normal, normals: n => Float64Array.from({ length: n }, normal) };
}

// ---- the binary pack: "BKMB", uint32 header length, header JSON (ASCII), then 8-byte-aligned sections
const TYPES = { int8: Int8Array, uint8: Uint8Array, int32: Int32Array, uint32: Uint32Array, float32: Float32Array, float64: Float64Array };
export function parsePack(buf) {
  const bytes = new Uint8Array(buf), dv = new DataView(buf);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "BKMB") throw new Error("not a bookemb pack");
  const hlen = dv.getUint32(4, true);
  let text = ""; for (let i = 0; i < hlen; i += 8192) text += String.fromCharCode.apply(null, bytes.subarray(8 + i, 8 + Math.min(hlen, i + 8192)));
  const header = JSON.parse(text), base = Math.ceil((8 + hlen) / 8) * 8, pack = { ...header };
  for (const s of header.sections) pack[s.name] = new TYPES[s.dtype](buf, base + s.offset, s.length);
  return pack;
}

export const shelfOrder = rows => rows.slice().reverse().flat();          // worst to best: bottom row first

export class Model {
  constructor(pack) {
    const n = this.n = pack.n, d = this.d = pack.d, t = this.t = pack.theme_dim;
    this.p = pack.params;
    this.quality = pack.quality; this.popularity = pack.popularity; this.QtQ = Float64Array.from(pack.qtq);
    this.priorCov = Float64Array.from(pack.prior_cov);
    this.priorPrec = inverse(this.priorCov, d); this._LPrior = cholesky(this.priorPrec, d);
    this._themeW = pack.theme_w;
    this.authors = pack.author || null;                                  // Int32Array, -1 = unknown
    // decode item vectors, then the whitened theme space: unit direction -> centre -> project -> unit length * sqrt(t)
    const Q = this.Q = new Float32Array(n * d), X = this.X = new Float32Array(n * t), x2 = this.x2 = new Float32Array(n);
    const { codes, norms, scale, theme_mean: mean, theme_w: W } = pack, z = new Float64Array(d), x = new Float64Array(t), rt = Math.sqrt(t);
    for (let i = 0; i < n; i++) {
      let q2 = 0;
      for (let j = 0; j < d; j++) { const v = codes[i * d + j] * scale[j] * norms[i]; Q[i * d + j] = v; q2 += v * v; }
      const inv = 1 / Math.max(Math.sqrt(q2), 1e-9);
      for (let j = 0; j < d; j++) z[j] = Q[i * d + j] * inv - mean[j];
      x.fill(0);
      for (let j = 0; j < d; j++) { const zj = z[j], row = j * t; for (let c = 0; c < t; c++) x[c] += zj * W[row + c]; }
      let s = 0; for (let c = 0; c < t; c++) s += x[c] * x[c];
      const f = rt / Math.sqrt(s); s = 0;
      for (let c = 0; c < t; c++) { const v = X[i * t + c] = x[c] * f; s += v * v; }
      x2[i] = s;
    }
  }

  // ---------------------------------------------------------------- theme
  // Posterior theme Gaussian. Sigma = c (I + U+^T U+ - U-^T U-): the first `mp` rows of U are the shelf and
  // want-to-read books, the last `r` the rejected ones.
  // A rejected book is a negative sample: the gradient of log(1 - p(fits)) with respect to the theme is that of
  // a sample with weight minus p(fits). So a book that fitted well pulls the centre away from itself and narrows
  // the theme along the direction it lies in, and one that never fitted changes nothing. One such step is taken
  // from the theme of the placed books; negative weight is capped so the mean keeps at least half its positive
  // weight and the covariance stays positive definite.
  theme(shelf, want = [], rejected = []) {
    const p = this.p, t = this.t, X = this.X, x2 = this.x2, ids = [...shelf, ...want], mp = ids.length;
    const w = ids.map((_, a) => a < shelf.length ? 1 : p.w_want), nu0 = p.nu0 > 0 ? p.nu0 : t + 2, sum = new Float64Array(t);
    let swm = 0, swc = 0;
    ids.forEach((b, a) => { const wm = p.w_mean * w[a]; swm += wm; swc += p.w_cov * w[a]; for (let k = 0; k < t; k++) sum[k] += wm * X[b * t + k]; });
    // the placed books about a centre: rows of U+, the Cholesky factor of I + U+ U+^T, and v -> v^T (I + U+^T U+)^-1 v
    const placed = (mu, extra) => {
      const U = new Float64Array((mp + extra) * t), M = new Float64Array(mp * mp);
      ids.forEach((b, a) => { const f = Math.sqrt(p.w_cov * w[a] / nu0); for (let k = 0; k < t; k++) U[a * t + k] = f * (X[b * t + k] - mu[k]); });
      for (let a = 0; a < mp; a++) for (let b = 0; b <= a; b++) {
        let v = a === b ? 1 : 0; for (let k = 0; k < t; k++) v += U[a * t + k] * U[b * t + k];
        M[a * mp + b] = M[b * mp + a] = v;
      }
      const Lm = cholesky(M, mp);
      const along = v => { const u = new Float64Array(mp); for (let a = 0; a < mp; a++) { let q = 0; for (let k = 0; k < t; k++) q += U[a * t + k] * v[k]; u[a] = q; } return solveLower(Lm, mp, u); };
      const quad = v => { let q = 0; for (let k = 0; k < t; k++) q += v[k] * v[k]; for (const a of along(v)) q -= a * a; return q; };
      let logdet = 0; for (let a = 0; a < mp; a++) logdet += 2 * Math.log(Lm[a * mp + a]);
      return { U, Lm, along, quad, logdet };
    };
    const offset = (b, mu) => { const v = new Float64Array(t); for (let k = 0; k < t; k++) v[k] = X[b * t + k] - mu[k]; return v; };
    let mu = sum.map(v => v / (1 + swm)), nMean = 1 + swm, nCov = nu0 + swc, rej = [], gc = [];
    if (mp && rejected.length && p.neg_weight > 0) {
      const P0 = placed(mu, 0), c0 = nu0 / nCov;
      const g = rejected.map(b => p.neg_weight * SIG(p.fit_a * (-0.5 * P0.quad(offset(b, mu)) / c0 - 0.5 * (t * Math.log(c0) + P0.logdet) + 0.5 * x2[b]) + p.fit_c));
      let gsum = 0; for (const v of g) gsum += v;
      if (gsum > 0) {
        const sm = Math.min(1, 0.5 * swm / (p.w_mean * gsum)), top = Float64Array.from(sum);
        rejected.forEach((b, j) => { for (let k = 0; k < t; k++) top[k] -= sm * p.w_mean * g[j] * X[b * t + k]; });
        nMean = 1 + swm - sm * p.w_mean * gsum; mu = top.map(v => v / nMean); rej = rejected; gc = g.map(v => p.w_cov * v);
      }
    }
    const r = rej.length, P = placed(mu, r), { U, Lm } = P, m = mp + r;
    let logdet = P.logdet, Ln = null, G = null;
    if (r) {
      const off = rej.map(b => offset(b, mu)); let tau = 0, gsum = 0;
      off.forEach((v, j) => { tau += gc[j] * P.quad(v) / nu0; gsum += gc[j]; });
      const sc = Math.min(1, 0.5 / Math.max(tau, 1e-300), 0.5 * nCov / gsum);
      off.forEach((v, j) => { const f = Math.sqrt(sc * gc[j] / nu0); for (let k = 0; k < t; k++) U[(mp + j) * t + k] = f * v[k]; });
      nCov -= sc * gsum;
      // G = Lm^-1 U+ U-^T, and the Cholesky factor of N = I - U- (I + U+^T U+)^-1 U-^T
      G = new Float64Array(mp * r); const N = new Float64Array(r * r), cols = [];
      for (let j = 0; j < r; j++) { const a = P.along(U.subarray((mp + j) * t, (mp + j + 1) * t)); cols.push(a); for (let k = 0; k < mp; k++) G[k * r + j] = a[k]; }
      for (let i = 0; i < r; i++) for (let j = 0; j <= i; j++) {
        let v = 0; for (let k = 0; k < t; k++) v += U[(mp + i) * t + k] * U[(mp + j) * t + k];
        for (let k = 0; k < mp; k++) v -= cols[i][k] * cols[j][k];
        N[i * r + j] = N[j * r + i] = (i === j ? 1 : 0) - v;
      }
      Ln = cholesky(N, r);
      for (let j = 0; j < r; j++) logdet += 2 * Math.log(Ln[j * r + j]);
    }
    const c = nu0 / nCov;
    let sw = 0; for (const v of w) sw += v;
    return { mu, U, Lm, Ln, G, c, logdet: logdet + t * Math.log(c), m, mp, r, sw, kappa: p.centre_kappa0 + p.centre_kappa * sw };
  }
  // u = U v  ->  the m numbers a with  v^T Sigma^-1 v = (|v|^2 - sum a+^2 + sum a-^2) / c   (in place)
  _along(th, u) {
    const { Lm, Ln, G, mp, r } = th;
    for (let a = 0; a < mp; a++) { let s = u[a]; for (let k = 0; k < a; k++) s -= Lm[a * mp + k] * u[k]; u[a] = s / Lm[a * mp + a]; }
    for (let j = 0; j < r; j++) {
      let s = u[mp + j]; for (let k = 0; k < mp; k++) s -= G[k * r + j] * u[k];
      for (let l = 0; l < j; l++) s -= Ln[j * r + l] * u[mp + l];
      u[mp + j] = s / Ln[j * r + j];
    }
    return u;
  }
  // Those numbers for every book: everything catalogue-sized that depends on the covariance.
  _scan(th) {
    const { n, t, X } = this, { U, m } = th, A = new Float32Array(n * m), g = new Float64Array(m);
    for (let i = 0; i < n; i++) {
      const xi = i * t;
      for (let a = 0; a < m; a++) { let s = 0; const ua = a * t; for (let c = 0; c < t; c++) s += U[ua + c] * X[xi + c]; g[a] = s; }
      this._along(th, g);
      for (let a = 0; a < m; a++) A[i * m + a] = g[a];
    }
    return A;
  }
  // log N(x; theme at mean mu) - log N(x; does-not-fit) for every book, for several means in one pass over
  // the catalogue (each book's row is read once and reused for every mean).
  _llrMany(th, A, mus) {
    const { n, t, X, x2 } = this, { U, m, mp, c, logdet } = th, S = mus.length;
    const amu = mus.map(mu => { const u = new Float64Array(m); for (let a = 0; a < m; a++) { let s = 0; for (let k = 0; k < t; k++) s += U[a * t + k] * mu[k]; u[a] = s; } return this._along(th, u); });
    const mu2 = mus.map(mu => { let s = 0; for (let k = 0; k < t; k++) s += mu[k] * mu[k]; return s; });
    const out = mus.map(() => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      const xi = i * t, ai = i * m, h = x2[i];
      for (let s = 0; s < S; s++) {
        const mu = mus[s], am = amu[s]; let xm = 0, q = 0;
        for (let k = 0; k < t; k++) xm += X[xi + k] * mu[k];
        for (let a = 0; a < mp; a++) { const v = A[ai + a] - am[a]; q += v * v; }
        for (let a = mp; a < m; a++) { const v = A[ai + a] - am[a]; q -= v * v; }
        out[s][i] = -0.5 * (h - 2 * xm + mu2[s] - q) / c - 0.5 * logdet + 0.5 * h;
      }
    }
    return out;
  }
  _llr(th, A, mu) { return this._llrMany(th, A, [mu])[0]; }
  // Everything about the theme that depends only on which books are placed. Kept until the shelf changes, so
  // asking for another batch (or moving the map slider) does not redo the catalogue scans.
  _themeState(shelf, want, rejected) {
    const key = JSON.stringify([shelf, want, rejected]);
    if (this._ts && this._ts.key === key) return this._ts;
    const { n, t, p } = this, th = this.theme(shelf, want, rejected), A = this._scan(th);
    const logit = this._llr(th, A, th.mu), fit = new Float64Array(n);
    for (let i = 0; i < n; i++) { logit[i] = p.fit_a * logit[i] + p.fit_c; fit[i] = SIG(logit[i]); }
    return this._ts = { key, th, A, logit, fit };
  }
  // Logit of "belongs on the shelf", for every book. The array is cached: do not write to it.
  fitLogit(shelf, want = [], rejected = []) { return this._themeState(shelf, want, rejected).logit; }

  // ---------------------------------------------------------------- reward (Bayesian Bradley-Terry)
  static pairs(rows, inRowWeight) {
    const hi = [], lo = [], w = []; let m = 0;
    for (const r of rows) m += r.length;
    rows.forEach((row, r1) => {
      for (let r2 = r1 + 1; r2 < rows.length; r2++) for (const a of row) for (const b of rows[r2]) { hi.push(a); lo.push(b); w.push(1 / m); }
      if (inRowWeight > 0) for (let i = 0; i < row.length; i++) for (let j = i + 1; j < row.length; j++) { hi.push(row[j]); lo.push(row[i]); w.push(inRowWeight / m); }
    });
    return { hi, lo, w };
  }
  // MAP taste vector w and the Cholesky factor of the posterior precision H (covariance = H^-1).
  reward(rows, precScale = 1) {
    const { d, Q, p, quality } = this, ids = shelfOrder(rows), cq = new Float64Array(d);
    let cb = 0;
    for (const b of ids) { cb += quality[b] / ids.length; for (let j = 0; j < d; j++) cq[j] += Q[b * d + j] / ids.length; }
    const { hi, lo, w: wp } = Model.pairs(rows, p.in_row_weight), P = hi.length, w = new Float64Array(d);
    if (!P) {
      const LH = precScale === 1 ? this._LPrior : this._LPrior.map(v => v * Math.sqrt(precScale));
      return { cq, cb, w, LH };
    }
    const D = new Float64Array(P * d), db = new Float64Array(P), beta = p.bt_beta, prec = this.priorPrec;
    for (let k = 0; k < P; k++) { db[k] = p.quality_gain * (quality[hi[k]] - quality[lo[k]]); for (let j = 0; j < d; j++) D[k * d + j] = Q[hi[k] * d + j] - Q[lo[k] * d + j]; }
    const precDot = v => { const o = new Float64Array(d); for (let i = 0; i < d; i++) { let s = 0; for (let j = 0; j < d; j++) s += prec[i * d + j] * v[j]; o[i] = s * precScale; } return o; };
    const obj = v => {
      const z = new Float64Array(P); let val = 0;
      for (let k = 0; k < P; k++) { let s = db[k]; for (let j = 0; j < d; j++) s += D[k * d + j] * v[j]; z[k] = beta * s; val += wp[k] * softplusNeg(z[k]); }
      const pv = precDot(v); for (let j = 0; j < d; j++) val += 0.5 * v[j] * pv[j];
      return [val, z];
    };
    const hessian = z => {
      const H = new Float64Array(d * d);
      for (let i = 0; i < d * d; i++) H[i] = prec[i] * precScale;
      for (let k = 0; k < P; k++) {
        const pr = SIG(z[k]), cv = beta * beta * wp[k] * pr * (1 - pr), row = k * d;
        for (let i = 0; i < d; i++) { const f = cv * D[row + i]; if (f !== 0) for (let j = 0; j <= i; j++) H[i * d + j] += f * D[row + j]; }
      }
      for (let i = 0; i < d; i++) for (let j = 0; j < i; j++) H[j * d + i] = H[i * d + j];
      return H;
    };
    let cur, z, wv = w; [cur, z] = obj(wv);
    for (let it = 0; it < 25; it++) {
      const grad = precDot(wv); let gmax = 0;
      for (let k = 0; k < P; k++) { const f = beta * wp[k] * (SIG(z[k]) - 1); for (let j = 0; j < d; j++) grad[j] += f * D[k * d + j]; }
      for (let j = 0; j < d; j++) gmax = Math.max(gmax, Math.abs(grad[j]));
      if (gmax < 1e-8) break;
      const step = cholSolve(cholesky(hessian(z), d), d, grad);
      let size = 1, nw, nv, nz;
      for (let ls = 0; ls < 10; ls++) {
        nw = wv.map((v, j) => v - size * step[j]); [nv, nz] = obj(nw);
        if (nv <= cur + 1e-12) break;
        size *= 0.5;
      }
      wv = nw; cur = nv; z = nz;
    }
    return { cq, cb, w: wv, LH: cholesky(hessian(z), d) };
  }
  // Predicted score of every book relative to the shelf average, under each of several taste vectors (one pass).
  _enjoyMany(rw, ws) {
    const { n, d, Q, quality, p } = this, out = ws.map(() => new Float64Array(n));
    const off = ws.map(w => { let s = 0; for (let j = 0; j < d; j++) s += rw.cq[j] * w[j]; return s; });
    for (let i = 0; i < n; i++) {
      const qi = i * d, base = p.quality_gain * (quality[i] - rw.cb);
      for (let s = 0; s < ws.length; s++) { const w = ws[s]; let v = 0; for (let j = 0; j < d; j++) v += Q[qi + j] * w[j]; out[s][i] = base + v - off[s]; }
    }
    return out;
  }
  _enjoy(rw, w) { return this._enjoyMany(rw, [w])[0]; }
  // The taste posterior and the enjoyment it predicts, kept until the shelf's ranking changes.
  _rewardState(rows) {
    const key = JSON.stringify(rows);
    if (this._rs && this._rs.key === key) return this._rs;
    const rw = this.reward(rows), enjoy = this._enjoy(rw, rw.w);
    for (let i = 0; i < this.n; i++) enjoy[i] = SIG(this.p.enjoy_scale * enjoy[i]);
    return this._rs = { key, rw, enjoy };
  }
  enjoyment(rows) { const rw = this.reward(rows); return this._enjoy(rw, rw.w); }
  enjoymentSd(rw, i) {
    const d = this.d, f = new Float64Array(d);
    for (let j = 0; j < d; j++) f[j] = this.Q[i * d + j] - rw.cq[j];
    const y = solveLower(rw.LH, d, f); let s = 0; for (let j = 0; j < d; j++) s += y[j] * y[j];
    return Math.sqrt(s);
  }

  // ---------------------------------------------------------------- read
  readScore(known) {
    const { n, d, Q, p } = this, out = new Float64Array(n), m = known.length;
    if (!m) return out;
    const A = new Float64Array(d * d), b = new Float64Array(d), a0 = p.ials_alpha0, ridge = p.ials_lam * (m + a0 * n);
    for (const kb of known) for (let i = 0; i < d; i++) { const qi = Q[kb * d + i]; b[i] += qi; for (let j = 0; j <= i; j++) A[i * d + j] += (1 - a0) * qi * Q[kb * d + j]; }
    for (let i = 0; i < d; i++) { for (let j = 0; j < i; j++) { A[i * d + j] += a0 * this.QtQ[i * d + j]; A[j * d + i] = A[i * d + j]; } A[i * d + i] += a0 * this.QtQ[i * d + i] + ridge; }
    const u = cholSolve(cholesky(A, d), d, b);
    for (let i = 0; i < n; i++) { let s = 0; const qi = i * d; for (let j = 0; j < d; j++) s += Q[qi + j] * u[j]; out[i] = s; }
    return out;
  }
  readProb(known) {
    const [a, b, c] = this.p.read_coef, m = known.length;
    if (!m) return Float64Array.from(this.popularity);
    const s = this.readScore(known), lg = b * Math.log(m) + c;
    for (let i = 0; i < this.n; i++) s[i] = SIG(a * s[i] / m + lg);
    for (const kb of known) s[kb] = 1;
    return s;
  }

  // ---------------------------------------------------------------- sampler
  // Local Rejection GP posterior mean u_hat(i) <= 0 on shortlist A conditioned on rejected books J.
  _rejectionGp(A, rejected, lamRej) {
    const { t, p, X } = this, nA = A.length, r = rejected.length, out = new Float64Array(nA);
    if (!r || !(p.rej_gp_sigma > 0)) return out;
    const invT = 1 / t, scale = p.rej_gp_scale, invSig2 = 1 / (p.rej_gp_sigma * p.rej_gp_sigma);
    const Kjj = new Float64Array(r * r);
    for (let a = 0; a < r; a++) {
      const xa = rejected[a] * t;
      for (let b = 0; b <= a; b++) {
        let dot = 0; const xb = rejected[b] * t;
        for (let c = 0; c < t; c++) dot += X[xa + c] * X[xb + c];
        const v = Math.exp(-Math.max(1 - dot * invT, 0) / scale) + (a === b ? 1e-4 : 0);
        Kjj[a * r + b] = Kjj[b * r + a] = v;
      }
    }
    const L = cholesky(Kjj, r), P = new Float64Array(r * r), e = new Float64Array(r);
    for (let j = 0; j < r; j++) { e.fill(0); e[j] = 1; const col = cholSolve(L, r, e); for (let i = 0; i < r; i++) P[i * r + j] = col[i] * invSig2; }
    const u = new Float64Array(r), grad = new Float64Array(r), H = new Float64Array(r * r);
    for (let it = 0; it < 10; it++) {
      let gmax = 0;
      for (let i = 0; i < r; i++) {
        let pu = 0; for (let j = 0; j < r; j++) pu += P[i * r + j] * u[j];
        const pr = SIG(lamRej[i] + u[i]);
        grad[i] = -pr - pu; gmax = Math.max(gmax, Math.abs(grad[i]));
        for (let j = 0; j < r; j++) H[i * r + j] = P[i * r + j] + (i === j ? pr * (1 - pr) : 0);
      }
      if (gmax < 1e-7) break;
      const step = cholSolve(cholesky(H, r), r, grad);
      for (let i = 0; i < r; i++) u[i] += step[i];
    }
    const alpha = cholSolve(L, r, u);
    for (let i = 0; i < nA; i++) {
      const xi = A[i] * t; let s = 0;
      for (let j = 0; j < r; j++) {
        let dot = 0; const xj = rejected[j] * t;
        for (let c = 0; c < t; c++) dot += X[xi + c] * X[xj + c];
        s += Math.exp(-Math.max(1 - dot * invT, 0) / scale) * alpha[j];
      }
      out[i] = Math.min(s, 0);
    }
    return out;
  }

  // Exact sequential DPP / GP conditional variance d_i^2 = 1 - k_i^T (K_CC + Lam)^-1 k_i on shortlist A.
  _dppCoverage(RA, nA) {
    const t = this.t, pow = this.p.cov_power;
    const dVar = new Float64Array(nA).fill(1), vRows = [], vRefs = [], lRows = [];
    const kPair = (r1, r2) => { let s = 0; for (let c = 0; c < t; c++) s += r1[c] * r2[c]; return s > 0 ? s ** pow : 0; };
    const add = (rVec, noise) => {
      const m = vRefs.length, z = new Float64Array(m);
      let z2 = 0;
      for (let idx = 0; idx < m; idx++) {
        let s = kPair(rVec, vRefs[idx]); const lr = lRows[idx];
        for (let q = 0; q < idx; q++) s -= lr[q] * z[q];
        z[idx] = s / lr[idx]; z2 += z[idx] * z[idx];
      }
      const varPt = Math.max(1 - z2, 0) + noise, invS = 1 / Math.sqrt(varPt);
      const lRow = new Float64Array(m + 1); lRow.set(z); lRow[m] = Math.sqrt(varPt);
      const vNew = new Float64Array(nA);
      for (let i = 0; i < nA; i++) {
        let dot = 0; const off = i * t;
        for (let c = 0; c < t; c++) dot += RA[off + c] * rVec[c];
        let g = dot > 0 ? dot ** pow : 0;
        for (let idx = 0; idx < m; idx++) g -= z[idx] * vRows[idx][i];
        const vn = g * invS; vNew[i] = vn;
        const nv = dVar[i] - vn * vn; dVar[i] = nv > 1e-6 ? nv : 1e-6;
      }
      vRows.push(vNew); vRefs.push(Float64Array.from(rVec)); lRows.push(lRow);
    };
    return { dVar, add };
  }

  // Horizon-free 3-outcome particle Variance-IDS with NIW theme draws, Rejection GP, and DPP coverage.
  // Exact match to ShelfModel.recommend (bit-identical PRNG sequence via makeRng). Zero author labels.
  recommend(rows, want = [], rejected = [], { otherRead = [], shown = {}, k = 6, seed = 0, keep = [], preferUnread = false } = {}) {
    const { n, d, t, p, Q, X, x2, quality } = this;
    rows = rows.filter(r => r.length);
    const shelf = shelfOrder(rows), T = this._themeState(shelf, want, rejected), R = this._rewardState(rows), { th, logit, fit } = T, { rw, enjoy } = R, mu = th.mu;
    const known = [...shelf, ...otherRead], rkey = JSON.stringify(known);
    if (!this._rd || this._rd.key !== rkey) this._rd = { key: rkey, read: this.readProb(known) };
    const read = this._rd.read, haveShelf = shelf.length + want.length > 0;
    const u0 = new Float64Array(n);
    for (let i = 0; i < n; i++) u0[i] = (preferUnread ? 1 - read[i] : 1) * fit[i] * enjoy[i];

    const ok = new Uint8Array(n).fill(1), novelty = new Float64Array(n).fill(1), picks = [];
    for (const b of [...shelf, ...want, ...rejected]) ok[b] = 0;
    const shownEntries = [];
    for (const [bs, times] of Object.entries(shown)) {
      const b = +bs;
      if (b >= 0 && b < n && times > 0) { novelty[b] = p.shown_decay ** times; shownEntries.push([b, times]); }
    }

    const takeRecord = (i, value, gVar = null, kind = null) => {
      const rec = { id: i, kind: kind || (read[i] >= 0.5 ? "learn" : "rec"), fit: fit[i], read: read[i], enjoy: enjoy[i], enjoy_sd: this.enjoymentSd(rw, i), value };
      if (gVar !== null) rec.g_var = gVar;
      picks.push(rec); ok[i] = 0;
    };

    const keptValid = [];
    for (const i of keep) if (i >= 0 && i < n && ok[i] && picks.length < k) { takeRecord(i, u0[i]); keptValid.push(i); }

    // Empty shelf: well-known, theme-diverse books (zero author labels)
    if (!haveShelf) {
      if (picks.length < k && this.popularity) {
        const div = new Float64Array(n).fill(1);
        for (const b of keptValid) fadeRawPass(X, div, n, t, b);
        while (picks.length < k) {
          let bi = -1, bv = 0;
          for (let i = 0; i < n; i++) if (ok[i]) { const v = this.popularity[i] * novelty[i] * div[i]; if (v > bv) { bv = v; bi = i; } }
          if (bi < 0) break;
          takeRecord(bi, bv, null, "learn"); fadeRawPass(X, div, n, t, bi);
        }
      }
      return { picks, fit, enjoy, read };
    }
    if (picks.length >= k) return { picks, fit, enjoy, read };

    // --- VIDS with unbiased NIW theme draws, local Rejection GP, and DPP shelf/screen coverage ---
    const sharp = p.vids_fit_sharp, fitA = p.fit_a * sharp, fitC = p.fit_c * sharp;
    const invA = 1 / p.fit_a, kappa = th.kappa, invKappa = 1 / kappa;
    const up = new Float64Array(n); let nOk = 0;
    for (let i = 0; i < n; i++) {
      if (!ok[i]) { up[i] = -1; continue; }
      const ell = (logit[i] - p.fit_c) * invA, maha = Math.max(x2[i] - 2 * ell - th.logdet, 0);
      const upLogit = fitA * ell + fitC + fitA * 2 * Math.sqrt(maha * invKappa);
      up[i] = SIG(upLogit) * enjoy[i] * (preferUnread ? 1 - read[i] : 1) * novelty[i]; nOk++;
    }
    const nEval = Math.min(p.vids_shortlist, nOk);
    if (!nEval) return { picks, fit, enjoy, read };
    const A = topKIdx(up, n, nEval);

    // Narrow near-duplicate ignore decay on shortlist A
    const novA = new Float64Array(nEval);
    if (shownEntries.length && p.shown_near_scale > 0) {
      const invT = 1 / t, nScale = p.shown_near_scale;
      for (let i = 0; i < nEval; i++) {
        const xi = A[i] * t; let eff = 0;
        for (let s = 0; s < shownEntries.length; s++) {
          const [b, cnt] = shownEntries[s], xb = b * t; let dot = 0;
          for (let c = 0; c < t; c++) dot += X[xi + c] * X[xb + c];
          eff += cnt * Math.exp(-Math.max(1 - dot * invT, 0) / nScale);
        }
        novA[i] = p.shown_decay ** eff;
      }
    } else {
      for (let i = 0; i < nEval; i++) novA[i] = novelty[A[i]];
    }

    // Local Rejection GP conditioned on rejected books
    const lamRej = new Float64Array(rejected.length);
    for (let j = 0; j < rejected.length; j++) lamRej[j] = (logit[rejected[j]] - p.fit_c) * sharp + fitC;
    const uRej = this._rejectionGp(A, rejected, lamRej);

    // Centred unit vectors for DPP coverage (shelf + want + kept)
    const centredOne = b => {
      const v = new Float64Array(t), xb = b * t; let s = 0;
      for (let c = 0; c < t; c++) { const z = X[xb + c] - mu[c]; v[c] = z; s += z * z; }
      const inv = 1 / Math.max(Math.sqrt(s), 1e-9);
      for (let c = 0; c < t; c++) v[c] *= inv;
      return v;
    };
    const RA = new Float64Array(nEval * t);
    for (let i = 0; i < nEval; i++) RA.set(centredOne(A[i]), i * t);
    const { dVar, add: addCov } = this._dppCoverage(RA, nEval);
    for (const b of [...shelf, ...want]) addCov(centredOne(b), p.cov_lam_shelf);
    const dShelf = Float64Array.from(dVar);
    for (const b of keptValid) addCov(centredOne(b), p.cov_lam_screen);

    // Dense theme Sigma = c (I + U+^T U+ - U-^T U-) and its Cholesky L
    const Sig = new Float64Array(t * t), Uth = th.U, cTh = th.c;
    for (let a = 0; a < t; a++) Sig[a * t + a] = cTh;
    for (let row = 0; row < th.m; row++) {
      const sign = row < th.mp ? cTh : -cTh, base = row * t;
      for (let i = 0; i < t; i++) {
        const ui = sign * Uth[base + i];
        for (let j = 0; j <= i; j++) Sig[i * t + j] += ui * Uth[base + j];
      }
    }
    for (let i = 0; i < t; i++) for (let j = 0; j < i; j++) Sig[j * t + i] = Sig[i * t + j];
    const L = cholesky(Sig, t);
    let logdet = 0; for (let i = 0; i < t; i++) logdet += 2 * Math.log(L[i * t + i]);

    // Pre-whiten shortlisted books: YA[j] = L^-1 (X[A[j]] - mu)
    const YA = new Float64Array(nEval * t), tmpT = new Float64Array(t);
    for (let i = 0; i < nEval; i++) {
      const xi = A[i] * t; for (let c = 0; c < t; c++) tmpT[c] = X[xi + c] - mu[c];
      YA.set(solveLower(L, t, tmpT), i * t);
    }

    // Calibrated taste posterior for particle draws
    const precScale = (p.vids_taste_scale > 0 && p.reward_prior_scale > 0) ? p.reward_prior_scale / p.vids_taste_scale : 1;
    const rwU = this.reward(rows, precScale), cq = rwU.cq, cb = rwU.cb, wmU = rwU.w, LHu = rwU.LH;

    // Draw S posterior worlds with bit-identical PRNG sequence to ShelfModel.recommend
    const S = p.vids_particles, tri = (t * (t + 1)) >> 1;
    const Z = makeRng(seed).normals(S * (t + d + tri));
    const offMu = 0, offW = S * t, offIw = offW + S * d;

    // Taste draws: w_s = wmU + LH_u^-T z_w[s], and E_s[i * S + s]
    const W = new Float64Array(S * d), zCol = new Float64Array(d);
    for (let s = 0; s < S; s++) {
      const base = offW + s * d; for (let c = 0; c < d; c++) zCol[c] = Z[base + c];
      const dw = solveUpper(LHu, d, zCol);
      for (let c = 0; c < d; c++) W[s * d + c] = wmU[c] + dw[c];
    }
    const wCq = new Float64Array(S);
    for (let s = 0; s < S; s++) { let a = 0; const ws = s * d; for (let c = 0; c < d; c++) a += cq[c] * W[ws + c]; wCq[s] = a; }
    const Es = new Float64Array(nEval * S);
    for (let i = 0; i < nEval; i++) {
      const qi = A[i] * d, g0 = p.quality_gain * (quality[A[i]] - cb), ei = i * S;
      for (let s = 0; s < S; s++) {
        let dot = 0; const ws = s * d;
        for (let c = 0; c < d; c++) dot += Q[qi + c] * W[ws + c];
        Es[ei + s] = g0 + dot - wCq[s];
      }
    }

    // Theme draws with unbiased Bartlett Wishart precision (E[Sigma^-1] = Sigma_hat^-1)
    const df = t + 1 + p.vids_niw_df + 2 * th.sw, scaleDf = df, invScaleDf = 1 / scaleDf;
    const invSqrtKappa = 1 / Math.sqrt(kappa), tLogScale = t * Math.log(scaleDf);
    const diagK = new Float64Array(t), whA = new Float64Array(t), whB = new Float64Array(t);
    for (let r = 0; r < t; r++) { diagK[r] = df - r; whA[r] = 1 - 2 / (9 * diagK[r]); whB[r] = Math.sqrt(2 / (9 * diagK[r])); }

    const phiS = new Float64Array(nEval * S), Us = new Float64Array(nEval * S), Vs = new Float64Array(nEval * S);
    const uwNov = new Float64Array(nEval), x2A = new Float64Array(nEval);
    for (let i = 0; i < nEval; i++) { uwNov[i] = (preferUnread ? 1 - read[A[i]] : 1) * novA[i]; x2A[i] = x2[A[i]]; }

    const LwT = new Float64Array(t * t), ymS = new Float64Array(t), uS = new Float64Array(t);
    for (let s = 0; s < S; s++) {
      // Unpack lower triangle z_iw[s] directly into upper-triangular transpose LwT (contiguous inner loop!)
      let ptr = offIw + s * tri, sumLogD = 0;
      for (let r = 0; r < t; r++) {
        for (let c = 0; c < r; c++) LwT[c * t + r] = Z[ptr++];
        const z = Z[ptr++], h = Math.max(whA[r] + z * whB[r], 0.05), dv = Math.sqrt(diagK[r] * h * h * h);
        LwT[r * t + r] = dv; sumLogD += Math.log(dv);
      }
      const muBase = offMu + s * t;
      for (let c = 0; c < t; c++) ymS[c] = Z[muBase + c] * invSqrtKappa;
      for (let r = 0; r < t; r++) {
        let acc = 0; const row = r * t;
        for (let c = r; c < t; c++) acc += LwT[row + c] * ymS[c];
        uS[r] = acc;
      }
      const halfLd = 0.5 * (logdet + tLogScale - 2 * sumLogD);
      niwParticlePass(LwT, YA, uS, x2A, uRej, Es, uwNov, dShelf, phiS, Us, Vs, nEval, t, S, s, invScaleDf, halfLd, fitA, fitC, p.enjoy_scale);
    }

    // Means and epistemic variances across particles
    const uBar = new Float64Array(nEval), vBar = new Float64Array(nEval), epi = new Float64Array(nEval), invS = 1 / S;
    for (let i = 0; i < nEval; i++) {
      let su = 0, sv = 0, sp = 0; const base = i * S;
      for (let s = 0; s < S; s++) { su += Us[base + s]; sv += Vs[base + s]; sp += phiS[base + s]; }
      const muU = su * invS, muP = sp * invS; uBar[i] = muU; vBar[i] = sv * invS;
      let vu = 0, vp = 0;
      for (let s = 0; s < S; s++) { const du = Us[base + s] - muU, dp = phiS[base + s] - muP; vu += du * du; vp += dp * dp; }
      epi[i] = (vu * invS + 0.25 * vp * invS) * dShelf[i] * novA[i];
    }

    // Candidate subset: half top novel utility, half top epistemic variance
    const nCand = Math.min(p.vids_candidates, nEval), half = nCand >> 1;
    const topU = topKIdx(vBar, nEval, half);
    const inTopU = new Uint8Array(nEval);
    for (let i = 0; i < topU.length; i++) { inTopU[topU[i]] = 1; epi[topU[i]] = -1; }
    const topE = topKIdx(epi, nEval, nCand - topU.length);
    const candPos = new Uint32Array(topU.length + topE.length);
    candPos.set(topU, 0); candPos.set(topE, topU.length);

    // Contender weights w_j = P(j in top-m of theta) and omniscient R*
    const mTop = Math.min(k, nEval), wContend = new Float64Array(nEval), colV = new Float64Array(nEval);
    let rStar = 0;
    for (let s = 0; s < S; s++) {
      for (let i = 0; i < nEval; i++) colV[i] = Vs[i * S + s];
      const bestM = topKIdx(colV, nEval, mTop);
      rStar += colV[bestM[0]];
      for (let m = 0; m < bestM.length; m++) wContend[bestM[m]] += 1;
    }
    rStar *= invS;
    const wScale = 1 / (mTop * S), act = [];
    for (let i = 0; i < nEval; i++) if (wContend[i] > 0) { wContend[i] *= wScale; act.push(i); }
    const nAct = act.length;

    // 3-outcome decision-relevant variance gain over active contenders only (exact!)
    const gAll = new Float64Array(nEval);
    vidsGvarPass(candPos, Uint32Array.from(act), phiS, Es, Vs, vBar, wContend, gAll, S, 1 / p.vids_sigma_y);

    // Sequential picks with exact rank-1 DPP updates
    const inCand = new Uint8Array(nEval), free = new Uint8Array(nEval).fill(1);
    for (let ci = 0; ci < candPos.length; ci++) inCand[candPos[ci]] = 1;
    while (picks.length < k) {
      let bj = -1, bsc = -Infinity;
      for (let j = 0; j < nEval; j++) {
        if (!free[j] || !inCand[j]) continue;
        const dv = dVar[j], gEff = gAll[j] * dv * dv;
        if (gEff <= 1e-11) continue;
        const del = Math.max(rStar - dv * uBar[j], 1e-6), sc = -(del * del) / gEff;
        if (sc > bsc) { bsc = sc; bj = j; }
      }
      if (bj < 0) {
        let bv = -1;
        for (let j = 0; j < nEval; j++) if (free[j]) { const v = dVar[j] * uBar[j]; if (v > bv) { bv = v; bj = j; } }
        if (bj < 0) break;
      }
      free[bj] = 0;
      takeRecord(A[bj], dVar[bj] * uBar[bj], gAll[bj]);
      addCov(RA.subarray(bj * t, (bj + 1) * t), p.cov_lam_screen);
    }
    return { picks, fit, enjoy, read };
  }

  // ---------------------------------------------------------------- map
  // Catalogue-wide sums the projections need, computed once (the only O(n d^2) work on the map page).
  _mapStats() {
    if (this._ms) return this._ms;
    const { n, d, t, Q, X } = this, inv = new Float32Array(n), sumDir = new Float64Array(d), G = new Float64Array(d * d);
    const sumX = new Float64Array(t), Sxx = new Float64Array(t * t), z = new Float64Array(d);
    for (let i = 0; i < n; i++) {
      let s = 0; const qi = i * d, xi = i * t;
      for (let j = 0; j < d; j++) s += Q[qi + j] * Q[qi + j];
      const f = inv[i] = 1 / Math.max(Math.sqrt(s), 1e-9);
      for (let j = 0; j < d; j++) { const v = z[j] = Q[qi + j] * f; sumDir[j] += v; const row = j * d; for (let k = 0; k <= j; k++) G[row + k] += v * z[k]; }
      for (let a = 0; a < t; a++) { const v = X[xi + a]; sumX[a] += v; const row = a * t; for (let b = 0; b <= a; b++) Sxx[row + b] += v * X[xi + b]; }
    }
    for (let j = 0; j < d; j++) for (let k = 0; k < j; k++) G[k * d + j] = G[j * d + k];
    for (let a = 0; a < t; a++) for (let b = 0; b < a; b++) Sxx[b * t + a] = Sxx[a * t + b];
    // maps a whitened offset back to an offset between directions: the whitening matrix with its scaling undone twice
    const W = this._themeW, toDirs = new Float64Array(d * t);
    for (let c = 0; c < t; c++) { let s = 0; for (let j = 0; j < d; j++) s += W[j * t + c] ** 2; for (let j = 0; j < d; j++) toDirs[j * t + c] = W[j * t + c] / s; }
    return this._ms = { inv, sumDir, G, sumX, Sxx, toDirs };
  }
  _axisSigns(V, d) {                                  // keep each axis pointing the way the plain catalogue PCA does
    return [0, 1, 2].map(k => { let s = 0; for (let j = 0; j < d; j++) s += V[j * d + k] * this._globalAxes[j * 3 + k]; return s < 0 ? -1 : 1; });
  }
  // PCA of the books' directions; `weight` is the share of the total weight given to the shelf's books
  // (ShelfModel.projection). Returns { xyz: Float32Array(3n), share: [3] }.
  projection(shelf = [], weight = 0) {
    const { n, d, Q } = this, { inv, sumDir, G } = this._mapStats(), use = shelf.length > 0 && weight > 0;
    const base = use ? (1 - weight) / n : 1 / n, each = use ? weight / shelf.length : 0, m = new Float64Array(d), C = new Float64Array(d * d);
    for (let j = 0; j < d; j++) m[j] = base * sumDir[j];
    for (let k = 0; k < d * d; k++) C[k] = base * G[k];
    if (use) for (const b of shelf) for (let j = 0; j < d; j++) { const v = Q[b * d + j] * inv[b]; m[j] += each * v; for (let k = 0; k < d; k++) C[j * d + k] += each * v * Q[b * d + k] * inv[b]; }
    for (let j = 0; j < d; j++) for (let k = 0; k < d; k++) C[j * d + k] -= m[j] * m[k];
    const { vals, vecs } = eigSym(C, d);
    if (!this._globalAxes) {
      if (use) this.projection();
      else { this._globalAxes = new Float64Array(d * 3); for (let j = 0; j < d; j++) for (let k = 0; k < 3; k++) this._globalAxes[j * 3 + k] = vecs[j * d + k]; }
    }
    const sign = this._axisSigns(vecs, d), xyz = new Float32Array(3 * n), off = [0, 0, 0];
    let total = 0; for (let j = 0; j < d; j++) { total += vals[j]; for (let k = 0; k < 3; k++) off[k] += m[j] * vecs[j * d + k]; }
    for (let i = 0; i < n; i++) {
      let a = 0, b = 0, c = 0; const qi = i * d;
      for (let j = 0; j < d; j++) { const q = Q[qi + j], row = j * d; a += q * vecs[row]; b += q * vecs[row + 1]; c += q * vecs[row + 2]; }
      xyz[3 * i] = sign[0] * (a * inv[i] - off[0]); xyz[3 * i + 1] = sign[1] * (b * inv[i] - off[1]); xyz[3 * i + 2] = sign[2] * (c * inv[i] - off[2]);
    }
    return { xyz, share: [0, 1, 2].map(k => vals[k] / total) };
  }
  // Every book as seen from the shelf: Sigma^(-strength/2) (x - theme centre), then the principal axes of that
  // (ShelfModel.projection_metric). about = "data": ordinary PCA; "shelf": axes about the theme centre.
  projectionMetric(shelf = [], want = [], strength = 1, about = "data") {
    if (!(shelf.length + want.length) || !(strength > 0)) return this.projection();
    if (!this._globalAxes) this.projection();
    const { n, d, t, X } = this, { sumX, Sxx, toDirs } = this._mapStats(), th = this.theme(shelf, want), mu = th.mu;
    const Sigma = new Float64Array(t * t);
    for (let i = 0; i < t; i++) for (let j = 0; j <= i; j++) {
      let s = i === j ? 1 : 0; for (let a = 0; a < th.m; a++) s += th.U[a * t + i] * th.U[a * t + j];
      Sigma[i * t + j] = Sigma[j * t + i] = th.c * s;
    }
    const es = eigSym(Sigma, t), pw = es.vals.map(v => Math.max(v, 1e-6) ** (-strength / 2));
    // B = Sigma^(-strength/2) toDirs^T, so a book's coordinates before PCA are (x - mu) B
    const half = new Float64Array(t * t), B = new Float64Array(t * d);
    for (let i = 0; i < t; i++) for (let j = 0; j < t; j++) { let s = 0; for (let k = 0; k < t; k++) s += es.vecs[i * t + k] * pw[k] * es.vecs[j * t + k]; half[i * t + j] = s; }
    for (let a = 0; a < t; a++) for (let j = 0; j < d; j++) { let s = 0; for (let b = 0; b < t; b++) s += half[a * t + b] * toDirs[j * t + b]; B[a * d + j] = s; }
    // second moment of (x - mu) over the catalogue, about the theme centre or about the books' own mean
    const M = new Float64Array(t * t);
    for (let a = 0; a < t; a++) for (let b = 0; b < t; b++) {
      const xa = sumX[a] / n, xb = sumX[b] / n;
      M[a * t + b] = about === "shelf" ? Sxx[a * t + b] / n - xa * mu[b] - mu[a] * xb + mu[a] * mu[b] : (Sxx[a * t + b] - n * xa * xb) / (n - 1);
    }
    const MB = new Float64Array(t * d), CY = new Float64Array(d * d);
    for (let a = 0; a < t; a++) for (let j = 0; j < d; j++) { let s = 0; for (let b = 0; b < t; b++) s += M[a * t + b] * B[b * d + j]; MB[a * d + j] = s; }
    for (let i = 0; i < d; i++) for (let j = 0; j <= i; j++) { let s = 0; for (let a = 0; a < t; a++) s += B[a * d + i] * MB[a * d + j]; CY[i * d + j] = CY[j * d + i] = s; }
    const { vals, vecs } = eigSym(CY, d), W3 = new Float64Array(t * 3), off = [0, 0, 0];
    for (let a = 0; a < t; a++) for (let k = 0; k < 3; k++) { let s = 0; for (let j = 0; j < d; j++) s += B[a * d + j] * vecs[j * d + k]; W3[a * 3 + k] = s; off[k] += mu[a] * s; }
    const xyz = new Float32Array(3 * n); let sq = 0;
    for (let i = 0; i < n; i++) {
      let a = -off[0], b = -off[1], c = -off[2]; const xi = i * t;
      for (let k = 0; k < t; k++) { const x = X[xi + k], row = k * 3; a += x * W3[row]; b += x * W3[row + 1]; c += x * W3[row + 2]; }
      xyz[3 * i] = a; xyz[3 * i + 1] = b; xyz[3 * i + 2] = c; sq += a * a + b * b;
    }
    const sign = this._axisSigns(vecs, d);
    if (about === "shelf") {                           // the catalogue lies to the right of the shelf
      const first = Float32Array.from({ length: n }, (_, i) => xyz[3 * i]).sort();
      sign[0] = first[n >> 1] >= 0 ? 1 : -1;
    }
    const scale = 0.2 / Math.sqrt(sq / (2 * n)); let total = 0;
    for (let j = 0; j < d; j++) total += vals[j];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) xyz[3 * i + k] *= sign[k] * scale;
    return { xyz, share: [0, 1, 2].map(k => vals[k] / total) };
  }
  // Strictly monotone shelf-weighted area expansion of a 2-D layout (ShelfModel.warp_umap). U is (n, 2).
  warpUmap(U, ids, weight, fit) {
    const n = this.n, out = new Float32Array(2 * n);
    if (!this._umap || this._umap.src !== U) {
      const C = new Float64Array(2 * n), order = [], range = [];
      for (const j of [0, 1]) {
        let mean = 0; for (let i = 0; i < n; i++) mean += U[2 * i + j] / n;
        for (let i = 0; i < n; i++) C[2 * i + j] = U[2 * i + j] - mean;
        const o = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => C[2 * a + j] - C[2 * b + j] || a - b);
        const q = pct => { const pos = pct * (n - 1), k = Math.floor(pos), v = C[2 * o[k] + j]; return k + 1 < n ? v + (pos - k) * (C[2 * o[k + 1] + j] - v) : v; };
        order.push(o); range.push([q(0.01), q(0.99)]);
      }
      this._umap = { src: U, C, order, range };
    }
    const { C, order, range } = this._umap;
    if (!(weight > 0) || !ids.length) { out.set(C); return out; }
    const mass = Float64Array.from(fit); let total = 0;
    for (const b of ids) mass[b] = Math.max(mass[b], 0.5);
    for (let i = 0; i < n; i++) total += mass[i];
    if (!(total > 0)) { out.set(C); return out; }
    const alpha = 0.85 * Math.min(Math.max(weight, 0), 1);
    for (const j of [0, 1]) {
      const [lo, hi] = range[j], o = order[j]; let acc = 0, mean = 0;
      for (let r = 0; r < n; r++) {
        const i = o[r], pw = (1 - alpha) / n + alpha * mass[i] / total;
        acc += pw;
        const v = (1 - weight) * C[2 * i + j] + weight * (lo + (hi - lo) * (acc - 0.5 * pw));
        out[2 * i + j] = v; mean += v / n;
      }
      for (let i = 0; i < n; i++) out[2 * i + j] -= mean;
    }
    return out;
  }
}

export { SIG, makeRng };
