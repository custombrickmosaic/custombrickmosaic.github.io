// "?v=..." of this script (set in index.html), passed on to the worker so that a new deploy
// never combines new page code with an old cached solver
const SCRIPT_VERSION = document.currentScript ? new URL(document.currentScript.src).search : "";
var fullPartList = [];       // all available parts of the selected sets (see updatePartList)
var finalMosaicIm = [];      // last calculated mosaic: [x][y] = [r, g, b, color index, brick type, element_id]
var finalColorList = [];     // the color list that the color indices in finalMosaicIm refer to
var validImagePresent = false;
var imageFilename = "";
var sourceImage = null;               // SourceImage (full resolution + pyramid)
var cropState = defaultCropState();   // crop / zoom / rotation, see imagePipeline.js
var backgroundMask = null;            // BackgroundMask or null, see backgroundMask.js

// Lego art sets: see legoSets.js. The set count input of a set has the id "input" + set.id.
const setCountInput = (set) => document.getElementById(`input${set.id}`);
const addedSets = new Set();   // ids of the sets shown in "Your sets" (their count may be 0)

// Remembered for the next visit: mosaic size, sets, open/collapsed panels (not image specific)
const SETTINGS_STORAGE_KEY = "custombrickmosaic.settings.v1";

// [key in adjustments, label, default value, unit]; slider id = key + "Range", value badge id = key + "RangeValue"
const ADJUSTMENT_SLIDERS = [
	["match", "Match to sets", 70, "%"],
	["brightness", "Brightness", 0, ""],
	["contrast", "Contrast", 0, ""],
	["saturation", "Saturation", 0, ""],
	["temperature", "Temperature", 0, ""],
	["sharpen", "Sharpen", 0, ""],
	["colorWeight", "Color vs. light", 0, ""],
];

// color difference used by the solver (mosaicSolver.js COLOR_METRICS); remembered
var colorMetric = "ciede2000";
// "Color vs. light" slider (-100..100) -> weight of lightness in the color difference (8 .. 1/8)
const lightWeight = (v) => Math.pow(2, -3 * v / 100);

// Base plate colors (LEGO colors of the 16×16 / 48×48 plates); LEGO Art uses black.
// Between the round parts the plate shows through, so it changes the color the viewer sees.
const BASE_PLATES = [
	["Black", "#05131d"],
	["White", "#ffffff"],
	["Light bluish gray", "#a0a5a9"],
	["Dark bluish gray", "#6c6e68"],
	["Tan", "#e4cd9e"],
	["Green", "#237841"],
	["Blue", "#0055bf"],
];
var basePlate = { name: "Black", hex: "#05131d" };
const hexToRgb = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));

// Share of the stud cell (8 mm) covered by the part (7.8 mm wide): round ≈ 75 %; square parts close
// up to a thin seam, no plate shows there
const PART_COVERAGE = { 3024: 1, 3070: 1, 6141: 0.75, 98138: 0.75, 85861: 0.75 };
// Round plate with an open stud (85861): the hole (3.2 mm of the 8 mm cell) shows the base plate at
// the bottom of a shaded hole (about 5 mm deep): darker than the open plate
const HOLE_RADIUS = 0.2;                                   // share of the cell size
const HOLE_SHARE = Math.PI * HOLE_RADIUS * HOLE_RADIUS;    // ≈ 0.126 of the cell
const HOLE_LIGHT = 0.6;
// short part names for the PDF part list (2 lines next to each color)
const PDF_TYPE_NAMES = { 85861: "open stud plate" };
// the plate as seen at the bottom of the hole (sRGB)
const holeColor = (plate) => plate.map(v => fromLinear(toLinear(v) * HOLE_LIGHT));

// sRGB value (0..255) <-> linear light (0..1)
const toLinear = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const fromLinear = (l) => 255 * (l <= 0.0031308 ? 12.92 * l : 1.055 * Math.pow(l, 1 / 2.4) - 0.055);

// The color seen from a viewing distance: part and base plate mixed by area. The eye mixes light,
// so the mix is done in linear light (in sRGB values, 25 % white plate around a black part would
// count as dark gray 76, but it looks like a medium gray of about 137).
function seenColor(part) {
	const plate = hexToRgb(basePlate.hex);
	if (part[4] === 3) return plate;   // left empty
	const a = isShapedPart(part[4]) ? shapeCoverage(part[4]) : (PART_COVERAGE[part[4]] ?? 0.75);
	const h = hasHole(part[4]) ? HOLE_SHARE : 0;   // part of the part's area that shows the dim plate
	return [0, 1, 2].map(i => fromLinear(toLinear(part[i]) * (a - h) + toLinear(plate[i]) * (1 - a + h * HOLE_LIGHT)));
}

// open (true) / collapsed (false) panels; the image panel opens for every new image
var panelState = { sets: true, size: true, usage: false };
var imagePanelOpen = true;
var sizeChanged = false;     // the size panel collapses when it is left after a change
var activeTab = "adjust";    // phones: the settings tab that is shown


function init() {
	document.getElementById("buttonDownloadPDF").disabled = true;
	resetAdjustments();
	document.getElementById("widthInputValue").value = 48;
	document.getElementById("heightInputValue").value = 48;
	for (const set of allSets()) setCountInput(set).value = 0;
	restoreSettings();
	document.getElementById("metricSelect").value = colorMetric;
	updatePlateChooser();
	updateSetRows();
	applyPanelState();
	setTab(addedSets.size > 0 ? "adjust" : "sets");
	updatePartsInfo();
};


// ---- remembered settings (localStorage; silently unavailable in private windows etc.) ----

function saveSettings() {
	const settings = {
		width: Number(document.getElementById("widthInputValue").value),
		height: Number(document.getElementById("heightInputValue").value),
		sets: {},
		panels: panelState,
		basePlate: basePlate,
		metric: colorMetric,
	};
	for (const set of allSets()) {
		if (addedSets.has(set.id)) settings.sets[set.id] = Number(setCountInput(set).value) || 0;
	}
	try { localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* not available */ }
}

function restoreSettings() {
	let settings = null;
	try { settings = JSON.parse(localStorage.getItem(SETTINGS_STORAGE_KEY)); } catch (e) { /* not available */ }
	if (!settings || typeof settings !== "object") return;
	const size = (v) => Math.max(1, Math.min(200, Math.round(Number(v)) || 48));
	if (settings.width) document.getElementById("widthInputValue").value = size(settings.width);
	if (settings.height) document.getElementById("heightInputValue").value = size(settings.height);
	if (settings.sets && typeof settings.sets === "object") {
		for (const set of allSets()) {
			if (!(set.id in settings.sets)) continue;
			addedSets.add(set.id);
			const n = Number(settings.sets[set.id]);
			if (n > 0) setCountInput(set).value = Math.round(n * 100) / 100;
		}
	}
	if (settings.panels && typeof settings.panels === "object") {
		for (const key of Object.keys(panelState)) {
			if (typeof settings.panels[key] === "boolean") panelState[key] = settings.panels[key];
		}
	}
	const plate = settings.basePlate;
	if (plate && typeof plate.hex === "string" && /^#[0-9a-f]{6}$/i.test(plate.hex)) {
		basePlate = { name: String(plate.name || "Custom").slice(0, 40), hex: plate.hex.toLowerCase() };
	}
	if (COLOR_METRICS.includes(settings.metric)) colorMetric = settings.metric;
}


// ---- step 2: "Your sets" (rows of the added sets) and the "Add a set" picker ----

const cssColor = (part) => `rgb(${part[0]},${part[1]},${part[2]})`;
const setColors = (set) => Array.from(new Set(set.parts.filter(p => p[4] !== 3).map(cssColor)));
const dotsHtml = (colors) => colors.map(c => `<span class="dot" style="background:${c}"></span>`).join("");

// all sets: the lego art sets and the user's own sets (customSets.js)
const allSets = () => LEGO_SETS.concat(customSets);

const ICON_X = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>';
const ICON_EDIT = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path></svg>';

// (re)build the rows of "Your sets" and the picker; set counts entered so far are kept
function renderSetRows() {
	const list = document.getElementById("setList");
	const picker = document.getElementById("setPicker");
	const counts = {};
	list.querySelectorAll("input[data-set]").forEach(input => { counts[input.dataset.set] = input.value; });
	list.innerHTML = "";
	picker.innerHTML = "";
	for (const set of allSets()) {
		const total = set.parts.reduce((sum, part) => sum + part[3], 0);
		const colors = setColors(set);
		const name = escapeHtml(set.name);
		const row = document.createElement("div");
		row.className = "set-row" + (set.custom ? " custom" : "");
		row.dataset.setRow = set.id;
		row.hidden = true;
		row.innerHTML = `
			<div class="set-info">
				<div><label class="set-name" for="input${set.id}">${name}</label><span class="set-meta">${total} parts${set.custom ? " · own set" : ""}</span></div>
				<div class="dots" aria-label="${colors.length} colors">${dotsHtml(colors)}</div>
			</div>
			<div class="stepper">
				<button type="button" data-step="-1" aria-label="One ${name} set less">&minus;</button>
				<input type="text" inputmode="decimal" id="input${set.id}" data-set="${set.id}" value="${counts[set.id] ?? 0}" title="Number of sets (e.g. 0.8 to use only part of the parts)">
				<button type="button" data-step="1" aria-label="One ${name} set more">+</button>
			</div>
			<div class="set-actions">
				${set.custom ? `<button type="button" class="remove-set" data-edit="${set.id}" aria-label="Edit ${name}" title="Edit">${ICON_EDIT}</button>` : ""}
				<button type="button" class="remove-set" data-remove="${set.id}" aria-label="Remove ${name}" title="Remove from your sets">${ICON_X}</button>
			</div>`;
		list.appendChild(row);

		const pick = document.createElement("button");
		pick.type = "button";
		pick.dataset.add = set.id;
		pick.innerHTML = `<span class="set-name">${name}</span><span class="set-meta">${total} parts${set.custom ? " · own set" : ""}</span><span class="dots small" aria-hidden="true">${dotsHtml(colors)}</span>`;
		picker.appendChild(pick);
	}
	const create = document.createElement("button");
	create.type = "button";
	create.className = "create-set";
	create.dataset.create = "";
	create.innerHTML = `${ICON_EDIT}<span class="set-name">Create your own set</span><span class="set-meta">loose parts, other sets</span>`;
	picker.appendChild(create);
}

