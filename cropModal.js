// Image editor modal with two tabs:
//   Frame:      pan (drag), zoom (wheel / pinch / slider), rotate (slider, 90° buttons), flip.
//               The crop box stays fixed in the middle of the view; the image moves underneath it.
//   Background: mark regions (superpixels) as background or subject by clicking / dragging.
//
// Usage: CropModal.open(sourceImage, cropState, backgroundMask, tab, getSettings, onApply)
//   backgroundMask: BackgroundMask or null
//   tab:            'frame' | 'background'
//   getSettings():  { W, H }                          current mosaic size (for the crop aspect ratio)
//   onApply(newCropState, newMask)                    newMask: BackgroundMask or null (nothing marked)

const CropModal = (() => {
	const el = document.getElementById('cropModal');
	const canvas = document.getElementById('cropCanvas');
	const ctx = canvas.getContext('2d');
	const zoomRange = document.getElementById('cropZoomRange');
	const angleRange = document.getElementById('cropAngleRange');
	const angleLabel = document.getElementById('cropAngleLabel');
	const hint = document.getElementById('cropHint');
	const detailRange = document.getElementById('maskDetailRange');
	const undoButton = document.getElementById('maskUndo');
	const ZOOM_STEPS = 1000;
	let modal = null;

	let src = null, draft = null, getSettings = null, onApply = null;
	let tab = 'frame';
	let drawPending = false, gridUntil = 0, gridTimer = null;
	const pointers = new Map();

	// background tab state
	let mask = null;              // BackgroundMask being edited (copy)
	let seg = null;               // current superpixel segmentation
	let analyzing = false;
	let undoStack = [];
	let paint = null;             // { value, touched: Uint8Array, last: {x, y} } while dragging
	const overlay = document.createElement('canvas');

	const dpr = () => window.devicePixelRatio || 1;

	function aspect() {
		const s = getSettings();
		return s.W / s.H;
	}

	// crop box placement in the view (device pixels) and view scale (view px per source px)
	function viewGeometry() {
		const cw = canvas.width, ch = canvas.height, a = aspect();
		const boxVH = Math.min(ch * 0.82, cw * 0.82 / a), boxVW = boxVH * a;
		const box = cropBox(draft, src.w, src.h, a);
		return { cw, ch, boxVW, boxVH, bx: (cw - boxVW) / 2, by: (ch - boxVH) / 2, s: boxVH / box.bh, theta: box.theta };
	}

	function requestDraw() {
		if (drawPending) return;
		drawPending = true;
		requestAnimationFrame(() => { drawPending = false; draw(); });
	}

	// draw a layer given in source coordinates (image or mask overlay) with the view transform
	function drawLayer(g, layer) {
		ctx.save();
		ctx.imageSmoothingEnabled = true;
		ctx.imageSmoothingQuality = 'high';
		ctx.translate(g.cw / 2, g.ch / 2);
		ctx.scale(g.s, g.s);
		ctx.rotate(g.theta);
		if (draft.flip) ctx.scale(-1, 1);
		ctx.translate(-draft.cx, -draft.cy);
		ctx.drawImage(layer || src.level(g.s), 0, 0, src.w, src.h);
		ctx.restore();
	}

	function draw() {
		if (!src || canvas.width === 0) return;
		const g = viewGeometry();
		ctx.setTransform(1, 0, 0, 1, 0, 0);
		ctx.fillStyle = '#2b2b2b';
		ctx.fillRect(0, 0, g.cw, g.ch);
		drawLayer(g, null);

		if (tab === 'background' && mask && seg) {
			drawLayer(g, overlay);
		}

		// dim everything outside the crop box
		ctx.fillStyle = tab === 'frame' ? 'rgba(0, 0, 0, 0.6)' : 'rgba(0, 0, 0, 0.35)';
		ctx.beginPath();
		ctx.rect(0, 0, g.cw, g.ch);
		ctx.rect(g.bx, g.by, g.boxVW, g.boxVH);
		ctx.fill('evenodd');

		if (tab === 'frame') {
			// grid: thirds always, a fine grid while rotating (helps to judge "upright")
			const fine = performance.now() < gridUntil;
			const n = fine ? 12 : 3;
			ctx.lineWidth = dpr();
			ctx.strokeStyle = fine ? 'rgba(255, 255, 255, 0.45)' : 'rgba(255, 255, 255, 0.25)';
			ctx.beginPath();
			for (let i = 1; i < n; i++) {
				const x = g.bx + g.boxVW * i / n, y = g.by + g.boxVH * i / n;
				ctx.moveTo(x, g.by); ctx.lineTo(x, g.by + g.boxVH);
				ctx.moveTo(g.bx, y); ctx.lineTo(g.bx + g.boxVW, y);
			}
			ctx.stroke();
		}
		ctx.lineWidth = 2 * dpr();
		ctx.strokeStyle = '#ffffff';
		ctx.strokeRect(g.bx, g.by, g.boxVW, g.boxVH);

		if (analyzing) {
			ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
			ctx.fillRect(0, 0, g.cw, g.ch);
			ctx.fillStyle = '#ffffff';
			ctx.font = `${Math.round(20 * dpr())}px sans-serif`;
			ctx.textAlign = 'center';
			ctx.fillText('Analyzing image ...', g.cw / 2, g.ch / 2);
		}

		syncControls();
	}

	function syncControls() {
		zoomRange.value = Math.round(Math.log(draft.zoom) / Math.log(CROP_MAX_ZOOM) * ZOOM_STEPS);
		angleRange.value = draft.angle;
		angleLabel.textContent = `${draft.angle > 0 ? '+' : ''}${draft.angle.toFixed(1)}°`;
		undoButton.disabled = undoStack.length === 0;
	}

	// ---- tabs ----

	function setTab(t) {
		tab = t;
		document.getElementById('cropModalLabel').textContent = t === 'frame' ? 'Crop, zoom & rotate' : 'Background & focus';
		el.querySelectorAll('[data-tab-panel]').forEach(p => { p.hidden = p.dataset.tabPanel !== t; });
		hint.textContent = t === 'frame'
			? 'Drag to move, scroll or pinch to zoom.'
			: 'Fill similar: click a region to mark it and all connected regions of similar color. Brush: click or drag. Mark "Subject" to erase. Hold Shift to erase.';
		canvas.style.cursor = t === 'frame' ? 'grab' : 'crosshair';
		if (t === 'background') ensureAnalysis();
		requestDraw();
	}

	function detailSegments() {
		// slider 0..100 -> 150 .. 5000 regions (logarithmic)
		return Math.round(150 * Math.pow(5000 / 150, Number(detailRange.value) / 100));
	}

	// superpixels are computed on first use (takes a moment for large images)
	function ensureAnalysis() {
		if (seg || analyzing) return;
		analyzing = true;
		requestDraw();
		setTimeout(() => {
			if (!src.analysis) src.analysis = new ImageAnalysis(src);
			if (!mask) mask = new BackgroundMask(src.analysis);
			seg = src.analysis.segmentation(detailSegments());
			analyzing = false;
			updateOverlay();
			requestDraw();
		}, 30);
	}

	detailRange.addEventListener('change', () => {
		if (!src || !src.analysis) return;
		seg = null;
		ensureAnalysis();
	});

	// overlay at analysis resolution: background tinted red, region borders as thin lines
	function updateOverlay() {
		if (!mask || !seg) return;
		const w = mask.w, h = mask.h;
		if (overlay.width !== w || overlay.height !== h) { overlay.width = w; overlay.height = h; }
		const octx = overlay.getContext('2d');
		const img = octx.createImageData(w, h);
		const d = img.data;
		for (let i = 0; i < w * h; i++) {
			const j = i * 4;
			if (mask.data[i] === MASK_BACKGROUND) {
				d[j] = 255; d[j + 1] = 20; d[j + 2] = 60; d[j + 3] = seg.boundary[i] ? 200 : 140;
			} else if (mask.data[i] === MASK_FOCUS) {
				d[j] = 255; d[j + 1] = 200; d[j + 2] = 0; d[j + 3] = seg.boundary[i] ? 210 : 130;
			} else if (seg.boundary[i]) {
				d[j] = d[j + 1] = d[j + 2] = 255; d[j + 3] = 70;
			}
		}
		octx.putImageData(img, 0, 0);
	}

	function pushUndo() {
		undoStack.push(mask.data.slice());
		if (undoStack.length > 30) undoStack.shift();
	}

	// an operation that changed nothing should not leave an undo entry
	function dropUnchangedUndo() {
		const before = undoStack[undoStack.length - 1];
		if (before && before.every((v, i) => v === mask.data[i])) undoStack.pop();
		syncControls();
	}

	function maskChanged() {
		updateOverlay();
		requestDraw();
	}

	function maskOperation(op) {
		if (!mask || analyzing) return;
		pushUndo();
		op();
		maskChanged();
	}
	document.getElementById('maskUndo').addEventListener('click', () => {
		if (!mask || undoStack.length === 0) return;
		mask.data = undoStack.pop();
		maskChanged();
	});
	document.getElementById('maskInvert').addEventListener('click', () => maskOperation(() => mask.invert()));
	document.getElementById('maskClear').addEventListener('click', () => maskOperation(() => mask.clear()));
	document.getElementById('maskBlack').addEventListener('click', () => maskOperation(() => mask.addBlack()));

	// view position (device px) -> analysis pixel index, or -1 outside the image
	function viewToMaskIndex(x, y) {
		const g = viewGeometry();
		const d = cropViewToSource(draft, x - g.cw / 2, y - g.ch / 2, g.s);
		const sx = draft.cx + d[0], sy = draft.cy + d[1];
		const ax = Math.floor(sx * mask.w / src.w), ay = Math.floor(sy * mask.h / src.h);
		if (ax < 0 || ay < 0 || ax >= mask.w || ay >= mask.h) return -1;
		return ay * mask.w + ax;
	}

	function paintAt(x, y) {
		const i = viewToMaskIndex(x, y);
		if (i < 0) return false;
		const label = seg.labels[i];
		if (paint.touched[label]) return false;
		paint.touched[label] = 1;
		return mask.setRegion(seg, label, paint.value);
	}

	// paint along the line from the last position (so fast strokes don't skip regions)
	function paintTo(p) {
		let changed = false;
		const last = paint.last;
		const steps = last ? Math.max(1, Math.ceil(Math.hypot(p.x - last.x, p.y - last.y) / (3 * dpr()))) : 1;
		for (let s = 1; s <= steps; s++) {
			const t = s / steps;
			changed = paintAt(last ? last.x + (p.x - last.x) * t : p.x, last ? last.y + (p.y - last.y) * t : p.y) || changed;
		}
		paint.last = p;
		if (changed) maskChanged();
	}

	// value to paint: the selected mark; with Shift: erase (= subject)
	function paintValue(e) {
		if (e.shiftKey) return MASK_SUBJECT;
		if (document.getElementById('maskModeBackground').checked) return MASK_BACKGROUND;
		if (document.getElementById('maskModeFocus').checked) return MASK_FOCUS;
		return MASK_SUBJECT;
	}

	// ---- frame interaction ----

	function pan(dx, dy) {
		const g = viewGeometry();
		const d = cropViewToSource(draft, dx, dy, g.s);
		draft.cx -= d[0];
		draft.cy -= d[1];
	}

	// zoom by `factor`, keeping the image point under view position (mx, my) fixed
	function zoomAt(mx, my, factor) {
		const g = viewGeometry();
		const oldZoom = draft.zoom;
		draft.zoom = Math.min(CROP_MAX_ZOOM, Math.max(1, draft.zoom * factor));
		const sNew = g.s * draft.zoom / oldZoom;
		const d = cropViewToSource(draft, mx - g.cw / 2, my - g.ch / 2, 1);
		draft.cx += d[0] * (1 / g.s - 1 / sNew);
		draft.cy += d[1] * (1 / g.s - 1 / sNew);
	}

	function eventPos(e) {
		const r = canvas.getBoundingClientRect();
		return { x: (e.clientX - r.left) * canvas.width / r.width, y: (e.clientY - r.top) * canvas.height / r.height };
	}

	canvas.addEventListener('pointerdown', e => {
		canvas.setPointerCapture(e.pointerId);
		pointers.set(e.pointerId, eventPos(e));
		if (tab === 'frame') {
			canvas.style.cursor = 'grabbing';
		} else if (mask && seg && !analyzing && pointers.size === 1) {
			pushUndo();
			if (document.getElementById('maskToolFill').checked) {
				const p = eventPos(e);
				const i = viewToMaskIndex(p.x, p.y);
				if (i >= 0) {
					// tolerance slider 0..100 -> Lab distance 2..40
					const tolerance = 2 + 0.38 * Number(document.getElementById('maskToleranceRange').value);
					mask.fillSimilar(seg, seg.labels[i], paintValue(e), tolerance);
					maskChanged();
				}
				dropUnchangedUndo();
			} else {
				paint = { value: paintValue(e), touched: new Uint8Array(seg.count), last: null };
				paintTo(eventPos(e));
			}
		}
	});

	canvas.addEventListener('pointermove', e => {
		if (!pointers.has(e.pointerId)) return;
		const prev = pointers.get(e.pointerId), cur = eventPos(e);
		if (tab === 'background') {
			if (paint) paintTo(cur);
		} else if (pointers.size === 1) {
			pan(cur.x - prev.x, cur.y - prev.y);
		} else if (pointers.size === 2) {
			// pinch: pan with the midpoint, zoom with the finger distance
			let other = null;
			for (const [id, p] of pointers) if (id !== e.pointerId) other = p;
			const m0x = (prev.x + other.x) / 2, m0y = (prev.y + other.y) / 2;
			const m1x = (cur.x + other.x) / 2, m1y = (cur.y + other.y) / 2;
			const d0 = Math.hypot(prev.x - other.x, prev.y - other.y);
			const d1 = Math.hypot(cur.x - other.x, cur.y - other.y);
			pan(m1x - m0x, m1y - m0y);
			if (d0 > 0) zoomAt(m1x, m1y, d1 / d0);
		}
		pointers.set(e.pointerId, cur);
		if (tab === 'frame') requestDraw();
	});

	const endPointer = e => {
		pointers.delete(e.pointerId);
		if (pointers.size === 0) {
			canvas.style.cursor = tab === 'frame' ? 'grab' : 'crosshair';
			if (paint) {
				dropUnchangedUndo();
				paint = null;
			}
		}
	};
	canvas.addEventListener('pointerup', endPointer);
	canvas.addEventListener('pointercancel', endPointer);

	canvas.addEventListener('wheel', e => {
		if (tab !== 'frame') return;
		e.preventDefault();
		const p = eventPos(e);
		zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0015));
		requestDraw();
	}, { passive: false });

	zoomRange.addEventListener('input', () => {
		const z = Math.pow(CROP_MAX_ZOOM, Number(zoomRange.value) / ZOOM_STEPS);
		zoomAt(canvas.width / 2, canvas.height / 2, z / draft.zoom);
		requestDraw();
	});

	function showFineGrid() {
		gridUntil = performance.now() + 800;
		clearTimeout(gridTimer);
		gridTimer = setTimeout(requestDraw, 850);   // redraw once more to fade the grid out
	}

	function setAngle(a) {
		draft.angle = Math.max(-45, Math.min(45, a));
		showFineGrid();
		requestDraw();
	}

	angleRange.addEventListener('input', () => setAngle(Number(angleRange.value)));
	angleRange.addEventListener('dblclick', () => setAngle(0));
	angleLabel.addEventListener('click', () => setAngle(0));

	document.getElementById('cropRotateLeft').addEventListener('click', () => {
		draft.rot90 = (draft.rot90 + 3) % 4;
		requestDraw();
	});
	document.getElementById('cropRotateRight').addEventListener('click', () => {
		draft.rot90 = (draft.rot90 + 1) % 4;
		requestDraw();
	});
	document.getElementById('cropFlip').addEventListener('click', () => {
		cropFlipHorizontal(draft);
		requestDraw();
	});
	document.getElementById('cropReset').addEventListener('click', () => {
		draft = defaultCropState();
		requestDraw();
	});

	function apply(stretch) {
		draft.stretch = stretch;
		if (mask) mask.updateCanvas();
		onApply(Object.assign({}, draft), (mask && !mask.isEmpty()) ? mask : null);
		modal.hide();
	}
	document.getElementById('cropApply').addEventListener('click', () => apply(false));
	document.getElementById('cropStretch').addEventListener('click', () => apply(true));

	function resizeCanvas() {
		const r = canvas.getBoundingClientRect();
		canvas.width = Math.max(1, Math.round(r.width * dpr()));
		canvas.height = Math.max(1, Math.round(r.height * dpr()));
		requestDraw();
	}
	el.addEventListener('shown.bs.modal', resizeCanvas);
	window.addEventListener('resize', () => { if (el.classList.contains('show')) resizeCanvas(); });

	return {
		open(source, cropState, backgroundMask, startTab, settingsFn, applyFn) {
			src = source;
			draft = Object.assign({}, cropState);
			mask = backgroundMask ? backgroundMask.clone() : null;
			seg = null;
			analyzing = false;
			undoStack = [];
			paint = null;
			getSettings = settingsFn;
			onApply = applyFn;
			pointers.clear();
			if (!modal) modal = new bootstrap.Modal(el);
			setTab(startTab || 'frame');
			if (el.style.display === 'block' && !el.classList.contains('show')) {
				// still fading out after the last close: Bootstrap ignores show() during the transition
				el.addEventListener('hidden.bs.modal', () => modal.show(), { once: true });
			} else {
				modal.show();
			}
			if (el.classList.contains('show')) resizeCanvas();
		},
	};
})();
