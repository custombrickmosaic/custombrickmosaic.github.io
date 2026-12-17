// Image pipeline: crop / rotate / flip from the full-resolution source image, color adjustments,
// and downscaling to the mosaic size.
//
// Crop geometry. A crop state describes which part of the source image ends up in the mosaic:
//   { rot90: 0..3, angle: degrees (-45..45), flip: bool, zoom: >= 1, cx, cy, stretch: bool }
// The crop box always has the mosaic's aspect ratio and is axis-aligned in the OUTPUT; the image
// is rotated underneath it. Mapping from source pixel p to output pixel:
//     p_out = outCenter + s * R(theta) * F * (p - c)       theta = rot90*90 + angle, F = mirror x
// zoom = 1 is the largest box that fits completely inside the (rotated) image; larger zoom values
// shrink the box. The box is always kept inside the image, so there are never empty corners.
// stretch = true ignores crop/zoom/angle and squeezes the whole (rot90/flipped) image into the box.

const CROP_MAX_ZOOM = 10;

function defaultCropState() {
	return { rot90: 0, angle: 0, flip: false, zoom: 1, cx: null, cy: null, stretch: false };
}

function cropTheta(st) {
	return (st.rot90 * 90 + st.angle) * Math.PI / 180;
}

// Size of the crop box in source pixels. Clamps st.zoom, st.cx, st.cy in place so the box is valid.
function cropBox(st, iw, ih, aspect) {
	const th = cropTheta(st);
	const c = Math.abs(Math.cos(th)), s = Math.abs(Math.sin(th));
	// the box (rotated by theta relative to the image) fits iff its bounding box fits
	const bhMax = Math.min(iw / (aspect * c + s), ih / (aspect * s + c));
	st.zoom = Math.min(CROP_MAX_ZOOM, Math.max(1, st.zoom));
	const bh = bhMax / st.zoom, bw = bh * aspect;
	const ex = (bw * c + bh * s) / 2, ey = (bw * s + bh * c) / 2;   // half extents in source
	if (st.cx === null || st.cy === null) { st.cx = iw / 2; st.cy = ih / 2; }
	st.cx = Math.min(iw - ex, Math.max(ex, st.cx));
	st.cy = Math.min(ih - ey, Math.max(ey, st.cy));
	return { bw, bh, theta: th };
}

// Convert a vector in output pixels into source pixels (inverse of the rotation/flip/scale).
function cropViewToSource(st, dx, dy, scale) {
	const th = cropTheta(st), co = Math.cos(th), si = Math.sin(th);
	let ux = (dx * co + dy * si) / scale;
	const uy = (-dx * si + dy * co) / scale;
	if (st.flip) ux = -ux;
	return [ux, uy];
}

// Mirror horizontally as seen in the output (flip is stored in source space, so the rotation
// has to be mirrored too: F_out * R(theta) = R(-theta) * F).
function cropFlipHorizontal(st) {
	st.flip = !st.flip;
	st.rot90 = (4 - st.rot90) % 4;
	st.angle = -st.angle;
}


// Source image with a lazily built pyramid of half-size copies, so that drawing it strongly
// downscaled (with any rotation) still averages over all pixels instead of aliasing.
class SourceImage {
	constructor(img) {
		this.w = img.naturalWidth || img.width;
		this.h = img.naturalHeight || img.height;
		this.levels = [img];
	}

	// Best pyramid level for drawing at `scale` output pixels per source pixel.
	level(scale) {
		let L = 0;
		while (scale * Math.pow(2, L + 1) <= 1 && (this.w >> (L + 1)) >= 16 && (this.h >> (L + 1)) >= 16) L++;
		while (this.levels.length <= L) {
			const prev = this.levels[this.levels.length - 1];
			const n = this.levels.length;
			const cv = document.createElement('canvas');
			cv.width = Math.max(1, Math.round(this.w / Math.pow(2, n)));
			cv.height = Math.max(1, Math.round(this.h / Math.pow(2, n)));
			const cx = cv.getContext('2d');
			cx.imageSmoothingEnabled = true;
			cx.imageSmoothingQuality = 'high';
			cx.drawImage(prev, 0, 0, cv.width, cv.height);
			this.levels.push(cv);
		}
		return this.levels[L];
	}