// set counts: at least 0, at most 2 decimals (1.3 + 1 would otherwise show 2.3000000000000003)
const roundSetCount = (n) => Math.max(0, Math.round(n * 100) / 100);

function buildSetList() {
	const list = document.getElementById("setList");
	const picker = document.getElementById("setPicker");
	const addButton = document.getElementById("addSetButton");
	renderSetRows();

	list.addEventListener("click", (e) => {
		const stepButton = e.target.closest("button[data-step]");
		if (stepButton) {
			const input = stepButton.parentElement.querySelector("input");
			input.value = roundSetCount(Number(input.value) + Number(stepButton.dataset.step)).toString();
			onPartsChanged();
			return;
		}
		const editButton = e.target.closest("button[data-edit]");
		if (editButton) {
			customSetEditor.open(editButton.dataset.edit);
			return;
		}
		const removeButton = e.target.closest("button[data-remove]");
		if (removeButton) {
			const id = removeButton.dataset.remove;
			addedSets.delete(id);
			document.getElementById(`input${id}`).value = 0;
			updateSetRows();
			onPartsChanged();
		}
	});
	list.addEventListener("change", (e) => {
		const input = e.target;
		if (!input.dataset.set) return;
		// non-integer values (e.g. 0.9) are allowed to restrict the number of parts
		input.value = roundSetCount(Number(input.value) || 0).toString();
		onPartsChanged();
	});
	picker.addEventListener("click", (e) => {
		if (e.target.closest("button[data-create]")) {
			picker.hidden = true;
			updateSetRows();
			customSetEditor.open(null);
			return;
		}
		const button = e.target.closest("button[data-add]");
		if (!button) return;
		const id = button.dataset.add;
		addedSets.add(id);
		const input = document.getElementById(`input${id}`);
		if (!(Number(input.value) > 0)) input.value = 1;
		picker.hidden = true;
		updateSetRows();
		onPartsChanged();
		input.focus();
	});
	addButton.addEventListener("click", () => {
		picker.hidden = !picker.hidden;
		addButton.setAttribute("aria-expanded", String(!picker.hidden));
	});
	customSetEditor.init();
}
buildSetList();

// called by the editor (customSets.js) after a set was created, saved or deleted
function onCustomSetsChanged(id, action) {
	renderSetRows();
	if (action === "created") {
		addedSets.add(id);
		document.getElementById(`input${id}`).value = 1;
	}
	if (action === "deleted") addedSets.delete(id);
	updateSetRows();
	onPartsChanged();
}

// ---- base plate color: LEGO plate colors, or any color ("Other") ----
function buildPlateChooser() {
	const box = document.getElementById("plateSwatches");
	box.innerHTML = BASE_PLATES.map(([name, hex]) =>
		`<button type="button" class="swatch" role="radio" data-plate="${hex}" title="${name}" aria-label="${name}" style="background:${hex}"></button>`
	).join("") +
		`<label class="swatch custom" title="Other color"><input type="color" id="plateCustom" aria-label="Other base plate color"></label>`;
	box.addEventListener("click", (event) => {
		const button = event.target.closest("[data-plate]");
		if (!button) return;
		setBasePlate(button.title, button.dataset.plate);
	});
	const custom = document.getElementById("plateCustom");
	custom.addEventListener("input", () => setBasePlate("Custom", custom.value));
}
buildPlateChooser();

function setBasePlate(name, hex) {
	if (basePlate.hex === hex.toLowerCase() && basePlate.name === name) return;
	basePlate = { name: name, hex: hex.toLowerCase() };
	updatePlateChooser();
	saveSettings();
	updatePartsInfo();
	scheduleMosaicUpdate();
}

function updatePlateChooser() {
	let preset = false;
	document.querySelectorAll("#plateSwatches [data-plate]").forEach(button => {
		const on = button.dataset.plate === basePlate.hex;
		preset = preset || on;
		button.setAttribute("aria-checked", String(on));
	});
	const customSwatch = document.querySelector("#plateSwatches .custom");
	customSwatch.classList.toggle("on", !preset);
	customSwatch.style.background = preset ? "" : basePlate.hex;
	document.getElementById("plateCustom").value = basePlate.hex;
	document.getElementById("plateName").textContent = preset ? basePlate.name : `Other (${basePlate.hex})`;
}

// show the rows of the added sets, offer the others in the picker
function updateSetRows() {
	for (const set of allSets()) {
		const added = addedSets.has(set.id);
		document.querySelector(`[data-set-row="${set.id}"]`).hidden = !added;
		document.querySelector(`#setPicker [data-add="${set.id}"]`).hidden = added;
	}
	const addButton = document.getElementById("addSetButton");
	addButton.classList.toggle("highlight", addedSets.size === 0);
	addButton.setAttribute("aria-expanded", String(!document.getElementById("setPicker").hidden));
}

// a set count set directly (input, +) also adds the set to "Your sets"
function syncAddedSets() {
	let changed = false;
	for (const set of allSets()) {
		if (Number(setCountInput(set).value) > 0 && !addedSets.has(set.id)) { addedSets.add(set.id); changed = true; }
	}
	if (changed) updateSetRows();
}

// open the set picker (e.g. from "Add a set" in the shortage hint)
function openSetPicker() {
	panelState.sets = true;
	applyPanelState();
	setTab("sets");
	const picker = document.getElementById("setPicker");
	picker.hidden = false;
	updateSetRows();
	document.getElementById("addSetButton").scrollIntoView({ block: "nearest" });
}


// Parts needed for the mosaic: all studs, except those left empty ("leave empty" background)
function requiredPartCount(s) {
	if (!s.ignoreBackground || !sourceImage) return s.W * s.H;
	return s.W * s.H - countEmptyStuds(sourceImage, cropState, s.W, s.H, backgroundMask.canvas);
}


// Update parts bar, shortage hint, panel summaries and the preview aspect ratio.
// Returns true if the selected sets contain enough parts for the mosaic.
function updatePartsInfo() {
	const s = getMosaicSettings();
	const numReqParts = requiredPartCount(s);
	const partCount = updatePartList();
	const numEmpty = s.W * s.H - numReqParts;
	const enough = numReqParts <= partCount;

	// needed: size panel; available + spare/missing: sets panel; download or fixes: below the panels
	document.getElementById("neededText").innerHTML =
		`<strong id="requiredParts">${numReqParts}</strong> parts needed` +
		(numEmpty > 0 ? ` <span class="hint">(${numEmpty} studs left empty)</span>` : "");
	document.getElementById("availableText").innerHTML = `<strong id="availableParts">${partCount}</strong> parts available`;
	const verdict = enough
		? `${partCount - numReqParts} spare`
		: (partCount === 0 ? "" : `${numReqParts - partCount} missing`);
	document.getElementById("partsVerdict").textContent = verdict;
	document.getElementById("partsStatus").hidden = partCount === 0;
	document.getElementById("panelSets").classList.toggle("short", !enough);
	document.getElementById("downloadArea").classList.toggle("short", !enough);
	document.getElementById("partsBar").style.width = partCount > 0 ? `${Math.min(100, Math.round(numReqParts / partCount * 100))}%` : "100%";
	updateShortage(s, numReqParts, partCount);

	// panel summaries
	document.getElementById("sizeSummary").textContent =
		`${s.W} × ${s.H} studs · ${(s.W * 0.8).toFixed(1)} × ${(s.H * 0.8).toFixed(1)} cm · ${numReqParts} parts`;
	document.querySelectorAll("#sizePresets [data-w]").forEach(chip => {
		chip.setAttribute("aria-pressed", String(Number(chip.dataset.w) === s.W && Number(chip.dataset.h) === s.H));
	});
	const selected = allSets().filter(set => addedSets.has(set.id) && Number(setCountInput(set).value) > 0);
	const setsText = selected.map(set => `${set.name} × ${Number(setCountInput(set).value)}`).join(" · ");
	document.getElementById("setsSummary").textContent = selected.length
		? `${setsText} · ${partCount} parts${verdict ? ", " + verdict : ""}` +
			(basePlate.name === "Black" ? "" : ` · ${basePlate.name.toLowerCase()} plate`)
		: "No set selected yet";
	document.getElementById("setsDots").innerHTML = dotsHtml(Array.from(new Set(selected.flatMap(setColors))).slice(0, 36));

	// preview box keeps the aspect ratio of the mosaic; the thumbnail too
	document.getElementById("stageInner").style.setProperty("--ar", (s.W / s.H).toFixed(5));
	drawPreviewImage();
	return enough;
}


