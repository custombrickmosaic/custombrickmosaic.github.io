// Mosaic coloring solver (pure computation, no DOM access).
//
// Problem: assign every pixel one brick color, using at most count[c] parts of color c,
// such that the summed (squared RGB) color distance is minimal. This is a transportation /
// min-cost-flow problem, which we solve exactly:
//
//   1. Distances of all pixels to all colors (flat Float64Array, D[p*C + c], p = x*height + y).
//   2. Greedy start: sweep all (pixel, color) pairs by ascending distance and take a pair if the
//      pixel is still empty and the color still available.
//   3. Negative cycle cancelling on a small graph whose nodes are the C colors plus the pool of
//      unused parts. A negative cycle is a set of moves (e.g. pixel 1: A->B, pixel 2: B->C,
//      pixel 3: C->A, or chains that start/end with a spare part from the pool) which keeps all
//      part counts valid and lowers the total distance. When no such cycle exists the
//      assignment is optimal (min-cost flow optimality condition).
//      Edge u->v costs min over pixels q of color u of D[q][v] - D[q][u]. These minima are kept
//      in one min-heap per (u, v) pair, so updating the graph after a move is cheap.

// ---- color difference metrics ----
// All return the SQUARED difference (the solver sums squared differences, so one big error costs
// more than several small ones), for colors in sRGB values (0..255):
//   rgb:       squared distance of the sRGB values
//   lab:       CIELAB ΔE76² (Euclidean in Lab)
//   cie94:     CIE94 ΔE² (graphic arts weights; the image pixel is the reference color)
//   ciede2000: CIEDE2000 ΔE²
// wL weights the lightness part of the difference (1 = standard): below 1 hue and colorfulness
// count more than brightness, above 1 brightness counts more.
const COLOR_METRICS = ["rgb", "lab", "cie94", "ciede2000"];