	// Draw the cropped region described by `st` so that it fills (0,0)-(outW,outH) of ctx.
	// `layer` (optional) is drawn instead of the image: any canvas covering the whole source image
	// at its own resolution, e.g. the background mask - so it gets exactly the same transform.
	draw(ctx, st, outW, outH, layer) {
		const iw = this.w, ih = this.h;
		const pick = (scale) => layer || this.level(scale);
		ctx.save();
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.translate(outW / 2, outH / 2);
		if (st.stretch) {
			const swap = st.rot90 % 2 === 1;
			const rw = swap ? ih : iw, rh = swap ? iw : ih;
			ctx.scale(outW / rw, outH / rh);
			ctx.rotate(st.rot90 * Math.PI / 2);
			if (st.flip) ctx.scale(-1, 1);
			ctx.translate(-iw / 2, -ih / 2);
			ctx.drawImage(pick(Math.min(outW / rw, outH / rh)), 0, 0, iw, ih);
		} else {
			const box = cropBox(st, iw, ih, outW / outH);
			const s = outH / box.bh;
			ctx.scale(s, s);
			ctx.rotate(box.theta);
			if (st.flip) ctx.scale(-1, 1);
			ctx.translate(-st.cx, -st.cy);
			ctx.drawImage(pick(s), 0, 0, iw, ih);
		}
		ctx.restore();
	}
}


// ---- image adjustments ----
//
// adj = {
//   match:       0..100   strength of "match to sets": map the brightness distribution of the
//                         studs to the brightness distribution of the available parts
//   matchTarget: [[luma, count], ...] of the available parts, or null
//   brightness:  -100..100 (midtone / gamma curve, keeps black and white)
//   contrast:    -100..100
//   saturation:  -100..100
//   temperature: -100..100 (negative = cooler / bluer, positive = warmer / more orange)
//   sharpen:     0..100    (unsharp mask with a radius of about one stud)
// }
// Order: color (temperature, saturation) -> match to sets -> brightness / contrast -> sharpen.
// "Match" comes before brightness / contrast, so those still work as fine tuning on top of it.

const ADJUST_NEUTRAL = { match: 0, matchTarget: null, brightness: 0, contrast: 0, saturation: 0, temperature: 0, sharpen: 0 };

function isBlackPixel(px, i) {
	return px[i] === 0 && px[i + 1] === 0 && px[i + 2] === 0;
}

function luma(r, g, b) {
	return 0.299 * r + 0.587 * g + 0.114 * b;
}

// Brightness (gamma) and contrast as one lookup table for the color channels
function toneLUT(brightness, contrast) {
	const gamma = Math.pow(2, -brightness / 100 * 1.3);
	const c = 1 + contrast / 100;
	const lut = new Float32Array(256);
	for (let v = 0; v < 256; v++) {
		const x = 255 * Math.pow(v / 255, gamma);
		lut[v] = Math.min(255, Math.max(0, (x - 127.5) * c + 127.5));
	}
	return lut;
}

