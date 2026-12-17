// Background mask: which parts of the source image are background (left empty in the mosaic).
//
// The mask lives in SOURCE image coordinates (independent of crop / rotation) at a reduced
// "analysis" resolution, and is drawn through the same transform as the image (see
// SourceImage.draw), so it always lines up with the colors.

const MASK_MAX_DIM = 720;

// values in BackgroundMask.data
const MASK_SUBJECT = 0;      // normal
const MASK_BACKGROUND = 1;   // background: left empty or lower priority (see the option on the main page)
const MASK_FOCUS = 2;        // especially important (e.g. eyes): gets the best fitting parts first

// Downscaled copy of the source image + cached superpixel segmentations (shared by all masks of an image)
class ImageAnalysis {
	constructor(src) {
		const scale = Math.min(1, MASK_MAX_DIM / Math.max(src.w, src.h));
		this.w = Math.max(1, Math.round(src.w * scale));
		this.h = Math.max(1, Math.round(src.h * scale));
		const cv = document.createElement('canvas');
		cv.width = this.w;
		cv.height = this.h;
		const ctx = cv.getContext('2d');
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.drawImage(src.level(scale), 0, 0, this.w, this.h);
		this.rgba = ctx.getImageData(0, 0, this.w, this.h).data;
		this.segmentations = new Map();
	}

	// Superpixels with ~n regions. Returns { labels, count, meanLab, start, pixels, boundary, adjStart, adj }:
	//   pixels of region l are pixels[start[l] .. start[l+1]-1]; boundary[i] = 1 on region borders;
	//   neighbors of region l are adj[adjStart[l] .. adjStart[l+1]-1].
	segmentation(n) {
		if (this.segmentations.has(n)) return this.segmentations.get(n);
		const w = this.w, h = this.h, N = w * h;
		const { labels, count, meanLab } = computeSuperpixels(this.rgba, w, h, n);
		const start = new Int32Array(count + 1);
		for (let i = 0; i < N; i++) start[labels[i] + 1]++;
		for (let l = 0; l < count; l++) start[l + 1] += start[l];
		const fill = start.slice(0, count);
		const pixels = new Int32Array(N);
		for (let i = 0; i < N; i++) pixels[fill[labels[i]]++] = i;
		const boundary = new Uint8Array(N);
		const neighbors = Array.from({ length: count }, () => new Set());
		for (let y = 0, i = 0; y < h; y++) {
			for (let x = 0; x < w; x++, i++) {
				const l = labels[i];
				if (x + 1 < w && labels[i + 1] !== l) { boundary[i] = 1; neighbors[l].add(labels[i + 1]); neighbors[labels[i + 1]].add(l); }
				if (y + 1 < h && labels[i + w] !== l) { boundary[i] = 1; neighbors[l].add(labels[i + w]); neighbors[labels[i + w]].add(l); }
			}
		}
		const adjStart = new Int32Array(count + 1);
		for (let l = 0; l < count; l++) adjStart[l + 1] = adjStart[l] + neighbors[l].size;
		const adj = new Int32Array(adjStart[count]);
		for (let l = 0; l < count; l++) adj.set(Array.from(neighbors[l]), adjStart[l]);
		const seg = { labels, count, meanLab, start, pixels, boundary, adjStart, adj };
		this.segmentations.set(n, seg);
		return seg;
	}
}


class BackgroundMask {
	constructor(analysis, data) {
		this.analysis = analysis;
		this.w = analysis.w;
		this.h = analysis.h;
		this.data = data ? data.slice() : new Uint8Array(this.w * this.h);   // MASK_SUBJECT / _BACKGROUND / _FOCUS
		this.canvas = document.createElement('canvas');
		this.canvas.width = this.w;
		this.canvas.height = this.h;
		this.updateCanvas();
	}

	clone() {
		return new BackgroundMask(this.analysis, this.data);
	}

	isEmpty() {
		for (let i = 0; i < this.data.length; i++) if (this.data[i]) return false;
		return true;
	}

	// canvas used by the pipeline: opaque where background
	// Canvas used by the pipeline (drawn through the crop transform): red = background,
	// green = focus, transparent = normal subject. After resampling, red/green * alpha give the
	// fraction of background / focus per pixel.
	updateCanvas() {
		const ctx = this.canvas.getContext('2d');
		const img = ctx.createImageData(this.w, this.h);
		for (let i = 0; i < this.data.length; i++) {
			const v = this.data[i];
			if (v === MASK_BACKGROUND) { img.data[i * 4] = 255; img.data[i * 4 + 3] = 255; }
			else if (v === MASK_FOCUS) { img.data[i * 4 + 1] = 255; img.data[i * 4 + 3] = 255; }
		}
		ctx.putImageData(img, 0, 0);
	}

	hasBackground() {
		return this.data.includes(MASK_BACKGROUND);
	}

	hasFocus() {
		return this.data.includes(MASK_FOCUS);
	}

	// set all pixels of superpixel `label` (of segmentation seg) to value; returns true if anything changed
	setRegion(seg, label, value) {
		let changed = false;
		for (let p = seg.start[label]; p < seg.start[label + 1]; p++) {
			const i = seg.pixels[p];
			if (this.data[i] !== value) { this.data[i] = value; changed = true; }
		}
		return changed;
	}

	// "magic wand" on regions: starting at region `seed`, set all connected regions whose color is
	// within `tolerance` (Lab distance) of the neighbor they are reached from, and within
	// 3 x tolerance of the seed (stops slow drifts along gradients from leaking everywhere).
	fillSimilar(seg, seed, value, tolerance) {
		const lab = seg.meanLab;
		const dist = (a, b) => Math.hypot(lab[3 * a] - lab[3 * b], lab[3 * a + 1] - lab[3 * b + 1], lab[3 * a + 2] - lab[3 * b + 2]);
		const visited = new Uint8Array(seg.count);
		const stack = [seed];
		visited[seed] = 1;
		while (stack.length) {
			const l = stack.pop();
			this.setRegion(seg, l, value);
			for (let k = seg.adjStart[l]; k < seg.adjStart[l + 1]; k++) {
				const m = seg.adj[k];
				if (!visited[m] && dist(l, m) <= tolerance && dist(seed, m) <= 3 * tolerance) {
					visited[m] = 1;
					stack.push(m);
				}
			}
		}
	}

	// swap background and subject (focus stays focus)
	invert() {
		for (let i = 0; i < this.data.length; i++) {
			if (this.data[i] === MASK_SUBJECT) this.data[i] = MASK_BACKGROUND;
			else if (this.data[i] === MASK_BACKGROUND) this.data[i] = MASK_SUBJECT;
		}
	}

	clear() {
		this.data.fill(0);
	}

	// mark (nearly) pure black pixels as background - for images with a black background
	addBlack(maxValue = 12) {
		const rgba = this.analysis.rgba;
		for (let i = 0; i < this.data.length; i++) {
			const j = i * 4;
			if (rgba[j] <= maxValue && rgba[j + 1] <= maxValue && rgba[j + 2] <= maxValue) this.data[i] = 1;
		}
	}
}