// "Not enough parts": what is missing, with buttons that fix it
function updateShortage(s, needed, available) {
	const box = document.getElementById("shortageBox");
	box.hidden = needed <= available;
	if (box.hidden) return;
	document.getElementById("shortageText").textContent = available === 0
		? `Add the lego art sets you own. The mosaic needs ${needed} parts.`
		: `Your sets contain ${available} parts, the mosaic needs ${needed}. Any of these fixes it:`;
	const fixes = [];
	const firstSet = allSets().find(set => addedSets.has(set.id));
	if (!firstSet) {
		fixes.push(["Add a set", openSetPicker]);
	} else {
		fixes.push([`Add 1 × ${firstSet.name}`, () => {
			const input = setCountInput(firstSet);
			input.value = roundSetCount((Number(input.value) || 0) + 1);
			onPartsChanged();
		}]);
	}
	if (backgroundMask && backgroundMask.hasBackground() && s.bgMode !== "empty") {
		fixes.push(["Leave background empty", () => {
			const radio = document.getElementById("bgModeEmpty");
			radio.checked = true;
			radio.dispatchEvent(new Event("change"));
		}]);
	}
	if (available > 0) {
		// the largest size with the same aspect ratio that fits
		const f = Math.sqrt(available / needed);
		const w = Math.floor(s.W * f), h = Math.floor(s.H * f);
		if (w >= 8 && h >= 8) fixes.push([`Make it ${w} × ${h}`, () => setMosaicSize(w, h)]);
	}
	const container = document.getElementById("shortageFixes");
	container.innerHTML = "";
	for (const [label, run] of fixes) {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = label;
		button.addEventListener("click", run);
		container.appendChild(button);
	}
}


// ---- step 1: open an image (file input, drag & drop, paste) ----

function showImageError(text) {
	for (const id of ["imageError", "imageErrorWork"]) {
		const el = document.getElementById(id);
		el.textContent = text;
		el.hidden = !text;
	}
	if (text && validImagePresent) {
		imagePanelOpen = true;
		applyPanelState();
		setTab("image");
	}
}

// start screen (no image) / work screen
function showWorkScreen(show) {
	document.getElementById("startScreen").hidden = show;
	document.getElementById("workScreen").hidden = !show;
	document.getElementById("app").classList.toggle("working", show);
}