// Monotonic mapping of luminance values (0..255) such that the luminance distribution of
// `studLumas` follows the distribution of the parts in `target` ([[luma, count], ...]).
// Every part color is spread out a bit (Gaussian), so the mapping stays smooth instead of
// posterizing the image into a few brightness levels. strength 0..1 blends with the identity.
// studWeights (optional): how much each stud counts (e.g. low-priority background counts less).
function matchLUT(studLumas, target, strength, studWeights) {
	const lut = new Float32Array(256);
	for (let v = 0; v < 256; v++) lut[v] = v;
	if (!target || target.length === 0 || studLumas.length === 0 || strength <= 0) return lut;

	// source: midpoint CDF of the (weighted) stud luminances
	const hist = new Float64Array(256);
	let totalWeight = 0;
	for (let i = 0; i < studLumas.length; i++) {
		const w = studWeights ? studWeights[i] : 1;
		hist[Math.max(0, Math.min(255, Math.round(studLumas[i])))] += w;
		totalWeight += w;
	}
	if (totalWeight <= 0) return lut;
	const p = new Float64Array(256);
	let cum = 0;
	for (let v = 0; v < 256; v++) {
		p[v] = (cum + hist[v] / 2) / totalWeight;
		cum += hist[v];
	}
	// target: CDF of the smoothed parts distribution
	const SIGMA = 14;
	const dens = new Float64Array(256);
	for (const [l, n] of target) {
		for (let v = 0; v < 256; v++) dens[v] += n * Math.exp(-((v - l) ** 2) / (2 * SIGMA * SIGMA));
	}
	const cdf = new Float64Array(257);   // cdf[v] = mass below v
	for (let v = 0; v < 256; v++) cdf[v + 1] = cdf[v] + dens[v];
	const total = cdf[256];
	// invert the target CDF (both are monotonic -> single sweep)
	let t = 0;
	for (let v = 0; v < 256; v++) {
		const q = p[v] * total;
		while (t < 255 && cdf[t + 1] < q) t++;
		const span = cdf[t + 1] - cdf[t];
		const inv = t + (span > 0 ? (q - cdf[t]) / span : 0.5);
		lut[v] = v + strength * (inv - v);
	}
	return lut;
}

// three box blurs ~ Gaussian; ch (w x h floats) is blurred in place
function blurChannel(ch, w, h, r) {
	const tmp = new Float32Array(Math.max(w, h));
	for (let pass = 0; pass < 3; pass++) {
		for (let y = 0; y < h; y++) {          // horizontal
			const o = y * w;
			let sum = 0;
			for (let x = -r; x <= r; x++) sum += ch[o + Math.min(w - 1, Math.max(0, x))];
			for (let x = 0; x < w; x++) {
				tmp[x] = sum / (2 * r + 1);
				sum += ch[o + Math.min(w - 1, x + r + 1)] - ch[o + Math.max(0, x - r)];
			}
			for (let x = 0; x < w; x++) ch[o + x] = tmp[x];
		}
		for (let x = 0; x < w; x++) {          // vertical
			let sum = 0;
			for (let y = -r; y <= r; y++) sum += ch[Math.min(h - 1, Math.max(0, y)) * w + x];
			for (let y = 0; y < h; y++) {
				tmp[y] = sum / (2 * r + 1);
				sum += ch[Math.min(h - 1, y + r + 1) * w + x] - ch[Math.max(0, y - r) * w + x];
			}
			for (let y = 0; y < h; y++) ch[y * w + x] = tmp[y];
		}
	}
}

/**
 * Apply all adjustments to the work image in place.
 * px: RGBA of the work image (ww = W*k, wh = H*k)
 * studWeights: W*H (row-major) weight of each stud for "match to sets" (0 = left empty), or null
 */