const srgbToLinear = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const labF = (t) => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
// sRGB (0..255) -> CIELAB (D65), written to out[o..o+2]
function rgbToLab(r, g, b, out, o) {
	r = srgbToLinear(Math.min(255, Math.max(0, r)));
	g = srgbToLinear(Math.min(255, Math.max(0, g)));
	b = srgbToLinear(Math.min(255, Math.max(0, b)));
	const fx = labF((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047);
	const fy = labF(0.2126 * r + 0.7152 * g + 0.0722 * b);
	const fz = labF((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
	out[o] = 116 * fy - 16;
	out[o + 1] = 500 * (fx - fy);
	out[o + 2] = 200 * (fy - fz);
}

function deltaE76sq(L1, a1, b1, L2, a2, b2, wL = 1) {
	const dL = L1 - L2, da = a1 - a2, db = b1 - b2;
	return wL * dL * dL + da * da + db * db;
}

function deltaE94sq(L1, a1, b1, L2, a2, b2, wL = 1) {
	const C1 = Math.sqrt(a1 * a1 + b1 * b1), C2 = Math.sqrt(a2 * a2 + b2 * b2);
	const dL = L1 - L2, dC = C1 - C2, da = a1 - a2, db = b1 - b2;
	const dH2 = Math.max(0, da * da + db * db - dC * dC);
	const sC = 1 + 0.045 * C1, sH = 1 + 0.015 * C1;
	return wL * dL * dL + (dC / sC) * (dC / sC) + dH2 / (sH * sH);
}

const DEG = Math.PI / 180, POW25_7 = Math.pow(25, 7);
function deltaE00sq(L1, a1, b1, L2, a2, b2, wL = 1) {
	const C1 = Math.sqrt(a1 * a1 + b1 * b1), C2 = Math.sqrt(a2 * a2 + b2 * b2);
	const Cm7 = Math.pow((C1 + C2) / 2, 7);
	const G = 0.5 * (1 - Math.sqrt(Cm7 / (Cm7 + POW25_7)));
	const a1p = a1 * (1 + G), a2p = a2 * (1 + G);
	const C1p = Math.sqrt(a1p * a1p + b1 * b1), C2p = Math.sqrt(a2p * a2p + b2 * b2);
	let h1p = C1p === 0 ? 0 : Math.atan2(b1, a1p); if (h1p < 0) h1p += 2 * Math.PI;
	let h2p = C2p === 0 ? 0 : Math.atan2(b2, a2p); if (h2p < 0) h2p += 2 * Math.PI;
	const dLp = L2 - L1, dCp = C2p - C1p;
	let dhp = 0;
	if (C1p * C2p !== 0) {
		dhp = h2p - h1p;
		if (dhp > Math.PI) dhp -= 2 * Math.PI; else if (dhp < -Math.PI) dhp += 2 * Math.PI;
	}
	const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin(dhp / 2);
	const Lm = (L1 + L2) / 2, Cmp = (C1p + C2p) / 2;
	let hm = h1p + h2p;
	if (C1p * C2p !== 0) {
		if (Math.abs(h1p - h2p) > Math.PI) hm += h1p + h2p < 2 * Math.PI ? 2 * Math.PI : -2 * Math.PI;
		hm /= 2;
	}
	const T = 1 - 0.17 * Math.cos(hm - 30 * DEG) + 0.24 * Math.cos(2 * hm) + 0.32 * Math.cos(3 * hm + 6 * DEG) - 0.20 * Math.cos(4 * hm - 63 * DEG);
	const dTheta = 30 * DEG * Math.exp(-Math.pow((hm / DEG - 275) / 25, 2));
	const Cmp7 = Math.pow(Cmp, 7);
	const RC = 2 * Math.sqrt(Cmp7 / (Cmp7 + POW25_7));
	const Lm50 = (Lm - 50) * (Lm - 50);
	const SL = 1 + 0.015 * Lm50 / Math.sqrt(20 + Lm50), SC = 1 + 0.045 * Cmp, SH = 1 + 0.015 * Cmp * T;
	const RT = -Math.sin(2 * dTheta) * RC;
	const tL = dLp / SL, tC = dCp / SC, tH = dHp / SH;
	return wL * tL * tL + tC * tC + tH * tH + RT * tC * tH;
}

// the squared difference function in Lab for a metric and lightness weight (null for "rgb")
function labMetric(metric, wL = 1) {
	const f = { lab: deltaE76sq, cie94: deltaE94sq, ciede2000: deltaE00sq }[metric];
	if (!f) return null;
	return wL === 1 ? f : (L1, a1, b1, L2, a2, b2) => f(L1, a1, b1, L2, a2, b2, wL);
}

// rgb with a lightness weight: the difference vector is split into its gray part (along
// r = g = b) and the rest, the gray part is scaled by sqrt(wL). It is a linear map, so it can be
// applied to colors and to differences alike: returns the amount to add to each of r, g, b.
const grayShift = (r, g, b, f) => (r + g + b) / 3 * f;


// ---- min-heap of pixel indices with float keys; ties broken by smaller pixel index ----
function heapPush(h, q, k) {
	const qs = h.q, ks = h.k;
	let i = qs.length;
	qs.push(q); ks.push(k);
	while (i > 0) {
		const pa = (i - 1) >> 1;
		const pk = ks[pa];
		if (pk < k || (pk === k && qs[pa] < q)) break;
		qs[i] = qs[pa]; ks[i] = pk;
		i = pa;
	}
	qs[i] = q; ks[i] = k;
}

function heapSiftDown(qs, ks, i, n) {
	const q = qs[i], k = ks[i];
	for (;;) {
		let c = 2 * i + 1;
		if (c >= n) break;
		const r = c + 1;
		if (r < n && (ks[r] < ks[c] || (ks[r] === ks[c] && qs[r] < qs[c]))) c = r;
		if (k < ks[c] || (k === ks[c] && q < qs[c])) break;
		qs[i] = qs[c]; ks[i] = ks[c];
		i = c;
	}
	qs[i] = q; ks[i] = k;
}

function heapPop(h) {
	const qs = h.q, ks = h.k;
	const lastQ = qs.pop(), lastK = ks.pop();
	const n = qs.length;
	if (n > 0) {
		qs[0] = lastQ; ks[0] = lastK;
		heapSiftDown(qs, ks, 0, n);
	}
}

function heapify(h) {
	const n = h.q.length;
	for (let i = (n >> 1) - 1; i >= 0; i--) heapSiftDown(h.q, h.k, i, n);
}


/**
 * @param {object} o
 * @param {Uint8ClampedArray} o.data      RGBA pixels of the resized image (row-major, width*height*4)
 * @param {number} o.width
 * @param {number} o.height
 * @param {Array}  o.colorList            [[r, g, b, count, type, element_id], ...] (not modified)
 * @param {Uint8ClampedArray} [o.rawPixels] RGBA pixels used to detect ignored (pure black) regions
 * @param {boolean} [o.ignoreBlack]       last entry of colorList is the "ignore" pseudo color
 * @param {Float32Array} [o.weights]      error weight per pixel (row-major, width*height), default 1:
 *                                        studs with a higher weight get the better fitting parts first
 * @param {object} [o.shapes]            parts that cover only part of the stud (shaped tiles): the
 *        distance is then measured at sub-pixels against "part where it covers, plate elsewhere":
 *        { sub: RGBA of the image at (width*S) x (height*S), S: sub-pixels per stud side,
 *          plate: [r, g, b], colors: [[r, g, b], ...] part color per color index,
 *          maskSets: [[Float32Array(S*S) per rotation], ...], maskSet: mask set index per color,
 *          penalty: extra distance for a part with more than one rotation (default 0) }
 *        colorList's r, g, b are not used for the distance then.
 * @param {string} [o.metric]             color difference: 'rgb' (default) | 'lab' | 'cie94' | 'ciede2000'
 * @param {number} [o.lightWeight]        weight of lightness vs. color in the difference (default 1)
 * @param {function} [o.random]           RNG for jitter (default Math.random)
 * @param {number} [o.seed]               seed for a repeatable jitter (when o.random is not given)
 * @param {function} [o.onProgress]       async (phase, value) => void
 *                                        phase 'greedy': value 0..1, phase 'optimize': number of improvements
 * @returns {Promise<null | {outCol: Int32Array, outRot: Uint8Array|null, counts: Float64Array, cycles: number}>}
 *          outCol[x*height + y] = color index, outRot = rotation of the part there (with o.shapes),
 *          counts = unused parts per color;
 *          null if the image is all black.
 */
async function solveMosaic(o) {
	const data = o.data, W = o.width, H = o.height, colorList = o.colorList;
	const rawPixels = o.rawPixels, ignoreBlack = !!o.ignoreBlack, weights = o.weights || null;
	let seed = (o.seed >>> 0) || 1;
	const random = o.random || (o.seed !== undefined ? () => (seed = (seed * 16807) % 2147483647) / 2147483647 : Math.random);
	const lightWeight = o.lightWeight > 0 ? o.lightWeight : 1;
	const colorDist = labMetric(o.metric, lightWeight);   // null: squared sRGB distance
	const grayF = Math.sqrt(lightWeight) - 1;            // rgb: extra scale of the gray part
	const onProgress = o.onProgress || (async () => {});

	const N = W * H, C = colorList.length;
	const counts = new Float64Array(C);
	const cR = new Float64Array(C), cG = new Float64Array(C), cB = new Float64Array(C);
	for (let c = 0; c < C; c++) {
		cR[c] = colorList[c][0]; cG[c] = colorList[c][1]; cB[c] = colorList[c][2];
		counts[c] = colorList[c][3];
	}
	// rgb distances are taken between transformed colors (the gray part scaled)
	const toRgbSpace = (r, g, b, out) => { const s = grayShift(r, g, b, grayF); out[0] = r + s; out[1] = g + s; out[2] = b + s; return out; };
	const tRGB = new Float64Array(3);
	const tR = new Float64Array(C), tG = new Float64Array(C), tB = new Float64Array(C);
	for (let c = 0; c < C; c++) { toRgbSpace(cR[c], cG[c], cB[c], tRGB); tR[c] = tRGB[0]; tG[c] = tRGB[1]; tB[c] = tRGB[2]; }

	// ---- 1. distance of every pixel to every color (with a bit of jitter to break ties) ----
	const D = new Float64Array(N * C);
	const IGNORE_DIST = 3 * 256 * 256 * Math.max(1, lightWeight);   // > any real color distance
	const NEVER = 1e12;                   // "ignore" pseudo color for a normal pixel (must stay above weighted distances)
	let allBlack = true;

	// shaped parts: sum over the S x S sub-pixels of |pixel - (a * part + (1 - a) * plate)|², a = coverage,
	// divided by S² (same scale as the per-stud distance). Expanded per mask m:
	//   sum |x - plate|² - 2 (sum a (x - plate)) . (part - plate) + |part - plate|² sum a²
	// so the per-color work is constant. A uniform mask (round, square parts) gives the same
	// ranking as the per-stud distance to the mixed color.
	const pixLab = new Float64Array(3), colorLab = new Float64Array(3 * C);
	if (colorDist) for (let c = 0; c < C; c++) rgbToLab(cR[c], cG[c], cB[c], colorLab, 3 * c);

	const shapes = o.shapes || null;
	let rotOf = null, shapeDistances = null;
	if (shapes) {
		const S = shapes.S, SS = S * S, SW = W * S, sub = shapes.sub;
		const [pr, pg, pb] = shapes.plate;
		const sets = shapes.maskSets.map(set => set.map(mask => ({ mask, q: mask.reduce((t, a) => t + a * a, 0) })));
		const colorSet = Int32Array.from(shapes.maskSet);
		const dR = new Float64Array(C), dG = new Float64Array(C), dB = new Float64Array(C), dd = new Float64Array(C);
		for (let c = 0; c < C; c++) {
			toRgbSpace(shapes.colors[c][0] - pr, shapes.colors[c][1] - pg, shapes.colors[c][2] - pb, tRGB);
			dR[c] = tRGB[0]; dG[c] = tRGB[1]; dB[c] = tRGB[2];
			dd[c] = dR[c] * dR[c] + dG[c] * dG[c] + dB[c] * dB[c];
		}
		const penalty = shapes.penalty || 0;
		const A = sets.map(set => set.map(() => new Float64Array(3)));
		rotOf = new Uint8Array(N * C);
		if (colorDist) shapeDistances = labShapeDistances();
		else shapeDistances = (x, y, jr, jg, jb, w, base) => {
			// sub-pixels of this stud (with the stud's jitter), relative to the plate color
			let s0 = 0;
			for (const set of A) for (const a of set) a.fill(0);
			for (let sy = 0; sy < S; sy++) {
				let i = ((y * S + sy) * SW + x * S) * 4;
				for (let sx = 0; sx < S; sx++, i += 4) {
					let r = sub[i] + jr - pr, g = sub[i + 1] + jg - pg, b = sub[i + 2] + jb - pb;
					const gs = grayShift(r, g, b, grayF);
					r += gs; g += gs; b += gs;
					s0 += r * r + g * g + b * b;
					const k = sy * S + sx;
					for (let m = 0; m < sets.length; m++) {
						const set = sets[m];
						for (let t = 0; t < set.length; t++) {
							const a = set[t].mask[k];
							if (a === 0) continue;
							const acc = A[m][t];
							acc[0] += a * r; acc[1] += a * g; acc[2] += a * b;
						}
					}
				}
			}
			for (let c = 0; c < C; c++) {
				const m = colorSet[c], set = sets[m];
				let best = Infinity, bestRot = 0;
				for (let t = 0; t < set.length; t++) {
					const acc = A[m][t];
					const cost = s0 - 2 * (acc[0] * dR[c] + acc[1] * dG[c] + acc[2] * dB[c]) + dd[c] * set[t].q;
					if (cost < best) { best = cost; bestRot = t; }
				}
				D[base + c] = w * (Math.max(0, best) / SS + (set.length > 1 ? penalty : 0));
				rotOf[base + c] = bestRot;
			}
		};

		// Lab-based metrics are not quadratic in the coverage, so the sum is built per sub-pixel:
		// the differences of each sub-pixel to every part color and to the plate are computed once
		// per stud; a fully covered sub-pixel takes the part's, an uncovered one the plate's value.
		// Sub-pixels on the edge of a shape show a mix (part and plate in linear light) - its Lab
		// color does not depend on the position, so it is computed once per shape, rotation, color.
		function labShapeDistances() {
			const partLab = new Float64Array(3 * C), plateLab = new Float64Array(3);
			for (let c = 0; c < C; c++) rgbToLab(shapes.colors[c][0], shapes.colors[c][1], shapes.colors[c][2], partLab, 3 * c);
			rgbToLab(pr, pg, pb, plateLab, 0);
			const lin = (v) => srgbToLinear(v), unlin = (l) => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055);
			// edges[m][t] = [{ k: sub-pixel index, lab: Float64Array(3C) }, ...]
			const edges = sets.map(set => set.map(({ mask }) => {
				const list = [];
				for (let k = 0; k < SS; k++) {
					const a = mask[k];
					if (a <= 0 || a >= 1) continue;
					const lab = new Float64Array(3 * C);
					for (let c = 0; c < C; c++) {
						const col = shapes.colors[c];
						rgbToLab(unlin(a * lin(col[0]) + (1 - a) * lin(pr)), unlin(a * lin(col[1]) + (1 - a) * lin(pg)),
							unlin(a * lin(col[2]) + (1 - a) * lin(pb)), lab, 3 * c);
					}
					list.push({ k, lab });
				}
				return list;
			}));
			const subLab = new Float64Array(3 * SS), dPart = new Float64Array(SS * C), dPlate = new Float64Array(SS);
			return (x, y, jr, jg, jb, w, base) => {
				for (let sy = 0; sy < S; sy++) {
					let i = ((y * S + sy) * SW + x * S) * 4;
					for (let sx = 0; sx < S; sx++, i += 4) {
						const k = sy * S + sx;
						rgbToLab(sub[i] + jr, sub[i + 1] + jg, sub[i + 2] + jb, subLab, 3 * k);
						const L = subLab[3 * k], A2 = subLab[3 * k + 1], B2 = subLab[3 * k + 2];
						dPlate[k] = colorDist(L, A2, B2, plateLab[0], plateLab[1], plateLab[2]);
						for (let c = 0; c < C; c++) dPart[k * C + c] = colorDist(L, A2, B2, partLab[3 * c], partLab[3 * c + 1], partLab[3 * c + 2]);
					}
				}
				for (let c = 0; c < C; c++) {
					const m = colorSet[c], set = sets[m];
					let best = Infinity, bestRot = 0;
					for (let t = 0; t < set.length; t++) {
						const mask = set[t].mask;
						let cost = 0;
						for (let k = 0; k < SS; k++) {
							const a = mask[k];
							if (a >= 1) cost += dPart[k * C + c];
							else if (a <= 0) cost += dPlate[k];
						}
						for (const { k, lab } of edges[m][t]) {
							cost += colorDist(subLab[3 * k], subLab[3 * k + 1], subLab[3 * k + 2], lab[3 * c], lab[3 * c + 1], lab[3 * c + 2]);
						}
						if (cost < best) { best = cost; bestRot = t; }
					}
					D[base + c] = w * (best / SS + (set.length > 1 ? penalty : 0));
					rotOf[base + c] = bestRot;
				}
			};
		}
	}

	for (let x = 0; x < W; x++) {
		for (let y = 0; y < H; y++) {
			const idx = (y * W + x) * 4;
			const base = (x * H + y) * C;
			const red = data[idx] + random() * 3 - 1.5;
			const green = data[idx + 1] + random() * 3 - 1.5;
			const blue = data[idx + 2] + random() * 3 - 1.5;
			if (data[idx] !== 0 || data[idx + 1] !== 0 || data[idx + 2] !== 0) allBlack = false;

			if (ignoreBlack && rawPixels[idx] === 0 && rawPixels[idx + 1] === 0 && rawPixels[idx + 2] === 0) {
				// ignored pixel: only the "ignore" pseudo color (last entry) fits
				for (let c = 0; c < C - 1; c++) D[base + c] = IGNORE_DIST;
				D[base + C - 1] = 0;
			} else {
				const w = weights ? weights[y * W + x] : 1;
				if (shapes) {
					shapeDistances(x, y, red - data[idx], green - data[idx + 1], blue - data[idx + 2], w, base);
				} else if (colorDist) {
					rgbToLab(red, green, blue, pixLab, 0);
					const L = pixLab[0], A = pixLab[1], B = pixLab[2];
					for (let c = 0; c < C; c++) {
						D[base + c] = w * colorDist(L, A, B, colorLab[3 * c], colorLab[3 * c + 1], colorLab[3 * c + 2]);
					}
				} else {
					toRgbSpace(red, green, blue, tRGB);
					const tr = tRGB[0], tg = tRGB[1], tb = tRGB[2];
					for (let c = 0; c < C; c++) {
						const dr = tr - tR[c], dg = tg - tG[c], db = tb - tB[c];
						D[base + c] = w * (dr * dr + dg * dg + db * db);
					}
				}
				if (ignoreBlack) D[base + C - 1] = NEVER;
			}
		}
	}
	if (allBlack) return null;

	// ---- 2. greedy start: sweep (pixel, color) pairs by ascending distance ----
	// Only a starting point for the exact optimization, so a bucket sort (bucket width ~1-2
	// units of squared RGB distance) is good enough and much faster than a comparison sort.
	await onProgress('greedy', 0);
	const M = N * C;
	let maxD = 0;
	for (let i = 0; i < M; i++) if (D[i] > maxD) maxD = D[i];
	const B = 1 << 17;
	const scale = maxD > 0 ? (B - 1) / maxD : 0;
	const bucketStart = new Uint32Array(B + 1);
	for (let i = 0; i < M; i++) bucketStart[((D[i] * scale) | 0) + 1]++;
	for (let b = 0; b < B; b++) bucketStart[b + 1] += bucketStart[b];
	const order = new Uint32Array(M);
	for (let i = 0; i < M; i++) order[bucketStart[(D[i] * scale) | 0]++] = i;

	const outCol = new Int32Array(N).fill(-1);
	let placed = 0;
	for (let k = 0; k < M && placed < N; k++) {
		const e = order[k];
		const p = (e / C) | 0;
		if (outCol[p] !== -1) continue;
		const c = e - p * C;
		if (counts[c] <= 0) continue;
		outCol[p] = c;
		counts[c] -= 1;
		placed++;
	}
	if (placed < N) throw new Error('Not enough parts to fill the mosaic');
	await onProgress('greedy', 1);

	// ---- 3. exact optimization by cancelling negative cycles ----
	// heaps[u*C + v]: pixels q with outCol[q] == u, key = D[q][v] - D[q][u] (cost of moving q to v).
	// Entries of pixels that left color u are dropped lazily when they reach the top.
	const heaps = new Array(C * C);
	const rebuildHeaps = () => {
		for (let i = 0; i < C * C; i++) heaps[i] = { q: [], k: [] };
		for (let q = 0; q < N; q++) {
			const u = outCol[q], qu = q * C, dqu = D[qu + u], hu = u * C;
			for (let v = 0; v < C; v++) {
				if (v !== u) { const h = heaps[hu + v]; h.q.push(q); h.k.push(D[qu + v] - dqu); }
			}
		}
		for (let i = 0; i < C * C; i++) heapify(heaps[i]);
	};
	const pushPixel = (q, u) => {   // add pixel q (now colored u) to all heaps (u, *)
		const qu = q * C, dqu = D[qu + u], hu = u * C;
		for (let v = 0; v < C; v++) {
			if (v !== u) heapPush(heaps[hu + v], q, D[qu + v] - dqu);
		}
	};
	const topOf = (u, v) => {   // best valid pixel in heap (u, v), or -1
		const h = heaps[u * C + v];
		while (h.q.length > 0 && outCol[h.q[0]] !== u) heapPop(h);
		return h.q.length > 0 ? h.q[0] : -1;
	};

	// Graph on V = C + 1 nodes (colors + pool P), adjacency matrix Wt:
	//   u -> v : move the best pixel of color u to color v, cost = heap top key
	//   P -> u : the part freed from color u goes back to the pool, cost 0
	//   v -> P : the extra part of color v is taken from the pool, cost 0, only if counts[v] > 0
	const V = C + 1, P = C;
	const EPS = 1e-6;
	const Wt = new Float64Array(V * V).fill(Infinity);
	const dist = new Float64Array(V);
	const pred = new Int32Array(V);
	const mark = new Int32Array(V);
	const cyc = [];

	const updateRow = (u) => {   // recompute all edges leaving color u
		const row = u * V;
		for (let v = 0; v < C; v++) {
			Wt[row + v] = (u !== v && topOf(u, v) >= 0) ? heaps[u * C + v].k[0] : Infinity;
		}
		Wt[row + P] = counts[u] > 0 ? 0 : Infinity;
	};

	// Bellman-Ford, warm-started from the previous call's distances (any start values are valid:
	// relaxation converges iff there is no negative cycle). Checks the predecessor graph after
	// every pass, since any cycle in it is a negative cycle. Returns the cycle as a node list in
	// edge order, or null if there is none.
	const findNegativeCycle = () => {
		pred.fill(-1);
		for (let pass = 0; pass < V; pass++) {
			let changed = false;
			for (let u = 0; u < V; u++) {
				const du = dist[u], row = u * V;
				for (let v = 0; v < V; v++) {
					const w = Wt[row + v];
					if (du + w < dist[v] - EPS) { dist[v] = du + w; pred[v] = u; changed = true; }
				}
			}
			if (!changed) return null;
			mark.fill(-1);
			for (let s = 0; s < V; s++) {
				let x = s;
				while (x !== -1 && mark[x] === -1) { mark[x] = s; x = pred[x]; }
				if (x !== -1 && mark[x] === s) {
					cyc.length = 0;
					let y = x;
					do { cyc.push(y); y = pred[y]; } while (y !== x);
					cyc.reverse();   // pred points backwards -> reverse to get edge order
					let cost = 0;
					for (let i = 0; i < cyc.length; i++) cost += Wt[cyc[i] * V + cyc[(i + 1) % cyc.length]];
					if (cost < -EPS) return cyc;
				}
			}
		}
		return null;
	};

	rebuildHeaps();
	let movesSinceRebuild = 0;
	for (let u = 0; u < C; u++) { updateRow(u); Wt[P * V + u] = 0; }

	let cycles = 0;
	for (;;) {
		const cycle = findNegativeCycle();
		if (cycle === null) break;

		// collect all moving pixels first (a moved pixel could otherwise become a later heap top)
		const L = cycle.length, moves = [];
		for (let i = 0; i < L; i++) {
			const u = cycle[i], v = cycle[(i + 1) % L];
			if (u === P) counts[v] += 1;        // freed part of color v goes back to the pool
			else if (v === P) counts[u] -= 1;   // extra part of color u comes from the pool
			else moves.push(topOf(u, v), v);
		}
		for (let i = 0; i < moves.length; i += 2) {
			outCol[moves[i]] = moves[i + 1];
			pushPixel(moves[i], moves[i + 1]);
		}
		// every move leaves C-1 stale heap entries behind; clean up once they outnumber live ones
		movesSinceRebuild += moves.length / 2;
		if (movesSinceRebuild > N) { rebuildHeaps(); movesSinceRebuild = 0; }   // heap tops unchanged
		// only colors on the cycle lost/gained pixels or pool parts -> only their rows change
		for (let i = 0; i < L; i++) if (cycle[i] !== P) updateRow(cycle[i]);

		cycles++;
		if (cycles % 50 === 0) await onProgress('optimize', cycles);
	}

	let outRot = null;
	if (rotOf) {
		outRot = new Uint8Array(N);
		for (let p = 0; p < N; p++) outRot[p] = rotOf[p * C + outCol[p]];
	}
	return { outCol, outRot, counts, cycles };
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = { solveMosaic, rgbToLab, deltaE76sq, deltaE94sq, deltaE00sq, COLOR_METRICS };
}
