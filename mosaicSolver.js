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
 * @param {function} [o.random]           RNG for jitter (default Math.random)
 * @param {function} [o.onProgress]       async (phase, value) => void
 *                                        phase 'greedy': value 0..1, phase 'optimize': number of improvements
 * @returns {Promise<null | {outCol: Int32Array, counts: Float64Array, cycles: number}>}
 *          outCol[x*height + y] = color index, counts = unused parts per color;
 *          null if the image is all black.
 */
async function solveMosaic(o) {
	const data = o.data, W = o.width, H = o.height, colorList = o.colorList;
	const rawPixels = o.rawPixels, ignoreBlack = !!o.ignoreBlack;
	const random = o.random || Math.random;
	const onProgress = o.onProgress || (async () => {});

	const N = W * H, C = colorList.length;
	const counts = new Float64Array(C);
	const cR = new Float64Array(C), cG = new Float64Array(C), cB = new Float64Array(C);
	for (let c = 0; c < C; c++) {
		cR[c] = colorList[c][0]; cG[c] = colorList[c][1]; cB[c] = colorList[c][2];
		counts[c] = colorList[c][3];
	}

	// ---- 1. distance of every pixel to every color (with a bit of jitter to break ties) ----
	const D = new Float64Array(N * C);
	const IGNORE_DIST = 3 * 256 * 256;
	let allBlack = true;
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
				for (let c = 0; c < C; c++) {
					const dr = red - cR[c], dg = green - cG[c], db = blue - cB[c];
					D[base + c] = dr * dr + dg * dg + db * db;
				}
				if (ignoreBlack) D[base + C - 1] = IGNORE_DIST;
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

	return { outCol, counts, cycles };
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = { solveMosaic };
}