function adjustWorkPixels(px, ww, wh, k, adj, studWeights) {
	adj = Object.assign({}, ADJUST_NEUTRAL, adj);
	const n = ww * wh;
	const f = new Float32Array(n * 3);   // float copy, avoids rounding between the steps
	for (let i = 0; i < n; i++) { f[3 * i] = px[4 * i]; f[3 * i + 1] = px[4 * i + 1]; f[3 * i + 2] = px[4 * i + 2]; }

	// 1. color: temperature (white balance gains) and saturation
	const temp = adj.temperature / 100 * 0.25, sat = 1 + adj.saturation / 100;
	if (temp !== 0 || sat !== 1) {
		for (let i = 0; i < 3 * n; i += 3) {
			let r = f[i] * (1 + temp), g = f[i + 1], b = f[i + 2] * (1 - temp);
			const y = luma(r, g, b);
			r = y + (r - y) * sat; g = y + (g - y) * sat; b = y + (b - y) * sat;
			f[i] = Math.min(255, Math.max(0, r)); f[i + 1] = Math.min(255, Math.max(0, g)); f[i + 2] = Math.min(255, Math.max(0, b));
		}
	}

	// 2. match to sets: luminance distribution of the (not ignored) studs -> parts distribution
	if (adj.match > 0 && adj.matchTarget && adj.matchTarget.length > 0) {
		const W = ww / k, H = wh / k, kk = k * k;
		const studLumas = new Float32Array(W * H);
		for (let by = 0; by < H; by++) {
			for (let bx = 0; bx < W; bx++) {
				let sum = 0;
				for (let y = by * k; y < (by + 1) * k; y++) {
					for (let x = bx * k; x < (bx + 1) * k; x++) {
						const i = y * ww + x;
						sum += luma(f[3 * i], f[3 * i + 1], f[3 * i + 2]);
					}
				}
				studLumas[by * W + bx] = sum / kk;
			}
		}
		const lut = matchLUT(studLumas, adj.matchTarget, adj.match / 100, studWeights);
		for (let i = 0; i < 3 * n; i += 3) {
			const y = luma(f[i], f[i + 1], f[i + 2]);
			const yi = Math.min(254, Math.floor(y)), t = y - yi;
			const y2 = Math.min(255, Math.max(0, lut[yi] + t * (lut[yi + 1] - lut[yi])));
			// change luminance, keep the hue: darken towards black, brighten towards white
			if (y2 <= y) {
				const s = y > 0 ? y2 / y : 0;
				f[i] *= s; f[i + 1] *= s; f[i + 2] *= s;
			} else {
				const s = (y2 - y) / (255 - y);
				f[i] += (255 - f[i]) * s; f[i + 1] += (255 - f[i + 1]) * s; f[i + 2] += (255 - f[i + 2]) * s;
			}
		}
	}

	// 3. brightness / contrast
	if (adj.brightness !== 0 || adj.contrast !== 0) {
		const lut = toneLUT(adj.brightness, adj.contrast);
		for (let i = 0; i < 3 * n; i++) {
			const v = f[i], vi = Math.min(254, Math.floor(v)), t = v - vi;
			f[i] = lut[vi] + t * (lut[vi + 1] - lut[vi]);
		}
	}

	// 4. sharpen: unsharp mask, radius ~ one stud
	if (adj.sharpen > 0) {
		const amount = adj.sharpen / 100 * 2;
		const r = Math.max(1, Math.round(k * 0.6));
		for (let c = 0; c < 3; c++) {
			const ch = new Float32Array(n);
			for (let i = 0; i < n; i++) ch[i] = f[3 * i + c];
			blurChannel(ch, ww, wh, r);
			for (let i = 0; i < n; i++) f[3 * i + c] += amount * (f[3 * i + c] - ch[i]);
		}
	}

	for (let i = 0; i < n; i++) { px[4 * i] = f[3 * i]; px[4 * i + 1] = f[3 * i + 1]; px[4 * i + 2] = f[3 * i + 2]; }   // Uint8ClampedArray clamps
}


// ---- full pipeline ----

// Oversampling factor: the crop is rendered at (W*k) x (H*k), adjusted there, then averaged
// down in exact k x k blocks.
function pipelineOversample(W, H) {
	return Math.max(1, Math.min(16, Math.ceil(400 / Math.max(W, H))));
}

// How strongly color errors count in the solver, relative to normal studs
const WEIGHT_BACKGROUND_LOW = 0.25;   // background with "lower priority"
const WEIGHT_FOCUS = 4;               // regions marked as focus

