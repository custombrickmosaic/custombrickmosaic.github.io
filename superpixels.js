// SLIC superpixels: splits an image into compact regions that follow color edges.
// Used by the background editor: the user marks whole regions instead of painting pixels.
//
// Achanta et al., "SLIC Superpixels Compared to State-of-the-art Superpixel Methods", TPAMI 2012.

// sRGB (0..255) -> CIELAB lookup helpers
const SLIC_LINEAR = (() => {
	const t = new Float32Array(256);
	for (let i = 0; i < 256; i++) {
		const c = i / 255;
		t[i] = c > 0.04045 ? Math.pow((c + 0.055) / 1.055, 2.4) : c / 12.92;
	}
	return t;
})();

function slicLabF(t) {
	return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
}

/**
 * @param {Uint8ClampedArray} rgba  w*h*4
 * @param {number} w
 * @param {number} h
 * @param {number} numSegments      approximate number of regions
 * @param {number} [compactness]    higher = more regular shapes, lower = follows edges more closely
 * @returns {{labels: Int32Array, count: number, meanLab: Float32Array}}
 *          labels[y*w + x] in 0..count-1 (every region connected), meanLab[3*l..3*l+2] = mean color of region l
 */
function computeSuperpixels(rgba, w, h, numSegments, compactness = 10) {
	const N = w * h;
	// ---- color conversion to Lab ----
	const L = new Float32Array(N), A = new Float32Array(N), B = new Float32Array(N);
	for (let i = 0, j = 0; i < N; i++, j += 4) {
		const r = SLIC_LINEAR[rgba[j]], g = SLIC_LINEAR[rgba[j + 1]], b = SLIC_LINEAR[rgba[j + 2]];
		const x = slicLabF((r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.95047);
		const y = slicLabF(r * 0.2126 + g * 0.7152 + b * 0.0722);
		const z = slicLabF((r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.08883);
		L[i] = 116 * y - 16; A[i] = 500 * (x - y); B[i] = 200 * (y - z);
	}

	// ---- initial centers on a regular grid, moved to the lowest gradient in a 3x3 neighborhood ----
	const S = Math.max(2, Math.sqrt(N / numSegments));
	const cx = [], cy = [], cl = [], ca = [], cb = [];
	const grad = (x, y) => {
		const i = y * w + x;
		const dx = (L[i + 1] - L[i - 1]) ** 2 + (A[i + 1] - A[i - 1]) ** 2 + (B[i + 1] - B[i - 1]) ** 2;
		const dy = (L[i + w] - L[i - w]) ** 2 + (A[i + w] - A[i - w]) ** 2 + (B[i + w] - B[i - w]) ** 2;
		return dx + dy;
	};
	for (let y = S / 2; y < h; y += S) {
		for (let x = S / 2; x < w; x += S) {
			let bx = Math.floor(x), by = Math.floor(y);
			if (bx > 1 && by > 1 && bx < w - 2 && by < h - 2) {
				let best = Infinity;
				const x0 = bx, y0 = by;
				for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
					const g = grad(x0 + dx, y0 + dy);
					if (g < best) { best = g; bx = x0 + dx; by = y0 + dy; }
				}
			}
			const i = by * w + bx;
			cx.push(bx); cy.push(by); cl.push(L[i]); ca.push(A[i]); cb.push(B[i]);
		}
	}
	const K = cx.length;

	// ---- k-means restricted to a 2S x 2S window around each center ----
	const labels = new Int32Array(N).fill(-1);
	const dist = new Float32Array(N);
	const wSpatial = (compactness / S) ** 2;
	const sl = new Float64Array(K), sa = new Float64Array(K), sb = new Float64Array(K);
	const sx = new Float64Array(K), sy = new Float64Array(K), sn = new Float64Array(K);
	for (let iter = 0; iter < 10; iter++) {
		dist.fill(Infinity);
		for (let k = 0; k < K; k++) {
			const x0 = Math.max(0, Math.floor(cx[k] - S)), x1 = Math.min(w - 1, Math.ceil(cx[k] + S));
			const y0 = Math.max(0, Math.floor(cy[k] - S)), y1 = Math.min(h - 1, Math.ceil(cy[k] + S));
			const kl = cl[k], ka = ca[k], kb = cb[k], kx = cx[k], ky = cy[k];
			for (let y = y0; y <= y1; y++) {
				const dyy = (y - ky) * (y - ky);
				let i = y * w + x0;
				for (let x = x0; x <= x1; x++, i++) {
					const dl = L[i] - kl, da = A[i] - ka, db = B[i] - kb;
					const d = dl * dl + da * da + db * db + ((x - kx) * (x - kx) + dyy) * wSpatial;
					if (d < dist[i]) { dist[i] = d; labels[i] = k; }
				}
			}
		}
		sl.fill(0); sa.fill(0); sb.fill(0); sx.fill(0); sy.fill(0); sn.fill(0);
		for (let y = 0, i = 0; y < h; y++) {
			for (let x = 0; x < w; x++, i++) {
				const k = labels[i];
				if (k < 0) continue;
				sl[k] += L[i]; sa[k] += A[i]; sb[k] += B[i]; sx[k] += x; sy[k] += y; sn[k]++;
			}
		}
		for (let k = 0; k < K; k++) {
			if (sn[k] === 0) continue;
			cl[k] = sl[k] / sn[k]; ca[k] = sa[k] / sn[k]; cb[k] = sb[k] / sn[k];
			cx[k] = sx[k] / sn[k]; cy[k] = sy[k] / sn[k];
		}
	}

	// ---- enforce connectivity: relabel connected components, merge tiny ones into a neighbor ----
	const out = new Int32Array(N).fill(-1);
	const queue = new Int32Array(N);
	const minSize = Math.max(1, Math.floor(S * S / 4));
	let count = 0;
	for (let start = 0; start < N; start++) {
		if (out[start] >= 0) continue;
		const old = labels[start];
		// a neighbor that already has a new label (left or above), to merge small components into
		const sxp = start % w;
		let adjacent = -1;
		if (sxp > 0 && out[start - 1] >= 0) adjacent = out[start - 1];
		else if (start >= w && out[start - w] >= 0) adjacent = out[start - w];

		let head = 0, tail = 0;
		queue[tail++] = start;
		out[start] = count;
		while (head < tail) {
			const i = queue[head++];
			const x = i % w;
			if (x > 0 && out[i - 1] < 0 && labels[i - 1] === old) { out[i - 1] = count; queue[tail++] = i - 1; }
			if (x < w - 1 && out[i + 1] < 0 && labels[i + 1] === old) { out[i + 1] = count; queue[tail++] = i + 1; }
			if (i >= w && out[i - w] < 0 && labels[i - w] === old) { out[i - w] = count; queue[tail++] = i - w; }
			if (i < N - w && out[i + w] < 0 && labels[i + w] === old) { out[i + w] = count; queue[tail++] = i + w; }
		}
		if (tail < minSize && adjacent >= 0) {
			for (let q = 0; q < tail; q++) out[queue[q]] = adjacent;
		} else {
			count++;
		}
	}

	// mean Lab color per region
	const sum = new Float64Array(count * 3), n = new Float64Array(count);
	for (let i = 0; i < N; i++) {
		const l = out[i];
		sum[3 * l] += L[i]; sum[3 * l + 1] += A[i]; sum[3 * l + 2] += B[i]; n[l]++;
	}
	const meanLab = new Float32Array(count * 3);
	for (let l = 0; l < count; l++) {
		meanLab[3 * l] = sum[3 * l] / n[l]; meanLab[3 * l + 1] = sum[3 * l + 1] / n[l]; meanLab[3 * l + 2] = sum[3 * l + 2] / n[l];
	}
	return { labels: out, count, meanLab };
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = { computeSuperpixels };
}