var imageLoadSeq = 0;
function loadImageFile(file) {
	if (!file) return;
	if (!file.type.match(/^image\//)) {
		showImageError(`"${file.name}" is not an image file. Please choose a JPEG, PNG or similar image.`);
		return;
	}
	const seq = ++imageLoadSeq;
	const url = URL.createObjectURL(file);
	const img = new Image();
	img.src = url;
	img.decode()
		.then(() => {
			if (seq !== imageLoadSeq) return;   // a newer image is being loaded
			showImageError("");
			imageFilename = file.name || "image";
			sourceImage = new SourceImage(img);
			cropState = defaultCropState();
			setBackgroundMask(null);
			validImagePresent = true;
			showWorkScreen(true);
			imagePanelOpen = true;
			applyPanelState();
			setTab("image");
			updatePartsInfo();
			drawPreviewImage(true);
			scheduleMosaicUpdate(0);
			openCropModal('frame');
		})
		.catch((err) => {
			URL.revokeObjectURL(url);
			if (seq !== imageLoadSeq) return;
			console.log(err);
			showImageError(`"${file.name}" could not be opened. Please choose another image.`);
		});
	// the image stays referenced by sourceImage; the object URL is no longer needed once decoded
	img.addEventListener("load", () => URL.revokeObjectURL(url), { once: true });
}

document.getElementById("imageFile").addEventListener("change", function () {
	if (this.files.length > 0) loadImageFile(this.files[0]);
});
for (const id of ["chooseImageButton", "chooseAnotherButton"]) {
	document.getElementById(id).addEventListener("click", () => {
		const input = document.getElementById("imageFile");
		input.value = "";   // choosing the same file again should open it again
		input.click();
	});
}

// show the file name in the file input also for dropped / pasted images
function setFileInput(file) {
	try {
		const dt = new DataTransfer();
		dt.items.add(file);
		document.getElementById("imageFile").files = dt.files;
	} catch (e) { /* not supported: the input keeps showing the previous file */ }
}

// drag & drop anywhere on the page
var dragDepth = 0;
const isFileDrag = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
document.addEventListener("dragenter", (e) => {
	if (!isFileDrag(e)) return;
	e.preventDefault();
	dragDepth++;
	document.body.classList.add("dragging-file");
});
document.addEventListener("dragover", (e) => {
	if (!isFileDrag(e)) return;
	e.preventDefault();
	e.dataTransfer.dropEffect = "copy";
});
document.addEventListener("dragleave", (e) => {
	if (!isFileDrag(e)) return;
	dragDepth = Math.max(0, dragDepth - 1);
	if (dragDepth === 0) document.body.classList.remove("dragging-file");
});
document.addEventListener("drop", (e) => {
	if (!isFileDrag(e)) return;
	e.preventDefault();
	dragDepth = 0;
	document.body.classList.remove("dragging-file");
	if (document.querySelector(".modal.show")) return;   // not while a dialog is open
	const file = e.dataTransfer.files[0];
	if (file) {
		if (file.type.match(/^image\//)) setFileInput(file);
		loadImageFile(file);
	}
});

// paste an image (e.g. a screenshot or "copy image" in another tab)
document.addEventListener("paste", (e) => {
	if (document.querySelector(".modal.show")) return;
	const item = Array.from((e.clipboardData && e.clipboardData.items) || []).find(i => i.kind === "file" && i.type.match(/^image\//));
	if (!item) return;   // e.g. a number pasted into an input
	const blob = item.getAsFile();
	if (!blob) return;
	e.preventDefault();
	const ext = (blob.type.split("/")[1] || "png").replace("jpeg", "jpg");
	const file = new File([blob], `pasted-image.${ext}`, { type: blob.type });
	setFileInput(file);
	loadImageFile(file);
});


document.getElementById("buttonDownloadPDF")
    .addEventListener("click", async () => {
        await generateInstructions();
    });


// ---- inputs that change the mosaic -> update preview and recalculate ----

function onSizeChanged(input) {
	input.value = Math.max(1, Math.min(200, Math.round(Number(input.value)) || 1)).toString();
	sizeChanged = true;
	saveSettings();
	updatePartsInfo();
	scheduleMosaicUpdate();
}
document.getElementById("widthInputValue").addEventListener('change', function () { onSizeChanged(this); });
document.getElementById("heightInputValue").addEventListener('change', function () { onSizeChanged(this); });

for (const [buttonId, inputId, step] of [
	["buttonPlusWidth", "widthInputValue", 1], ["buttonMinusWidth", "widthInputValue", -1],
	["buttonPlusHeight", "heightInputValue", 1], ["buttonMinusHeight", "heightInputValue", -1]]) {
	document.getElementById(buttonId).addEventListener("click", function () {
		const input = document.getElementById(inputId);
		input.value = Number(input.value) + step;
		input.dispatchEvent(new Event('change'));
	});
}

function setMosaicSize(w, h) {
	document.getElementById("widthInputValue").value = w;
	const height = document.getElementById("heightInputValue");
	height.value = h;
	onSizeChanged(height);
}
document.getElementById("sizePresets").addEventListener("click", (e) => {
	const chip = e.target.closest("[data-w]");
	if (chip) setMosaicSize(Number(chip.dataset.w), Number(chip.dataset.h));
});

function onPartsChanged() {
	syncAddedSets();
	saveSettings();
	updatePartsInfo();
	scheduleMosaicUpdate();
}

function updateAdjustmentLabels() {
	for (const [key, , , unit] of ADJUSTMENT_SLIDERS) {
		document.getElementById(`${key}RangeValue`).textContent = `${document.getElementById(`${key}Range`).value}${unit}`;
	}
}

function resetAdjustments() {
	for (const [key, , defaultValue] of ADJUSTMENT_SLIDERS) {
		document.getElementById(`${key}Range`).value = defaultValue;
	}
	updateAdjustmentLabels();
}

for (const [key] of ADJUSTMENT_SLIDERS) {
	const slider = document.getElementById(`${key}Range`);
	slider.addEventListener("input", () => {
		updateAdjustmentLabels();
		scheduleMosaicUpdate();
	});
	// double-click resets a single slider
	slider.addEventListener("dblclick", () => {
		slider.value = ADJUSTMENT_SLIDERS.find(a => a[0] === key)[2];
		slider.dispatchEvent(new Event("input"));
	});
}

document.getElementById("metricSelect").addEventListener("change", (e) => {
	colorMetric = e.target.value;
	saveSettings();
	scheduleMosaicUpdate();
});

document.getElementById("adjustReset").addEventListener("click", () => {
	resetAdjustments();
	scheduleMosaicUpdate();
});

document.querySelectorAll('input[name="bgMode"]').forEach(radio => radio.addEventListener("change", () => {
	updateBackgroundHint();
	updatePartsInfo();   // adds / removes the "ignore" pseudo color
	scheduleMosaicUpdate();
}));

document.getElementById("openCropButton").addEventListener("click", () => openCropModal('frame'));
document.getElementById("openBackgroundButton").addEventListener("click", () => openCropModal('background'));


// ---- panels: image and size collapse once used, sets by hand; adjust is always open ----

function setPanelOpen(panel, open) {
	panel.classList.toggle("collapsed", !open);
	panel.querySelector(".panel-head.toggle").setAttribute("aria-expanded", String(open));
}

function applyPanelState() {
	setPanelOpen(document.getElementById("panelImage"), imagePanelOpen);
	setPanelOpen(document.getElementById("panelSets"), panelState.sets);
	setPanelOpen(document.getElementById("panelSize"), panelState.size);
}

document.querySelector("#panelImage .panel-head").addEventListener("click", () => {
	imagePanelOpen = !imagePanelOpen;
	applyPanelState();
});
document.querySelector("#panelSets .panel-head").addEventListener("click", () => {
	panelState.sets = !panelState.sets;
	applyPanelState();
	saveSettings();
});
document.querySelector("#panelSize .panel-head").addEventListener("click", () => {
	panelState.size = !panelState.size;
	sizeChanged = false;
	applyPanelState();
	saveSettings();
});
// the size panel collapses when it is left (click elsewhere, or keyboard focus) after a change
function collapseSizePanelIfLeft(target) {
	const panel = document.getElementById("panelSize");
	if (!sizeChanged || (target && panel.contains(target))) return;
	if (document.getElementById("settingsTabs").offsetParent !== null) return;   // phones: tabs instead
	sizeChanged = false;
	panelState.size = false;
	applyPanelState();
	saveSettings();
}
document.getElementById("panelSize").addEventListener("focusout", (e) => { if (e.relatedTarget) collapseSizePanelIfLeft(e.relatedTarget); });
document.addEventListener("pointerdown", (e) => collapseSizePanelIfLeft(e.target), true);


// ---- phones: the settings are tabs ----

function setTab(tab) {
	activeTab = tab;
	document.querySelectorAll("#sidePanel .panel").forEach(panel => panel.classList.toggle("tab-active", panel.dataset.tab === tab));
	document.querySelectorAll("#settingsTabs .tab").forEach(button => button.setAttribute("aria-selected", String(button.dataset.tab === tab)));
}
document.getElementById("settingsTabs").addEventListener("click", (e) => {
	const button = e.target.closest("[data-tab]");
	if (button) setTab(button.dataset.tab);
});


// ---- light / dark mode: follows the system setting, also when it changes (see the script in <head>) ----

if (window.matchMedia) {
	const query = window.matchMedia("(prefers-color-scheme: dark)");
	const follow = () => {
		const theme = query.matches ? "dark" : "light";
		document.documentElement.setAttribute("data-theme", theme);
		document.documentElement.setAttribute("data-bs-theme", theme);
	};
	if (query.addEventListener) query.addEventListener("change", follow);
}



function getAdjustments() {
	const adj = {};
	for (const [key] of ADJUSTMENT_SLIDERS) {
		adj[key] = Number(document.getElementById(`${key}Range`).value);
	}
	// brightness distribution of the available parts, for "match to sets"
	adj.matchTarget = fullPartList
		.filter(part => part[4] !== 3 && part[3] > 0)   // not the "ignore" pseudo color
		.map(part => [luma(...seenColor(part)), part[3]]);
	return adj;
}


function getMosaicSettings() {
	return {
		W: Number(document.getElementById("widthInputValue").value),
		H: Number(document.getElementById("heightInputValue").value),
		adj: getAdjustments(),
		bgMode: getBackgroundMode(),
		ignoreBackground: isBackgroundIgnored(),
	};
}


// What happens to the marked background: 'normal' | 'low' (lower priority) | 'empty'
function getBackgroundMode() {
	if (backgroundMask === null || !backgroundMask.hasBackground()) return 'normal';
	return document.querySelector('input[name="bgMode"]:checked').value;
}


// background is left empty ("?" in the instructions)
function isBackgroundIgnored() {
	return getBackgroundMode() === 'empty';
}


function setBackgroundMask(mask) {
	const hadBackground = backgroundMask !== null && backgroundMask.hasBackground();
	backgroundMask = mask;
	const hasBackground = mask !== null && mask.hasBackground();
	const hasFocus = mask !== null && mask.hasFocus();
	document.getElementById("bgModeGroup").hidden = !(hasBackground || hasFocus);
	document.querySelectorAll('input[name="bgMode"]').forEach(radio => { radio.disabled = !hasBackground; });
	if (!hasBackground) document.getElementById("bgModeNormal").checked = true;
	else if (!hadBackground) document.getElementById("bgModeLow").checked = true;   // background was just marked
	document.getElementById("focusHint").hidden = !hasFocus;
	updateBackgroundHint();
}

function updateBackgroundHint() {
	const hasBackground = backgroundMask !== null && backgroundMask.hasBackground();
	document.getElementById("bgModeHint").textContent = !hasBackground
		? "No background marked."
		: {
			normal: "The background is treated like the rest of the image.",
			low: "The subject gets the best fitting parts first, the background the rest.",
			empty: "No parts for the background (“?” in the instructions): fewer parts are needed.",
		}[getBackgroundMode()];
}


// Crop/rotate the full-resolution image, apply the color adjustments and downscale to W x H
// (adj: other adjustments than the sliders', e.g. while the magic mode tries settings)
function renderCurrentInput(subS, adj) {
	const s = getMosaicSettings();
	const maskOpts = backgroundMask ? { canvas: backgroundMask.canvas, mode: s.bgMode } : null;
	return renderMosaicInput(sourceImage, cropState, s.W, s.H, adj || s.adj, maskOpts, undefined, subS);
}


// Small thumbnail of the cropped image in the image panel, and the panel's one-line summary
function drawPreviewImage() {
	if (!sourceImage) return;
	const W = Number(document.getElementById("widthInputValue").value) || 1;
	const H = Number(document.getElementById("heightInputValue").value) || 1;
	const canvas = document.getElementById("thumbnailCanvas");
	const w = W >= H ? 96 : Math.max(8, Math.round(96 * W / H));
	const h = H >= W ? 96 : Math.max(8, Math.round(96 * H / W));
	if (canvas.width !== w) canvas.width = w;
	if (canvas.height !== h) canvas.height = h;
	const ctx = canvas.getContext("2d");
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	sourceImage.draw(ctx, cropState, w, h);
	updateImageSummary();
}

function updateImageSummary() {
	const parts = [imageFilename];
	const st = cropState;
	if (st.stretch) parts.push("whole image");
	else if (st.zoom > 1.02) parts.push(`zoom ${st.zoom.toFixed(1)}×`);
	const degrees = Math.round((((st.rot90 * 90 + st.angle) % 360) + 360) % 360 * 10) / 10;
	if (degrees !== 0) parts.push(`rotated ${degrees > 180 ? (degrees - 360) : degrees}°`);
	if (st.flip) parts.push("mirrored");
	const mode = getBackgroundMode();
	if (mode === "low") parts.push("background: lower priority");
	if (mode === "empty") parts.push("background: left empty");
	if (backgroundMask && backgroundMask.hasFocus()) parts.push("focus marked");
	document.getElementById("imageSummary").textContent = parts.join(" · ");
}

// Marks "left empty" (red stripes), "lower priority" (gray stripes) and focus (yellow outline) on
// an image of w x h pixels; bg / focus = fraction per pixel. Returns the legend entries.
function markRegions(ctx, w, h, bg, focus, mode, markFocus) {
	const markEmpty = mode === "empty", markLow = mode === "low";
	if (!markEmpty && !markLow && !markFocus) return [];
	const img = ctx.getImageData(0, 0, w, h);
	const d = img.data;
	const period = Math.max(8, Math.round(Math.max(w, h) / 45));
	const stripe = Math.max(2, Math.round(period / 4));
	const edge = Math.max(2, Math.round(Math.max(w, h) / 250));
	const isFocus = (x, y) => x >= 0 && y >= 0 && x < w && y < h && focus[y * w + x] >= 0.5;
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const p = y * w + x, i = p * 4;
			if ((markEmpty || markLow) && bg[p] >= 0.5) {
				const onStripe = ((x + y) % period) < stripe;
				// a light overlay: the image stays recognizable
				if (markEmpty) {
					const a = onStripe ? 0.55 : 0.12;
					d[i] = d[i] * (1 - a) + 220 * a; d[i + 1] = d[i + 1] * (1 - a); d[i + 2] = d[i + 2] * (1 - a) + 40 * a;
				} else {
					const l = luma(d[i], d[i + 1], d[i + 2]);
					const a = onStripe ? 0.5 : 0.25;   // towards gray
					d[i] = d[i] * (1 - a) + (l * 0.6 + 60) * a;
					d[i + 1] = d[i + 1] * (1 - a) + (l * 0.6 + 60) * a;
					d[i + 2] = d[i + 2] * (1 - a) + (l * 0.6 + 60) * a;
				}
			}
			if (markFocus && isFocus(x, y) &&
				(!isFocus(x - edge, y) || !isFocus(x + edge, y) || !isFocus(x, y - edge) || !isFocus(x, y + edge))) {
				d[i] = 255; d[i + 1] = 200; d[i + 2] = 0;
			}
		}
	}
	ctx.putImageData(img, 0, 0);
	const legend = [];
	if (markEmpty) legend.push(['#dc0028', 'left empty']);
	if (markLow) legend.push(['#8c8c8c', 'lower priority']);
	if (markFocus) legend.push(['#ffc800', 'focus']);
	return legend;
}


function openCropModal(tab) {
	if (!sourceImage) return;
	CropModal.open(sourceImage, cropState, backgroundMask, tab, getMosaicSettings, async (newState, newMask) => {
		cropState = newState;
		setBackgroundMask(newMask);
		// framing done -> compact image panel; after marking the background it stays open (mode selector)
		if (tab === 'frame') {
			imagePanelOpen = false;
			if (activeTab === "image") setTab(addedSets.size > 0 ? "adjust" : "sets");
		} else {
			imagePanelOpen = true;   // show the background mode selector
		}
		applyPanelState();
		updatePartsInfo();   // the "ignore" pseudo color depends on the mask
		scheduleMosaicUpdate();
	});
}



var drawMosaic = function (im) {
	const width = im.length;
	const height = im[0].length;
	const canvas = document.getElementById("previewMosaicCanvas");
	const context = canvas.getContext("2d");

	// about 1600 px for the longer side: sharp on large screens, small enough for any size
	const cell = Math.max(8, Math.round(1600 / Math.max(width, height)));
	canvas.width = width * cell;
	canvas.height = height * cell;
	context.fillStyle = basePlate.hex;
	context.fillRect(0, 0, canvas.width, canvas.height);
	const plate = hexToRgb(basePlate.hex);
	const emptyRing = luma(...plate) > 128 ? "rgba(0,0,0,0.14)" : "rgba(255,255,255,0.12)";

	const radius = cell * 0.46;
	for (let x = 0; x < width; x++) {
		for (let y = 0; y < height; y++) {
			const part = im[x][y];
			const cx = (x + 0.5) * cell, cy = (y + 0.5) * cell;
			if (part[4] === 3) {
				// left empty: the base plate shows (a faint stud ring)
				context.strokeStyle = emptyRing;
				context.lineWidth = Math.max(1, cell * 0.04);
				context.beginPath();
				context.arc(cx, cy, radius * 0.55, 0, 2 * Math.PI);
				context.stroke();
				continue;
			}
			context.drawImage(studSprite(cell, part), x * cell, y * cell);
		}
	}
}

// One small image per part color and type (a mosaic has only a few dozen), drawn once and reused
var studSprites = new Map();
var studSpriteCell = 0;
function studSprite(cell, part) {
	if (studSpriteCell !== cell) {
		studSprites.clear();
		studSpriteCell = cell;
	}
	const rot = isShapedPart(part[4]) ? (part[6] || 0) : 0;
	const key = `${part[0]},${part[1]},${part[2]},${part[4]},${rot}` + (hasHole(part[4]) ? basePlate.hex : "");
	let sprite = studSprites.get(key);
	if (!sprite) {
		sprite = document.createElement("canvas");
		sprite.width = sprite.height = cell;
		// the 3D look is only visible on larger studs; small ones: flat, plates with a contrasting ring
		if (cell >= 14) drawPart(sprite.getContext("2d"), cell, [part[0], part[1], part[2]], part[4], rot);
		else drawFlatPart(sprite.getContext("2d"), cell, part);
		studSprites.set(key, sprite);
	}
	return sprite;
}

function drawFlatPart(g, cell, part) {
	const m = cell / 2, r = cell * 0.46;
	g.fillStyle = `rgb(${part[0]},${part[1]},${part[2]})`;
	tracePart(g, 0, 0, cell, part[4], part[6] || 0);
	g.fill();
	if (hasStud(part[4])) {
		const contrastRGB = getContrastColor(part[0], part[1], part[2]);
		g.strokeStyle = `rgb(${contrastRGB.map(Math.round).join(",")})`;
		g.lineWidth = Math.max(1, cell * 0.03);
		g.beginPath();
		g.arc(m, m, r * 0.6, 0, 2 * Math.PI);
		g.stroke();
	}
	if (hasHole(part[4])) {
		g.fillStyle = `rgb(${holeColor(hexToRgb(basePlate.hex)).map(Math.round).join(",")})`;
		g.beginPath();
		g.arc(m, m, cell * HOLE_RADIUS, 0, 2 * Math.PI);
		g.fill();
	}
}

// A part seen from above, lit from the top left: tiles (flat; round, square or shaped in a
// rotation), round or square plate (with a raised stud). The shading is mixed from the part's own
// color, so that it stays visible on white parts (stronger shadow) and on black parts (stronger highlight).
function drawPart(g, cell, c, type, rot = 0) {
	const mix = (t, a) => c.map((v, i) => v + (t[i] - v) * a);
	const css = (col) => `rgb(${col.map(Math.round).join(",")})`;
	const white = [255, 255, 255], black = [0, 0, 0];
	const Lc = luma(c[0], c[1], c[2]);
	const L = Lc / 255;
	const m = cell / 2, r = cell / 2;

	// Shading that keeps the average brightness of the part (the preview should look like the mosaic
	// from a distance, which is what the colors are matched to): the highlight may add only a little
	// more light than the shadow takes away, and vice versa. Black parts can't get darker, so their
	// highlight stays faint; white parts can't get lighter, so their shadow stays faint.
	const SHADE = 34, SLACK = 10;   // in luma units (0..255)
	let rise = Math.min(SHADE, (255 - Lc) * 0.45), drop = Math.min(SHADE, Lc * 0.45);
	rise = Math.min(rise, drop + SLACK);
	drop = Math.min(drop, rise + SLACK);
	const aHigh = rise / Math.max(1, 255 - Lc), aShadow = drop / Math.max(1, Lc);
	const highlight = mix(white, aHigh), shadow = mix(black, aShadow);

	// the part at its real size (as in the color matching); the rim is drawn inside that outline
	const rim = Math.max(1, cell * 0.025);
	const outline = () => tracePart(g, 0, 0, cell, type, rot, partInset(type) + rim / 2 / cell);

	// a gradient from the lit top left to the shaded bottom right, and a darker rim
	const base = g.createLinearGradient(m - r, m - r, m + r, m + r);
	base.addColorStop(0, css(highlight));
	base.addColorStop(0.45, css(c));
	base.addColorStop(0.6, css(c));
	base.addColorStop(1, css(shadow));
	g.fillStyle = base;
	outline();
	g.fill();
	// the rim separates neighboring parts (square parts touch, no plate between them): darker than
	// the part, on very dark parts lighter
	g.lineWidth = rim;
	g.strokeStyle = css(Lc < 70 ? mix(white, 40 / (255 - Lc)) : mix(black, Math.min(0.5, 42 / Lc)));
	outline();
	g.stroke();
	if (!hasStud(type)) return;   // tiles: flat

	// the stud: a slightly lighter top casting a soft shadow, thin outline, highlight on the top left
	const rs = cell * 0.29;
	const top = g.createLinearGradient(m - rs, m - rs, m + rs, m + rs);
	top.addColorStop(0, css(mix(white, aHigh * 0.6)));
	top.addColorStop(1, css(c));
	g.save();
	g.shadowColor = `rgba(0,0,0,${0.15 + 0.25 * L})`;
	g.shadowBlur = cell * 0.09;
	g.shadowOffsetX = g.shadowOffsetY = cell * 0.045;
	g.fillStyle = top;
	g.beginPath();
	g.arc(m, m, rs, 0, 2 * Math.PI);
	g.fill();
	g.restore();
	g.lineWidth = Math.max(1, cell * 0.02);
	g.strokeStyle = css(mix(black, aShadow));
	g.beginPath();
	g.arc(m, m, rs, 0, 2 * Math.PI);
	g.stroke();
	g.lineWidth = Math.max(1, cell * 0.028);
	g.strokeStyle = css(mix(white, Math.min(0.3, aHigh * 1.4)));
	g.beginPath();
	g.arc(m, m, rs - g.lineWidth, Math.PI, Math.PI * 1.5);
	g.stroke();
	if (!hasHole(type)) return;

	// open stud: the hole shows the base plate deep down, in the shadow of its walls. Light from the
	// top left: the top left inner wall is in shadow, the bottom right one catches a little light.
	const rh = cell * HOLE_RADIUS, floor = holeColor(hexToRgb(basePlate.hex));
	const pick = (t, a) => floor.map((v, i) => v + (t[i] - v) * a);
	const hole = g.createLinearGradient(m - rh, m - rh, m + rh, m + rh);
	hole.addColorStop(0, css(pick(black, 0.5)));
	hole.addColorStop(0.55, css(floor));
	hole.addColorStop(1, css(pick(c, 0.35)));   // the lit wall shows the part's own color
	g.fillStyle = hole;
	g.beginPath();
	g.arc(m, m, rh, 0, 2 * Math.PI);
	g.fill();
	g.lineWidth = Math.max(1, cell * 0.02);
	g.strokeStyle = css(mix(black, Math.min(0.5, aShadow * 1.5)));
	g.stroke();
}


// fullPartList = the parts of all selected sets (set count may be fractional, e.g. 0.8),
// equal parts of different sets merged: [r, g, b, count, type, element_id]
function updatePartList() {
	const merged = new Map();
	let totalCount = 0;
	for (const set of allSets()) {
		const multiplier = Number(setCountInput(set).value) || 0;
		if (multiplier <= 0) continue;
		for (const [r, g, b, count, type, elementId] of set.parts) {
			const n = Math.floor(count * multiplier);   // floor in case of non-integer multiplier
			if (n <= 0) continue;
			totalCount += n;
			const key = `${r},${g},${b},${type}`;
			const part = merged.get(key);
			if (part) part[3] += n;
			else merged.set(key, [r, g, b, n, type, elementId]);
		}
	}
	fullPartList = Array.from(merged.values());

	if (isBackgroundIgnored()) {
		// add extra color to encode ignored regions
		fullPartList.push([0, 0, 0, 1000000, 3]); // 1000000 is big enough to be unlimited
	}
	return totalCount;
}



// ---- live mosaic calculation ----
// Every change schedules a recalculation (debounced). The solver runs in a Web Worker; a newer
// request terminates a calculation that is still running. Without worker support (e.g. when the
// page is opened from file://) the solver runs on the main thread instead.

var updateTimer = null;
var solveSeq = 0;            // id of the latest requested calculation
var solverWorker = null;     // null: not created yet, false: workers not available
var activeJob = null;        // { reject } of the calculation running in the worker

function scheduleMosaicUpdate(delay = 150) {
	if (!validImagePresent) return;
	if (typeof magicMode !== "undefined") magicMode.stop(false);   // a change by hand ends the magic mode
	clearTimeout(updateTimer);
	setMosaicStale(true);
	updateTimer = setTimeout(updateMosaic, delay);
}

// ---- compare: press and hold the mosaic (or the button) to see the original image ----

function canCompare() {
	return sourceImage !== null && finalMosaicIm.length > 0;
}

function updateCompareAvailability() {
	const available = canCompare();
	document.getElementById("compareButton").disabled = !available;
	document.getElementById("previewMosaicCanvas").classList.toggle("can-compare", available);
	if (!available) showCompare(false);
}

function showCompare(show) {
	const overlay = document.getElementById("compareCanvas");
	const legend = document.getElementById("compareLegend");
	if (!show || !canCompare()) {
		overlay.hidden = true;
		legend.hidden = true;
		return;
	}
	// the cropped original (no color adjustments), same size as the mosaic
	const mosaic = document.getElementById("previewMosaicCanvas");
	const scale = Math.min(1, 900 / Math.max(mosaic.width, mosaic.height));
	const w = Math.round(mosaic.width * scale), h = Math.round(mosaic.height * scale);
	overlay.width = w;
	overlay.height = h;
	const ctx = overlay.getContext("2d");
	ctx.imageSmoothingEnabled = true;
	ctx.imageSmoothingQuality = "high";
	sourceImage.draw(ctx, cropState, w, h);
	let marks = [];
	if (backgroundMask && (backgroundMask.hasBackground() || backgroundMask.hasFocus())) {
		const { bg, focus } = renderMaskFractions(sourceImage, cropState, w, h, backgroundMask.canvas);
		marks = markRegions(ctx, w, h, bg, focus, getBackgroundMode(), backgroundMask.hasFocus());
	}
	legend.innerHTML = "Original" + marks.map(([color, label]) => `<span class="sw" style="background:${color}"></span>${label}`).join("");
	overlay.hidden = false;
	legend.hidden = false;
}

(function setupCompare() {
	const mosaic = document.getElementById("previewMosaicCanvas");
	const button = document.getElementById("compareButton");
	const hide = () => showCompare(false);
	for (const el of [mosaic, button]) {
		el.addEventListener("pointerdown", (e) => {
			if (e.button !== 0 || !canCompare()) return;
			showCompare(true);
		});
		for (const type of ["pointerup", "pointerleave", "pointercancel"]) el.addEventListener(type, hide);
		el.addEventListener("contextmenu", (e) => { if (canCompare()) e.preventDefault(); });   // long press on phones
	}
	// keyboard: hold Space / Enter on the button
	button.addEventListener("keydown", (e) => {
		if (e.key === " " || e.key === "Enter") { e.preventDefault(); showCompare(true); }
	});
	button.addEventListener("keyup", hide);
	button.addEventListener("blur", hide);
})();


function setMosaicStale(stale) {
	document.getElementById("previewMosaicCanvas").style.opacity = stale ? 0.5 : 1;
	if (stale) document.getElementById("buttonDownloadPDF").disabled = true;
}

// state: "busy" | "ok" | "warn" (colored dot)
function setMosaicStatus(text, state = "busy") {
	const el = document.getElementById("mosaicStatus");
	el.textContent = text;
	el.dataset.state = state;
}

// Show a text instead of a mosaic (e.g. "not enough parts")
function showMosaicMessage(text) {
	solveSeq++;   // results of running calculations are outdated now
	cancelSolve();
	finalMosaicIm = [];
	finalColorList = [];
	updateCompareAvailability();
	updateColorUsage();
	document.getElementById("previewMosaicCanvas").classList.add("no-mosaic");
	const message = document.getElementById("mosaicMessage");
	message.textContent = text;
	message.hidden = !text;
	setMosaicStale(false);
	setMosaicStatus("");
	document.getElementById("buttonDownloadPDF").disabled = true;
}

// Color usage (hidden by default): used / available parts per color of the current mosaic
function updateColorUsage() {
	const toggle = document.getElementById("usageToggle");
	const grid = document.getElementById("usageGrid");
	toggle.hidden = finalMosaicIm.length === 0;
	toggle.setAttribute("aria-expanded", String(panelState.usage));
	grid.hidden = toggle.hidden || !panelState.usage;
	if (grid.hidden) return;
	const used = new Array(finalColorList.length).fill(0);
	for (const column of finalMosaicIm) for (const stud of column) used[stud[3]]++;
	const items = finalColorList
		.map((part, i) => ({ part, used: used[i] }))
		.filter(item => item.part[4] !== 3)
		.sort((a, b) => b.used - a.used || luma(a.part[0], a.part[1], a.part[2]) - luma(b.part[0], b.part[1], b.part[2]));
	grid.innerHTML = items.map(({ part, used }) => `
		<div class="usage-item" title="${escapeHtml(legoColorName(part[0], part[1], part[2]))} ${partTypeName(part[4]).toLowerCase()}${part[5] ? ` (element ${part[5]})` : ""}">
			<span class="dot" style="background:${cssColor(part)}"></span>
			<div class="flex-grow-1">
				<div class="bar"><div style="width:${Math.round(used / Math.max(1, part[3]) * 100)}%"></div></div>
				<div class="num">${used} / ${part[3]}</div>
			</div>
		</div>`).join("");
}
document.getElementById("usageToggle").addEventListener("click", () => {
	panelState.usage = !panelState.usage;
	saveSettings();
	updateColorUsage();
});

function cancelSolve() {
	if (activeJob) {
		if (solverWorker) solverWorker.terminate();
		solverWorker = null;
		activeJob.reject('cancelled');
		activeJob = null;
	}
}

function runSolver(job, onProgress) {
	cancelSolve();
	if (solverWorker === null) {
		try { solverWorker = new Worker('solverWorker.js' + SCRIPT_VERSION); } catch (e) { solverWorker = false; }
	}
	if (solverWorker === false) {
		return solveMosaic(Object.assign({ onProgress: async (phase, value) => onProgress(phase, value) }, job));
	}
	const worker = solverWorker;
	return new Promise((resolve, reject) => {
		activeJob = { reject };
		worker.onmessage = (e) => {
			const m = e.data;
			if (m.type === 'progress') {
				onProgress(m.phase, m.value);
				return;
			}
			activeJob = null;
			if (m.type === 'done') resolve(m.result);
			else reject(new Error(m.message));
		};
		worker.onerror = (e) => {
			// the worker script could not be loaded -> fall back to the main thread
			console.log('Web Worker not available, calculating on the main thread', e.message);
			e.preventDefault();
			activeJob = null;
			worker.terminate();
			solverWorker = false;
			resolve(solveMosaic(job));
		};
		worker.postMessage(job);
	});
}

async function updateMosaic() {
	if (!validImagePresent || !sourceImage) return;
	const s = getMosaicSettings();
	const numReqParts = requiredPartCount(s);
	const partCount = updatePartList();
	if (numReqParts > partCount) {
		showMosaicMessage(partCount === 0
			? "Add the lego art sets you own (step 2) to see the mosaic."
			: `Not enough parts: the mosaic needs ${numReqParts}, your sets contain ${partCount}.`);
		setMosaicStatus("Waiting for parts", "warn");
		return;
	}

	const seq = ++solveSeq;
	const colorList = JSON.parse(JSON.stringify(fullPartList)); // deep copy
	// shaped parts (half / quarter circle, triangle): matched at 4x4 sub-pixels, in 4 rotations
	const withShapes = colorList.some(part => isShapedPart(part[4]));
	const r = renderCurrentInput(withShapes ? SUB_PIXELS : undefined);
	const t0 = performance.now();
	// only show a status for calculations that take a noticeable time
	const statusTimer = setTimeout(() => { if (seq === solveSeq) setMosaicStatus("Calculating\u2026"); }, 300);

	let result;
	try {
		result = await runSolver(solverJob(r, s, s.adj, colorList), (phase, value) => {
			if (seq === solveSeq && performance.now() - t0 > 300) {
				setMosaicStatus(phase === 'greedy' ? "Calculating \u00b7 first guess" : `Calculating \u00b7 ${value} improvements`);
			}
		});
	} catch (e) {
		clearTimeout(statusTimer);
		if (e === 'cancelled') return;
		console.error(e);
		if (seq === solveSeq) setMosaicStatus("Calculation failed", "warn");
		return;
	}
	clearTimeout(statusTimer);
	if (seq !== solveSeq) return;   // outdated result

	if (result === null) {
		showMosaicMessage("The image is completely black. Please choose another image or adjust the brightness.");
		return;
	}
	console.log(`Coloring done in ${(performance.now() - t0).toFixed(0)} ms (${result.cycles} improvements)`);

	finalMosaicIm = buildMosaicImage(result.outCol, result.outRot, colorList, s.W, s.H);
	finalColorList = colorList;
	drawMosaic(finalMosaicIm);
	document.getElementById("previewMosaicCanvas").classList.remove("no-mosaic");
	document.getElementById("mosaicMessage").hidden = true;
	updateCompareAvailability();
	updateColorUsage();
	setMosaicStale(false);
	setMosaicStatus(`Up to date \u00b7 ${((performance.now() - t0) / 1000).toFixed(1)} s`, "ok");
	document.getElementById("buttonDownloadPDF").disabled = false;
}

// Solver input for the rendered image r (renderCurrentInput) with the adjustments adj
function solverJob(r, s, adj, colorList) {
	const withShapes = colorList.some(part => isShapedPart(part[4]));
	return {
		data: r.data.data,
		width: s.W,
		height: s.H,
		// matched against the color seen from a distance (part and base plate mixed)
		colorList: colorList.map(part => [...seenColor(part), ...part.slice(3)]),
		rawPixels: r.rawSmall,
		ignoreBlack: s.ignoreBackground,
		weights: r.weights,
		shapes: withShapes ? shapeJob(colorList, r.sub) : undefined,
		metric: colorMetric,
		lightWeight: lightWeight(adj.colorWeight),
	};
}

// Solver input for shaped parts: per color the part color and its coverage masks (4 rotations
// for shaped parts, a full mask with the seen color for round / square parts, an empty one for
// "left empty")
const SHAPE_PENALTY = 0;
function shapeJob(colorList, sub) {
	const maskSets = [], setOfType = new Map();
	const maskSet = colorList.map(part => {
		const type = part[4];
		if (!setOfType.has(type)) {
			setOfType.set(type, maskSets.length);
			const SS = SUB_PIXELS * SUB_PIXELS;
			if (isShapedPart(type)) maskSets.push([0, 1, 2, 3].map(rot => shapeMask(type, rot)));
			// round / square parts: the whole stud compared to the seen color (mixed in linear light)
			else maskSets.push([new Float32Array(SS).fill(type === 3 ? 0 : 1)]);
		}
		return setOfType.get(type);
	});
	return {
		sub, S: SUB_PIXELS, plate: hexToRgb(basePlate.hex), penalty: SHAPE_PENALTY,
		// shaped parts: part color where they cover a sub-pixel, plate elsewhere (only the few sub-pixels
		// on their edges are mixed, there in sRGB values)
		colors: colorList.map(part => isShapedPart(part[4]) ? part.slice(0, 3) : seenColor(part)), maskSets, maskSet,
	};
}

// outCol[x*height + y] = color index  ->  [x][y] = [r, g, b, color index, brick type, element_id, rotation]
function buildMosaicImage(outCol, outRot, colorList, width, height) {
	var outIm = createArray(width, height, 7);
	for (var x = 0; x < width; x++) {
		for (var y = 0; y < height; y++) {
			const col = outCol[x * height + y];
			outIm[x][y][0] = colorList[col][0];
			outIm[x][y][1] = colorList[col][1];
			outIm[x][y][2] = colorList[col][2];
			outIm[x][y][3] = col; // color number
			outIm[x][y][4] = colorList[col][4]; // brick type
			outIm[x][y][5] = colorList[col][5]; // brick element_id
			outIm[x][y][6] = outRot ? outRot[x * height + y] : 0; // rotation of shaped parts
		}
	}
	return outIm;
}


function createArray(length) {
    var arr = new Array(length || 0),
        i = length;

    if (arguments.length > 1) {
        var args = Array.prototype.slice.call(arguments, 1);
        while(i--) arr[length-1 - i] = createArray.apply(this, args);
    }

    return arr;
}


function getContrastColor(r, g, b) {
	var out = [];
	if (r+g+b > 255*1.5) {
		out[0] = r * 0.7;
		out[1] = g * 0.7;
		out[2] = b * 0.7;
	} else {
		out[0] = 255 - (255 - r) * 0.7;
		out[1] = 255 - (255 - g) * 0.7;
		out[2] = 255 - (255 - b) * 0.7;
	}
	return out;
}



var pdfMosaic = [];   // snapshot of finalMosaicIm / finalColorList while the PDF is generated
var pdfColors = [];

function generatePDFTitlePage(pdf, timeString) {
	
	const pdfWidth = pdf.internal.pageSize.getWidth();
	const pdfHeight = pdf.internal.pageSize.getHeight();
	
	const canvas = document.getElementById("previewMosaicCanvas");
	
	const imgData = canvas.toDataURL("image/jpeg", 0.5);

	const sectionSize = 16;
	const width = Math.ceil(pdfMosaic.length/sectionSize)*sectionSize;
	const height = Math.ceil(pdfMosaic[0].length/sectionSize)*sectionSize;
	const realWidth = pdfMosaic.length;
	const realHeight = pdfMosaic[0].length;
	const numSections = Math.ceil(width / sectionSize) * Math.ceil(height / sectionSize);

	document.getElementById("pdf-progress-bar").style.width = `${1 / (numSections + 1) * 100}%`;

	const canvasWidthMM = Math.min(pdfWidth * 0.6, ((pdfHeight - 100) * width) / height);
	const canvasHeightMM = Math.min((pdfHeight - 100), (pdfWidth * 0.6 * height) / width);
	pdf.addImage(imgData, "JPEG",
		pdfWidth * 0.25,	50,
		canvasWidthMM * realWidth / width, canvasHeightMM * realHeight / height,
		"",	"MEDIUM");

	
	pdf.setFontSize(28);
	pdf.setTextColor(0,0,0); 
	pdf.text('Custom Brick Mosaic', 30, 25);
	
	pdf.setFontSize(14);
	pdf.text(`Source: ${imageFilename}`, 30, 34);
	
	const numSectionsX = Math.ceil(width / sectionSize);
	const numSectionsY = Math.ceil(height / sectionSize);
	pdf.text(`Resolution: ${realWidth} x ${realHeight} (in ${numSectionsX} x ${numSectionsY} sections)`, 30, 40);
	pdf.text(`Base plate: ${basePlate.name === "Custom" ? basePlate.hex : basePlate.name}`, 30, 46);
	
	pdf.setLineWidth(1.5)
	pdf.setDrawColor(200,200,200);
	pdf.setFontSize(28);
	pdf.setTextColor(200,200,200); 
	for (var x = 0; x < numSectionsX; x++) {
		for (var y = 0; y < numSectionsY; y++) {
			pdf.rect(pdfWidth * 0.25 + x / numSectionsX * canvasWidthMM, 50 + y / numSectionsY * canvasHeightMM, canvasWidthMM / numSectionsX, canvasHeightMM / numSectionsY, 'S');
			pdf.text(`${x + y*numSectionsX + 1}`, pdfWidth * 0.25 + (x + 0.4) / numSectionsX * canvasWidthMM, 50 + (y + 0.5) / numSectionsY * canvasHeightMM);
		}
	}
	
	// Part list: the used parts, ordered by hue (numbers 1, 2, ... in this order)
	const { order: reassignedColors, counts: colorCounts } = pdfPartOrder();
	
	// Draw part list
	pdf.setFillColor(40,40,40);
	var radius = pdfWidth * 0.013;
	var baseFontSize = 9;
	if (reassignedColors.length < 23) {
		radius = pdfWidth * 0.02;
		baseFontSize = 12;
	}
	pdf.setFontSize(baseFontSize);
	pdf.rect(pdfWidth * 0.07, 50, pdfWidth * 0.05, pdfWidth * 0.005 + (reassignedColors.length * 2 * (radius+0.0025*pdfWidth)), 'F');
	pdf.setLineWidth(0.3);
	for (var i = 0; i < reassignedColors.length; i++) {
		if ((pdfColors[reassignedColors[i]][0]+pdfColors[reassignedColors[i]][1]+pdfColors[reassignedColors[i]][2]) > 380) {
			pdf.setDrawColor(0,0,0);
			pdf.setTextColor(0,0,0);
		} else {
			pdf.setDrawColor(255,255,255);
			pdf.setTextColor(255,255,255);
		}
		pdf.setFillColor(pdfColors[reassignedColors[i]][0],pdfColors[reassignedColors[i]][1],pdfColors[reassignedColors[i]][2]);

		const x2 = pdfWidth * 0.07 + radius * 1.25;
		const y2 = 50 + pdfWidth * 0.005 * (i+1) + ((i+0.5) * 2 * radius);
		
		let labelX = x2, labelY = y2;
		if (isShapedPart(pdfColors[reassignedColors[i]][4])) {
			[labelX, labelY] = pdfShapedPart(pdf, x2, y2, radius, pdfColors[reassignedColors[i]][4], 0, 0.02);
		} else if (isSquarePart(pdfColors[reassignedColors[i]][4])) {
			pdf.rect(x2-radius,y2-radius,radius*2,radius*2,'FD');
		} else {
			pdf.circle(x2, y2, radius-0.5, 'FD');
		}
		
		if (hasStud(pdfColors[reassignedColors[i]][4])) {
			const contrastRGB = getContrastColor(pdfColors[reassignedColors[i]][0], pdfColors[reassignedColors[i]][1], pdfColors[reassignedColors[i]][2]);
			pdf.setDrawColor(contrastRGB[0],contrastRGB[1], contrastRGB[2]);
			pdf.circle(x2, y2, (radius*0.7)-0.5, 'S');
			// open stud: a second ring for the hole (the number sits in it)
			if (hasHole(pdfColors[reassignedColors[i]][4])) pdf.circle(x2, y2, radius * 2 * HOLE_RADIUS, 'S');
		}
		
		if (pdfColors[reassignedColors[i]][4] == 3){
			pdf.text('?', x2-1, y2+1.5);
		} else {
			const colorNumber = i+1;
			pdf.text(colorNumber.toString(), labelX-1-1.5*(colorNumber > 9), labelY+1.5);
		}
		
		pdf.setTextColor(0,0,0);
		pdf.text(`${colorCounts[reassignedColors[i]]} x`, x2 + 2.5 * radius, y2-0.1);
		pdf.setFontSize(6);
		{
			// element id, or the color name for parts without one (own colors, square tiles)
			const part = pdfColors[reassignedColors[i]];
			const typeName = PDF_TYPE_NAMES[part[4]] || partTypeName(part[4]).toLowerCase();
			const label = part[4] === 3 ? "" : (part[5] || `${legoColorName(part[0], part[1], part[2])} ${typeName}`);
			// wrapped to the space left of the mosaic picture (at most 2 lines)
			const maxWidth = pdfWidth * 0.25 - 2 - (x2 + 2.6 * radius);
			pdf.text(pdf.splitTextToSize(String(label), maxWidth).slice(0, 2), x2 + 2.6 * radius, y2+2.6, { lineHeightFactor: 1.05 });
		}
		pdf.setFontSize(baseFontSize);
	}
	
	// Footer
	pdf.setFontSize(11);
	pdf.text('Downloaded from custombrickmosaic.github.io ', 30, pdfHeight - 20);
	pdf.text(`${timeString}`, 30, pdfHeight - 15);
	pdf.text(`Page 1 / ${numSectionsX*numSectionsY+1}`, pdfWidth - 40, pdfHeight - 15);
	
}




// The parts used in the mosaic, ordered by hue: colors from red over orange, yellow, green, blue
// to purple and pink, then the neutral colors from white to black; the same color in different
// part types next to each other. order = color indices, number[color index] = 1, 2, ...,
// counts[color index] = studs.
function pdfPartOrder() {
	const counts = [];
	for (const column of pdfMosaic) for (const stud of column) counts[stud[3]] = (counts[stud[3]] || 0) + 1;
	const typeOrder = (type) => { const i = PART_TYPES.findIndex(t => t[0] === type); return i < 0 ? 99 : i; };
	const key = (part) => {
		if (part[4] === 3) return [3, 0, 0];   // left empty: last
		const [r, g, b] = part, max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
		const lightness = (max + min) / 2;
		if (chroma < 30) return [2, -lightness, 0];   // white, grays, black
		let hue = max === r ? ((g - b) / chroma + 6) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
		hue = (hue * 60 + 15) % 360;   // red (also slightly bluish red) first
		return [1, hue, -lightness];
	};
	const order = [];
	counts.forEach((n, i) => { if (n) order.push(i); });
	const keys = new Map(order.map(i => [i, key(pdfColors[i])]));
	order.sort((i, j) => {
		const a = keys.get(i), b = keys.get(j);
		for (let k = 0; k < 3; k++) if (a[k] !== b[k]) return a[k] - b[k];
		return typeOrder(pdfColors[i][4]) - typeOrder(pdfColors[j][4]);
	});
	const number = [];
	order.forEach((i, pos) => { number[i] = pos + 1; });
	return { order, number, counts };
}

// A shaped part (half / quarter circle, triangle) in the cell around (cx, cy), filled with the
// current fill color and outlined. Returns where its number fits.
function pdfShapedPart(pdf, cx, cy, radius, type, rot, inset) {
	const size = 2 * radius, x0 = cx - radius, y0 = cy - radius;
	const pts = shapePolygon(type, rot, inset, 12).map(([u, v]) => [x0 + u * size, y0 + v * size]);
	const deltas = pts.slice(1).map((p, i) => [p[0] - pts[i][0], p[1] - pts[i][1]]);
	pdf.lines(deltas, pts[0][0], pts[0][1], [1, 1], 'FD', true);
	const [u, v] = shapeLabelPoint(type, rot);
	return [x0 + u * size, y0 + v * size];
}

function generatePDFSectionPage( pdf, sectionNumber, timeString ) {
	
	const pdfWidth = pdf.internal.pageSize.getWidth();
	const pdfHeight = pdf.internal.pageSize.getHeight();

	const sectionSize = 16;
	const radius = pdfWidth * 0.7 / sectionSize / 2;
	
	const width = pdfMosaic.length;
	const height = pdfMosaic[0].length;
	const numSectionsX = Math.ceil(width / sectionSize);
	const numSectionsY = Math.ceil(height / sectionSize);
	const xOffset = (sectionNumber) % numSectionsX * sectionSize;
	const yOffset = Math.floor((sectionNumber) / numSectionsX) * sectionSize;
	
	// number of each part (color index -> position in the part list)
	const partNumber = pdfPartOrder().number;
	
	pdf.setFontSize(28);
	pdf.setTextColor(0,0,0); 
	pdf.text(`Section ${sectionNumber+1}`, 30, 25);
	
	pdf.setFillColor(...hexToRgb(basePlate.hex));
	pdf.rect(pdfWidth * 0.15, pdfHeight * 0.15, pdfWidth * 0.7, pdfWidth * 0.7, 'F');
	
	pdf.setLineWidth(0.3);
	pdf.setFontSize(12); 
	for (var x = 0; x < sectionSize; x++) {
		for (var y = 0; y < sectionSize; y++) {
			if (((x + xOffset) < width) && ((y + yOffset) < height)) {
				if ((pdfMosaic[x + xOffset][y + yOffset][0]+pdfMosaic[x + xOffset][y + yOffset][1]+pdfMosaic[x + xOffset][y + yOffset][2]) > 380) {
					pdf.setDrawColor(0,0,0);
					pdf.setTextColor(0,0,0);
				} else {
					pdf.setDrawColor(255,255,255);
					pdf.setTextColor(255,255,255);
				}
				pdf.setFillColor(pdfMosaic[x + xOffset][y + yOffset][0], pdfMosaic[x + xOffset][y + yOffset][1], pdfMosaic[x + xOffset][y + yOffset][2]);

				const x2 = pdfWidth * 0.15 + (x * 2 + 1) * radius;
				const y2 = pdfHeight * 0.15 + (y * 2 + 1) * radius;
				
				let labelX = x2, labelY = y2;
				const stud = pdfMosaic[x + xOffset][y + yOffset];
				if (isShapedPart(stud[4])) {
					// shaped part: drawn in its rotation, the number where the part is
					[labelX, labelY] = pdfShapedPart(pdf, x2, y2, radius, stud[4], stud[6] || 0, 0.5 / (2 * radius));
				} else if (isSquarePart(pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][4])) {
					pdf.rect(x2-radius+0.5,y2-radius+0.5,radius*2-1,radius*2-1,'FD');
				} else {
					pdf.circle(x2, y2, radius-0.5, 'FD');
				}
				
				if (hasStud(pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][4])) {
					const contrastRGB = getContrastColor(pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][0], pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][1], pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][2]);
					pdf.setDrawColor(contrastRGB[0],contrastRGB[1], contrastRGB[2]);
					pdf.circle(x2, y2, (radius*0.7)-0.5, 'FD');
				}
				
				if (pdfColors[pdfMosaic[x + xOffset][y + yOffset][3]][4] == 3){
					pdf.text('?', x2-1, y2+1.5);
				} else {
					const colorNumber = partNumber[pdfMosaic[x + xOffset][y + yOffset][3]];
					pdf.text(colorNumber.toString(), labelX-1-1.5*(colorNumber > 9), labelY+1.5);
				}
			}
		}
	}
	
	// Footer
	pdf.setFontSize(11);
	pdf.setTextColor(200,200,200);
	pdf.text('Downloaded from custombrickmosaic.github.io ', 30, pdfHeight - 20);
	pdf.text(`${timeString}`, 30, pdfHeight - 15);
	pdf.text(`Page ${sectionNumber+2} / ${numSectionsX*numSectionsY+1}`, pdfWidth - 40, pdfHeight - 15);
}	