// The mask (BackgroundMask.canvas: red = background, green = focus) drawn through the crop
// transform at work size: fraction of background / focus per pixel.
function renderMaskFractions(src, st, ww, wh, maskCanvas) {
	const n = ww * wh;
	const mc = document.createElement('canvas');
	mc.width = ww;
	mc.height = wh;
	const mctx = mc.getContext('2d');
	src.draw(mctx, st, ww, wh, maskCanvas);
	const md = mctx.getImageData(0, 0, ww, wh).data;
	const bg = new Float32Array(n), focus = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		const a = md[i * 4 + 3] / 255;
		bg[i] = md[i * 4] / 255 * a;
		focus[i] = md[i * 4 + 1] / 255 * a;
	}
	return { bg, focus };
}

// "leave empty": a pixel is empty if it is mostly background, a stud if at least half of its pixels are
function isEmptyPixel(bgFraction) {
	return bgFraction >= 0.5 ? 1 : 0;
}
function isEmptyStud(emptyPixels, pixelsPerStud) {
	return emptyPixels * 2 >= pixelsPerStud ? 1 : 0;
}

// Number of studs that stay empty with "leave empty" (same rule as renderMosaicInput, but only
// renders the mask - cheap enough to update the part count on every change)
function countEmptyStuds(src, st, W, H, maskCanvas) {
	const k = pipelineOversample(W, H), ww = W * k, kk = k * k;
	const { bg } = renderMaskFractions(src, st, ww, H * k, maskCanvas);
	let count = 0;
	for (let by = 0; by < H; by++) {
		for (let bx = 0; bx < W; bx++) {
			let empty = 0;
			for (let y = by * k; y < (by + 1) * k; y++) {
				let i = y * ww + bx * k;
				for (let x = 0; x < k; x++, i++) empty += isEmptyPixel(bg[i]);
			}
			count += isEmptyStud(empty, kk);
		}
	}
	return count;
}

/**
 * Render the mosaic input from the source image.
 * @param maskOpts  null, or { canvas, mode }: canvas = BackgroundMask.canvas (red = background,
 *                  green = focus), mode = 'normal' | 'low' | 'empty' (what happens to the background)
 * @returns {{work, ignore, data, rawSmall, weights, k}}
 *   work:     adjusted crop at (W*k) x (H*k)                    (for the thumbnail)
 *   ignore:   (W*k) x (H*k), 1 = background left empty         (null unless mode 'empty')
 *   bg, focus: (W*k) x (H*k) fraction of background / focus per pixel (null without mask)
 *   data:     adjusted image at W x H                           (input for the solver)
 *   rawSmall: W x H, pure black (0,0,0) where the stud is left empty (at least half of it is background)
 *   weights:  W x H (row-major) error weight per stud, or null if all studs count the same
 *   sub:      adjusted image at (W*subS) x (H*subS) RGBA        (only with subS, for shaped parts)
 * @param subS  sub-pixels per stud side for "sub" (the oversampling k is then a multiple of it)
 */
