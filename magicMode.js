// Magic mode: tries many settings of the adjust sliders, solves the mosaic for each and keeps the
// one that looks closest to the photo (score below). Sliders and preview show the best settings
// found so far while it runs.
//
// Optimizer: every trial is cheap (render + solve, ~50-150 ms at 48x48), so ~90 trials fit in a
// few seconds. That is too many for Bayesian optimization to pay off, and the score is a bit
// rugged (the parts are discrete). So: a Latin hypercube sample spread over the whole range
// (global look), then a pattern search from the best point: each slider a step up and down, the
// step halved when nothing improves (local polish).

// [slider key, lowest, highest value tried]; sharpen keeps the user's value
const MAGIC_PARAMS = [
	["match", 0, 100],
	["brightness", -50, 50],
	["contrast", -50, 50],
	["saturation", -50, 80],
	["temperature", -40, 40],
	["colorWeight", -100, 100],
];
const MAGIC_BUDGET = 90;      // trials
const MAGIC_LHS = 16;         // of them spread over the whole range first
const MAGIC_SEED = 12345;     // same jitter in every trial, so the scores are comparable
// score = mean ΔE2000 per stud + mean ΔE2000 seen from a distance + SSIM_WEIGHT * (1 - SSIM of the
// lightness) + SPECKLE_WEIGHT * speckle (color jumps between neighbours that the photo does not have)
const SSIM_WEIGHT = 25;
const SPECKLE_WEIGHT = 0.5;


// ---- score: how close the mosaic looks to the photo (lower is better) ----
// orig: RGBA W x H (row-major) of the photo without adjustments; seen: RGB per stud (row-major)
// of the mosaic as seen (part and plate mixed); weights: per stud (focus / background) or null;
// ignored: per stud, 1 = left empty (not scored)
function mosaicScore(orig, seen, W, H, weights, ignored) {
	const N = W * H;
	const lab = new Float64Array(6);
	const linO = [0, 1, 2].map(() => new Float32Array(N)), linM = [0, 1, 2].map(() => new Float32Array(N));
	const LO = new Float32Array(N), LM = new Float32Array(N);
	const labO = new Float64Array(3 * N), labM = new Float64Array(3 * N);
	let near = 0, wSum = 0;
	for (let i = 0; i < N; i++) {
		const o = [orig[4 * i], orig[4 * i + 1], orig[4 * i + 2]];
		const m = ignored[i] ? o : [seen[3 * i], seen[3 * i + 1], seen[3 * i + 2]];
		for (let c = 0; c < 3; c++) { linO[c][i] = toLinear(o[c]); linM[c][i] = toLinear(m[c]); }
		rgbToLab(o[0], o[1], o[2], lab, 0);
		rgbToLab(m[0], m[1], m[2], lab, 3);
		LO[i] = lab[0]; LM[i] = lab[3];
		labO.set(lab.subarray(0, 3), 3 * i); labM.set(lab.subarray(3, 6), 3 * i);
		if (ignored[i]) continue;
		const w = weights ? weights[i] : 1;
		near += w * Math.sqrt(deltaE00sq(lab[0], lab[1], lab[2], lab[3], lab[4], lab[5]));
		wSum += w;
	}
	if (wSum === 0) return { score: 0, near: 0, far: 0, ssim: 1, speckle: 0 };
	near /= wSum;

	// seen from a distance: both blurred by about a stud (in linear light, as the eye mixes)
	for (let c = 0; c < 3; c++) { blurChannel(linO[c], W, H, 1); blurChannel(linM[c], W, H, 1); }
	let far = 0;
	for (let i = 0; i < N; i++) {
		if (ignored[i]) continue;
		rgbToLab(fromLinear(linO[0][i]), fromLinear(linO[1][i]), fromLinear(linO[2][i]), lab, 0);
		rgbToLab(fromLinear(linM[0][i]), fromLinear(linM[1][i]), fromLinear(linM[2][i]), lab, 3);
		far += (weights ? weights[i] : 1) * Math.sqrt(deltaE00sq(lab[0], lab[1], lab[2], lab[3], lab[4], lab[5]));
	}
	far /= wSum;

	// structure: SSIM of the lightness (L* 0..100), local windows of a few studs. Rewards a mosaic
	// that keeps the light / dark pattern and contrast of the photo, even where single colors are off.
	const blurred = (a) => { const b = Float32Array.from(a); blurChannel(b, W, H, 1); return b; };
	const prod = (a, b) => a.map((v, i) => v * b[i]);
	const mO = blurred(LO), mM = blurred(LM);
	const sOO = blurred(prod(LO, LO)), sMM = blurred(prod(LM, LM)), sOM = blurred(prod(LO, LM));
	const C1 = 1, C2 = 9;   // (0.01 * 100)², (0.03 * 100)²
	let ssim = 0;
	for (let i = 0; i < N; i++) {
		if (ignored[i]) continue;
		const vO = sOO[i] - mO[i] * mO[i], vM = sMM[i] - mM[i] * mM[i], cov = sOM[i] - mO[i] * mM[i];
		const s = ((2 * mO[i] * mM[i] + C1) * (2 * cov + C2)) / ((mO[i] * mO[i] + mM[i] * mM[i] + C1) * (vO + vM + C2));
		ssim += (weights ? weights[i] : 1) * s;
	}
	ssim /= wSum;

	// speckle: for each pair of neighbours, how much more the mosaic jumps in color than the photo
	const dE = (a, i, j) => Math.sqrt(deltaE00sq(a[3 * i], a[3 * i + 1], a[3 * i + 2], a[3 * j], a[3 * j + 1], a[3 * j + 2]));
	let speckle = 0, pairs = 0;
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		const i = y * W + x;
		if (ignored[i]) continue;
		for (const j of [x + 1 < W ? i + 1 : -1, y + 1 < H ? i + W : -1]) {
			if (j < 0 || ignored[j]) continue;
			speckle += Math.max(0, dE(labM, i, j) - dE(labO, i, j));
			pairs++;
		}
	}
	if (pairs) speckle /= pairs;
	return { score: near + far + SSIM_WEIGHT * (1 - ssim) + SPECKLE_WEIGHT * speckle, near, far, ssim, speckle };
}