async function generateInstructions() {
	
	const today = new Date(Date.now());
	pdfMosaic = finalMosaicIm;
	pdfColors = finalColorList;
	
	document.getElementById("pdf-progress-bar").style.width = "0%";
	document.getElementById("pdf-progress-container").hidden = false;
	document.getElementById("buttonDownloadPDF").hidden = true;
	
	const sectionSize = 16;
	const numSections = Math.ceil(pdfMosaic.length / sectionSize) * Math.ceil(pdfMosaic[0].length / sectionSize);
	
	const pdf = new window.jspdf.jsPDF({orientation: "p", unit: "mm", format: "a4"});
	
	generatePDFTitlePage(pdf, today.toUTCString());
	document.getElementById("pdf-progress-bar").style.width = `${1/(numSections + 1) * 100}%`;
	await sleep(50);

	// Add one page per section
	for (var i = 0; i < numSections; i++) {
		pdf.addPage();
		
		generatePDFSectionPage(pdf, i, today.toUTCString());
		document.getElementById("pdf-progress-bar").style.width = `${(i + 2)/(numSections + 1) * 100}%`;
		await sleep(50);
    }
	const fn = imageFilename.includes('.') ? imageFilename.split('.').slice(0, -1).join('.') : imageFilename;
	pdf.save(`Custom-Brick-Mosaic-Instructions_${fn}.pdf`);
	
	document.getElementById("pdf-progress-container").hidden = true;
    document.getElementById("buttonDownloadPDF").hidden = false;
}



function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}


init();