function renderMosaicInput(src, st, W, H, adj, maskOpts, k, subS) {
	if (k === undefined) k = pipelineOversample(W, H);
	if (subS) k = Math.ceil(k / subS) * subS;
	const ww = W * k, wh = H * k, n = ww * wh;
	const work = document.createElement('canvas');
	work.width = ww;
	work.height = wh;
	const ctx = work.getContext('2d');
	ctx.fillStyle = '#000';
	ctx.fillRect(0, 0, ww, wh);
	src.draw(ctx, st, ww, wh);

	// mask, transformed exactly like the image: fraction of background / focus per pixel
	let bg = null, focus = null, ignore = null;
	const mode = maskOpts ? maskOpts.mode : 'normal';
	if (maskOpts) {
		({ bg, focus } = renderMaskFractions(src, st, ww, wh, maskOpts.canvas));
		if (mode === 'empty') {
			ignore = new Uint8Array(n);
			for (let i = 0; i < n; i++) ignore[i] = isEmptyPixel(bg[i]);
		}
	}

	// per stud: left empty? / weight (average over the stud of background / focus / normal weights)
	// "match to sets" is fitted to the subject only, unless the background is treated normally:
	// a background with lower priority gets the leftover parts anyway, and must not pull the
	// brightness of the subject (e.g. a large white wall would darken the face).
	const kk = k * k;
	const bgWeight = mode === 'low' ? WEIGHT_BACKGROUND_LOW : 1;
	const studIgnored = new Uint8Array(W * H);
	const weights = new Float32Array(W * H).fill(1);
	const matchWeights = bg ? new Float32Array(W * H).fill(1) : null;
	let weighted = false;
	if (bg) {
		for (let by = 0; by < H; by++) {
			for (let bx = 0; bx < W; bx++) {
				let ignored = 0, bgSum = 0, focusSum = 0;
				for (let y = by * k; y < (by + 1) * k; y++) {
					let i = y * ww + bx * k;
					for (let x = 0; x < k; x++, i++) {
						if (ignore) ignored += ignore[i];
						bgSum += bg[i]; focusSum += focus[i];
					}
				}
				const s = by * W + bx;
				studIgnored[s] = isEmptyStud(ignored, kk);
				const fb = bgSum / kk, ff = focusSum / kk;
				weights[s] = fb * bgWeight + ff * WEIGHT_FOCUS + Math.max(0, 1 - fb - ff);
				if (Math.abs(weights[s] - 1) > 1e-3) weighted = true;
				if (mode !== 'normal') matchWeights[s] = Math.max(0, 1 - fb);
			}
		}
	}

	const img = ctx.getImageData(0, 0, ww, wh);
	adjustWorkPixels(img.data, ww, wh, k, adj, matchWeights);
	ctx.putImageData(img, 0, 0);

	// exact k x k box average
	const px = img.data;
	const data = new ImageData(W, H);
	const rawSmall = new Uint8ClampedArray(W * H * 4);
	for (let by = 0; by < H; by++) {
		for (let bx = 0; bx < W; bx++) {
			let r = 0, g = 0, b = 0;
			for (let y = by * k; y < (by + 1) * k; y++) {
				let i = y * ww + bx * k;
				for (let x = 0; x < k; x++, i++) {
					r += px[i * 4]; g += px[i * 4 + 1]; b += px[i * 4 + 2];
				}
			}
			const o = (by * W + bx) * 4;
			data.data[o] = r / kk;
			data.data[o + 1] = g / kk;
			data.data[o + 2] = b / kk;
			data.data[o + 3] = 255;
			const rv = studIgnored[by * W + bx] ? 0 : 255;
			rawSmall[o] = rawSmall[o + 1] = rawSmall[o + 2] = rv;
			rawSmall[o + 3] = 255;
		}
	}
	let sub = null;
	if (subS) {
		// exact (k/subS) x (k/subS) box average
		const f = k / subS, sw = W * subS, sh = H * subS, ff = f * f;
		sub = new Uint8ClampedArray(sw * sh * 4);
		for (let sy = 0; sy < sh; sy++) {
			for (let sx = 0; sx < sw; sx++) {
				let r = 0, g = 0, b = 0;
				for (let y = sy * f; y < (sy + 1) * f; y++) {
					let i = y * ww + sx * f;
					for (let x = 0; x < f; x++, i++) {
						r += px[i * 4]; g += px[i * 4 + 1]; b += px[i * 4 + 2];
					}
				}
				const o = (sy * sw + sx) * 4;
				sub[o] = r / ff; sub[o + 1] = g / ff; sub[o + 2] = b / ff; sub[o + 3] = 255;
			}
		}
	}
	return { work, ignore, bg, focus, data, rawSmall, weights: weighted ? weights : null, k, sub };
}

if (typeof module !== 'undefined' && module.exports) {
	module.exports = { adjustWorkPixels, matchLUT, toneLUT, luma };
}