// ---- the run ----
const magicMode = (() => {
	let run = null;          // { cancelled } while running
	let undoValues = null;   // slider values before the last run
	// Locks: a locked slider keeps its value, Magic only changes the others. The lock buttons appear
	// once Magic has produced a result (so they read as part of it); from then on a slider moved by
	// hand locks itself ("brighter, please - and fit the rest to it").
	const locked = new Set();
	let locksShown = false;
	const ICON_LOCK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>';
	const ICON_UNLOCK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 9.9-1"></path></svg>';
	const freeParams = () => MAGIC_PARAMS.filter(([k]) => !locked.has(k));

	const el = (id) => document.getElementById(id);
	const sliderValues = () => Object.fromEntries(MAGIC_PARAMS.map(([k]) => [k, Number(el(`${k}Range`).value)]));
	const setSliders = (vals) => {
		for (const [k, v] of Object.entries(vals)) el(`${k}Range`).value = v;
		updateAdjustmentLabels();
	};

	function updateLocks() {
		el("panelAdjust").classList.toggle("magic-locks", locksShown);
		for (const [k] of MAGIC_PARAMS) {
			const b = el(`${k}Lock`), on = locked.has(k);
			const name = el(`${k}RangeLabel`).textContent;
			b.innerHTML = on ? ICON_LOCK : ICON_UNLOCK;
			b.setAttribute("aria-pressed", on);
			b.setAttribute("aria-label", `Lock ${name} for Magic`);
			b.title = on
				? `${name} is locked: Magic keeps this value and fits the other sliders to it. Click to let Magic change it again.`
				: `${name} is free: Magic may change it. Click to lock it, so Magic keeps your value (moving the slider locks it, too).`;
		}
		const btn = el("magicButton"), free = freeParams().length;
		btn.dataset.title = free === 0
			? "All sliders are locked: unlock one (padlock next to its value) for Magic to optimize"
			: free === MAGIC_PARAMS.length
				? "Magic: tries many slider settings and keeps the one that looks closest to your photo"
				: `Magic: optimizes the ${free} unlocked slider${free > 1 ? "s" : ""}, keeps the locked one${MAGIC_PARAMS.length - free > 1 ? "s" : ""}`;
		if (!run) { btn.title = btn.dataset.title; btn.disabled = free === 0; }
	}
	function showLocks() {
		if (locksShown) return;
		locksShown = true;
		updateLocks();
	}

	function setRunning(on) {
		const btn = el("magicButton");
		btn.classList.toggle("running", on);
		btn.querySelector(".magic-label").textContent = on ? "Stop" : "Magic";
		btn.title = on ? "Stop and keep the best settings so far" : btn.dataset.title;
		if (!on) btn.disabled = freeParams().length === 0;
		el("magicProgress").hidden = !on;
		document.getElementById("panelAdjust").classList.toggle("magic-running", on);
	}
	// let the browser paint (sliders, progress, preview) before the next trial: without the worker
	// (e.g. the page opened as a file) the solver runs on the page's thread and would block it all
	// run long. Falls back to a timer where frames are paused (hidden tab).
	const paintPause = () => new Promise(resolve => {
		let done = false;
		const go = () => { if (!done) { done = true; setTimeout(resolve, 0); } };
		requestAnimationFrame(go);
		setTimeout(go, 100);
	});
	function progress(done, total) {
		el("magicProgress").firstElementChild.style.width = `${(100 * done / total).toFixed(1)}%`;
		setMosaicStatus(`Magic · trying ${done} of ${total}`);
	}

	async function start() {
		if (run || !validImagePresent || !sourceImage) return;
		const s = getMosaicSettings();
		if (requiredPartCount(s) > updatePartList()) return;
		const params = freeParams();   // the unlocked sliders
		if (params.length === 0) return;
		clearTimeout(updateTimer);
		solveSeq++;   // a calculation still running for the sliders is outdated now
		const me = run = { cancelled: false };
		undoValues = sliderValues();
		el("magicNote").hidden = true;
		setRunning(true);
		setMosaicStale(false);

		const colorList = JSON.parse(JSON.stringify(fullPartList));
		const subS = colorList.some(part => isShapedPart(part[4])) ? SUB_PIXELS : undefined;
		// the photo as it is: no adjustments
		const plain = renderCurrentInput(undefined, Object.assign({}, ADJUST_NEUTRAL, { colorWeight: 0 }));
		const orig = plain.data.data, W = s.W, H = s.H;
		const ignored = new Uint8Array(W * H);
		for (let i = 0; i < W * H; i++) ignored[i] = plain.rawSmall[4 * i] === 0 ? 1 : 0;
		if (!s.ignoreBackground) ignored.fill(0);
		const baseAdj = getAdjustments();   // match target, sharpen

		const cache = new Map();
		let best = null, baseline = null, n = 0;
		const evaluate = async (vals) => {
			const key = params.map(([k]) => vals[k]).join(",");
			if (cache.has(key)) return cache.get(key);
			n++;
			progress(n, MAGIC_BUDGET);
			await paintPause();
			if (me.cancelled) throw "cancelled";
			const adj = Object.assign({}, baseAdj, vals);
			const r = renderCurrentInput(subS, adj);
			const job = solverJob(r, s, adj, colorList);
			job.seed = MAGIC_SEED;
			const result = await runSolver(job, () => {});
			if (me.cancelled || result === null) throw "cancelled";
			const im = buildMosaicImage(result.outCol, result.outRot, colorList, W, H);
			const seen = new Float32Array(3 * W * H);
			for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) seen.set(seenColor(im[x][y]), 3 * (y * W + x));
			const sc = mosaicScore(orig, seen, W, H, r.weights, ignored);
			const ev = { vals, score: sc.score, detail: sc };
			cache.set(key, ev);
			if (!best || ev.score < best.score) {
				best = ev;
				setSliders(vals);
				finalMosaicIm = im;
				finalColorList = colorList;
				drawMosaic(im);
				updateColorUsage();
			}
			return ev;
		};

		// slider values <-> unit cube
		const toVals = (u) => Object.fromEntries(params.map(([k, lo, hi], i) => [k, Math.round(lo + u[i] * (hi - lo))]));
		const toUnit = (vals) => params.map(([k, lo, hi]) => Math.min(1, Math.max(0, (vals[k] - lo) / (hi - lo))));
		const pick = (vals) => Object.fromEntries(params.map(([k]) => [k, vals[k]]));
		let seed = MAGIC_SEED;
		const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

		try {
			// 1. the current settings and the defaults
			baseline = await evaluate(pick(undoValues));
			await evaluate(pick(Object.fromEntries(ADJUSTMENT_SLIDERS.map(([k, , d]) => [k, d]))));
			// 2. Latin hypercube: every slider range cut into MAGIC_LHS slices, each slice used once
			const d = params.length;
			const perms = params.map(() => {
				const p = Array.from({ length: MAGIC_LHS }, (_, i) => i);
				for (let i = p.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; }
				return p;
			});
			for (let j = 0; j < MAGIC_LHS && n < MAGIC_BUDGET; j++) {
				await evaluate(toVals(perms.map(p => (p[j] + rnd()) / MAGIC_LHS)));
			}
			// 3. pattern search around the best point
			let step = 0.25;
			while (step >= 1 / 64 && n < MAGIC_BUDGET) {
				let improved = false;
				for (let i = 0; i < d && n < MAGIC_BUDGET; i++) {
					for (const dir of [1, -1]) {
						if (n >= MAGIC_BUDGET) break;
						const u = toUnit(best.vals);
						u[i] = Math.min(1, Math.max(0, u[i] + dir * step));
						const before = best;
						await evaluate(toVals(u));
						if (best !== before) { improved = true; break; }
					}
				}
				if (!improved) step /= 2;
			}
		} catch (e) {
			if (e !== "cancelled") { console.error(e); setMosaicStatus("Magic failed", "warn"); }
		}
		if (run !== me) return;   // stopped by a change by hand: that change takes over
		run = null;
		setRunning(false);
		if (!best) { scheduleMosaicUpdate(0); return; }
		setSliders(best.vals);
		setMosaicStale(false);
		updateCompareAvailability();
		el("buttonDownloadPDF").disabled = false;
		setMosaicStatus("Up to date · magic", "ok");
		const gain = baseline && baseline.score > 0 ? Math.round(100 * (1 - best.score / baseline.score)) : 0;
		el("magicNoteText").textContent = gain > 0
			? `Tried ${n} settings: ${gain} % closer to the photo than before.`
			: `Tried ${n} settings: your settings were already the best.`;
		el("magicNote").hidden = false;
		showLocks();
		console.log("magic", n, "trials", JSON.stringify(best.vals), JSON.stringify(best.detail), "baseline", baseline && baseline.score);
	}

	// stop a run; keep = true (Stop button): keep the best so far, false: a change by hand takes over
	function stop(keep) {
		if (!run) return;
		run.cancelled = true;   // the loop ends after the current trial, without touching anything
		run = null;
		setRunning(false);
		if (keep) {
			// sliders and preview already show the best settings so far
			cancelSolve();
			setMosaicStale(false);
			setMosaicStatus("Up to date · magic (stopped)", "ok");
			if (finalMosaicIm.length) { el("buttonDownloadPDF").disabled = false; showLocks(); }
		}
	}

	function init() {
		const btn = el("magicButton");
		btn.dataset.title = btn.title;
		btn.addEventListener("click", () => run ? stop(true) : start());
		el("magicUndo").addEventListener("click", () => {
			el("magicNote").hidden = true;
			if (undoValues) { setSliders(undoValues); scheduleMosaicUpdate(0); }
		});
		// a lock button next to each value badge (hidden until Magic has run)
		for (const [k] of MAGIC_PARAMS) {
			const b = document.createElement("button");
			b.type = "button";
			b.className = "lock-btn";
			b.id = `${k}Lock`;
			el(`${k}RangeValue`).before(b);
			b.addEventListener("click", () => {
				if (locked.has(k)) locked.delete(k); else locked.add(k);
				updateLocks();
			});
			// moved by hand (not by a reset, a double-click or Magic itself) -> locked
			el(`${k}Range`).addEventListener("input", (e) => {
				if (e.isTrusted && locksShown && !locked.has(k)) { locked.add(k); updateLocks(); }
			});
		}
		// "Reset" also unlocks all sliders
		el("adjustReset").addEventListener("click", () => { locked.clear(); updateLocks(); });
		updateLocks();
	}

	return { start, stop, init, get running() { return run !== null; }, get locked() { return [...locked]; } };
})();

magicMode.init();
