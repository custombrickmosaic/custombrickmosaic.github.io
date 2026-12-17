// Your own sets: parts the user owns (loose parts, other sets), entered as rows of
// part type + color + count. Saved in the browser (localStorage) and used like a lego art set:
// { id: "my...", name, custom: true, parts: [[r, g, b, count, type, element_id], ...] }

const CUSTOM_SETS_STORAGE_KEY = "custombrickmosaic.customSets.v1";
var customSets = loadCustomSets();

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const rgbHex = (rgb) => "#" + rgb.map(v => Math.round(v).toString(16).padStart(2, "0")).join("");

function loadCustomSets() {
	let stored = null;
	try { stored = JSON.parse(localStorage.getItem(CUSTOM_SETS_STORAGE_KEY)); } catch (e) { /* not available */ }
	if (!Array.isArray(stored)) return [];
	const types = new Set(PART_TYPES.map(t => t[0]));
	const byte = (v) => Number.isInteger(v) && v >= 0 && v <= 255;
	return stored
		.filter(set => set && typeof set.id === "string" && /^my[a-z0-9]+$/.test(set.id) && Array.isArray(set.parts))
		.map(set => ({
			id: set.id,
			name: String(set.name || "My parts").slice(0, 40),
			custom: true,
			parts: set.parts.filter(p => Array.isArray(p) && byte(p[0]) && byte(p[1]) && byte(p[2]) &&
				Number.isInteger(p[3]) && p[3] > 0 && types.has(p[4]))
				.map(p => [p[0], p[1], p[2], p[3], p[4], legoElementId(p[0], p[1], p[2], p[4])]),
		}));
}

function storeCustomSets() {
	const data = customSets.map(set => ({ id: set.id, name: set.name, parts: set.parts.map(p => p.slice(0, 5)) }));
	try { localStorage.setItem(CUSTOM_SETS_STORAGE_KEY, JSON.stringify(data)); } catch (e) { /* not available */ }
}

// small icons of the part types, seen from above
function partTypeIcon(type) {
	const body = isShapedPart(type)
		? `<polygon points="${shapePolygon(type, 0, 0.1, 10).map(([u, v]) => `${(u * 20).toFixed(1)},${(v * 20).toFixed(1)}`).join(" ")}"></polygon>`
		: isSquarePart(type)
			? '<rect x="2.5" y="2.5" width="15" height="15" rx="1.5"></rect>'
			: '<circle cx="10" cy="10" r="7.5"></circle>';
	const stud = (hasStud(type) ? '<circle class="stud" cx="10" cy="10" r="4"></circle>' : "")
		+ (hasHole(type) ? '<circle class="hole" cx="10" cy="10" r="2"></circle>' : "");
	return `<svg class="part-icon" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">${body}${stud}</svg>`;
}
const partTypeName = (type) => (PART_TYPES.find(t => t[0] === type) || [0, "Part"])[1];


// ---- the editor dialog ----
const customSetEditor = (function () {
	let editingId = null;     // null: a new set
	let rows = [];            // [{ type, rgb: [r, g, b], count }]
	let paletteRow = -1;      // row whose part type or color is being chosen
	let paletteMode = "color";   // "type" | "color"
	let modal = null;
	const $ = (id) => document.getElementById(id);

	function open(id) {
		const set = id ? customSets.find(s => s.id === id) : null;
		editingId = set ? set.id : null;
		rows = set ? set.parts.map(p => ({ type: p[4], rgb: [p[0], p[1], p[2]], count: p[3] })) : [];
		$("customSetModalLabel").textContent = set ? "Edit your set" : "Create your own set";
		$("csName").value = set ? set.name : "";
		$("csDelete").hidden = !set;
		resetDelete();
		$("csError").hidden = true;
		closePalette();
		render();
		modal = modal || bootstrap.Modal.getOrCreateInstance($("customSetModal"));
		modal.show();
		if (!set) setTimeout(() => $("csName").focus(), 300);
	}

	function rowHtml(row, i) {
		const name = legoColorName(...row.rgb);
		const typeName = partTypeName(row.type);
		return `
			<div class="cs-row" data-row="${i}">
				<button type="button" class="cs-pick cs-type" data-typebtn aria-label="Part: ${typeName}" aria-expanded="false">
					${partTypeIcon(row.type)}<span class="cs-pick-name">${typeName}</span>
				</button>
				<button type="button" class="cs-pick cs-color" data-color aria-label="Color: ${escapeHtml(name)}" aria-expanded="false">
					<span class="cs-swatch" style="background:${rgbHex(row.rgb)}"></span>
					<span class="cs-pick-name cs-color-name">${escapeHtml(name)}</span>
				</button>
				<input type="number" class="cs-count" min="0" step="1" inputmode="numeric" value="${row.count || ""}" placeholder="0" aria-label="Number of parts">
				<button type="button" class="remove-set" data-remove-row aria-label="Remove this part" title="Remove">
					<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>
				</button>
			</div>`;
	}

	function render() {
		const palette = $("csPalette");
		palette.hidden = true;
		$("customSetModal").querySelector(".modal-body").appendChild(palette);   // keep it while rows are rebuilt
		$("csParts").innerHTML = rows.map(rowHtml).join("");
		$("csEmpty").hidden = rows.length > 0;
		$("csHead").hidden = rows.length === 0;
		if (paletteRow >= 0 && paletteRow < rows.length) placePalette(paletteRow, paletteMode);
		updateTotal();
	}

	function updateTotal() {
		const parts = rows.reduce((sum, r) => sum + (r.count > 0 ? r.count : 0), 0);
		const kinds = rows.filter(r => r.count > 0).length;
		$("csTotal").textContent = `${parts} parts${kinds ? ` · ${kinds} ${kinds === 1 ? "kind" : "kinds"}` : ""}`;
	}

	// the part type or color picker opens below the row whose button was clicked
	function placePalette(i, mode = "color") {
		paletteRow = i;
		paletteMode = mode;
		const palette = $("csPalette");
		const rowEl = $("csParts").querySelector(`[data-row="${i}"]`);
		rowEl.after(palette);
		palette.hidden = false;
		palette.querySelector(".cs-types").hidden = mode !== "type";
		palette.querySelector(".swatches").hidden = mode !== "color";
		palette.querySelectorAll("[data-type]").forEach(b => b.setAttribute("aria-checked", String(Number(b.dataset.type) === rows[i].type)));
		const hex = rgbHex(rows[i].rgb);
		let preset = false;
		palette.querySelectorAll("[data-rgb]").forEach(b => {
			const on = b.dataset.rgb === rows[i].rgb.join(",");
			preset = preset || on;
			b.setAttribute("aria-checked", String(on));
		});
		const other = palette.querySelector(".custom");
		other.classList.toggle("on", !preset);
		other.style.background = preset ? "" : hex;
		$("csOtherColor").value = hex;
		$("csParts").querySelectorAll("[data-color], [data-typebtn]").forEach(b => b.setAttribute("aria-expanded",
			String(b.closest("[data-row]") === rowEl && b.hasAttribute(mode === "type" ? "data-typebtn" : "data-color"))));
	}
	function closePalette() {
		paletteRow = -1;
		$("csPalette").hidden = true;
		$("csParts").querySelectorAll("[data-color], [data-typebtn]").forEach(b => b.setAttribute("aria-expanded", "false"));
	}

	function setRowType(i, type) {
		rows[i].type = type;
		const button = $("csParts").querySelector(`[data-row="${i}"] [data-typebtn]`);
		button.innerHTML = `${partTypeIcon(type)}<span class="cs-pick-name">${partTypeName(type)}</span>`;
		button.setAttribute("aria-label", `Part: ${partTypeName(type)}`);
	}

	function setRowColor(i, rgb) {
		rows[i].rgb = rgb;
		const rowEl = $("csParts").querySelector(`[data-row="${i}"]`);
		const name = legoColorName(...rgb);
		rowEl.querySelector(".cs-swatch").style.background = rgbHex(rgb);
		rowEl.querySelector(".cs-color-name").textContent = name;
		rowEl.querySelector("[data-color]").setAttribute("aria-label", `Color: ${name}`);
	}

	function addPart() {
		const last = rows[rows.length - 1];
		rows.push({ type: last ? last.type : 98138, rgb: [5, 19, 29], count: 0 });
		render();
		const i = rows.length - 1;
		placePalette(i, "type");
		$("csParts").querySelector(`[data-row="${i}"]`).scrollIntoView({ block: "nearest" });
	}

	// rows of the same color and part type are added up
	function mergedParts() {
		const merged = new Map();
		for (const row of rows) {
			if (!(row.count > 0)) continue;
			const key = `${row.rgb.join(",")},${row.type}`;
			if (merged.has(key)) merged.get(key)[3] += row.count;
			else merged.set(key, [...row.rgb, row.count, row.type, legoElementId(...row.rgb, row.type)]);
		}
		return Array.from(merged.values());
	}

	function save() {
		const parts = mergedParts();
		if (parts.length === 0) {
			$("csError").textContent = "Add at least one part with a number above 0.";
			$("csError").hidden = false;
			return;
		}
		const name = $("csName").value.trim().slice(0, 40) || "My parts";
		let set = customSets.find(s => s.id === editingId);
		const created = !set;
		if (created) {
			set = { id: "my" + Date.now().toString(36), name, custom: true, parts };
			customSets.push(set);
		} else {
			set.name = name;
			set.parts = parts;
		}
		storeCustomSets();
		modal.hide();
		onCustomSetsChanged(set.id, created ? "created" : "saved");
	}

	function resetDelete() {
		const button = $("csDelete");
		button.dataset.confirm = "";
		button.textContent = "Delete set";
	}
	function remove() {
		const button = $("csDelete");
		if (!button.dataset.confirm) {
			button.dataset.confirm = "1";
			button.textContent = "Really delete?";
			return;
		}
		customSets = customSets.filter(s => s.id !== editingId);
		storeCustomSets();
		modal.hide();
		onCustomSetsChanged(editingId, "deleted");
	}

	function init() {
		$("csStartFrom").innerHTML = `<option value="">Add all parts of a lego art set…</option>` +
			LEGO_SETS.map(set => `<option value="${set.id}">${escapeHtml(set.name)}</option>`).join("");
		$("csPalette").innerHTML = `<div class="cs-types" role="radiogroup" aria-label="Part">` +
			PART_TYPES.map(([type, name]) =>
				`<button type="button" role="radio" data-type="${type}">${partTypeIcon(type)}<span>${name}</span></button>`).join("") +
			`</div><div class="swatches">` +
			LEGO_COLORS.map(([name, r, g, b]) =>
				`<button type="button" class="swatch" role="radio" data-rgb="${r},${g},${b}" title="${name}" aria-label="${name}" style="background:rgb(${r},${g},${b})"></button>`).join("") +
			`<label class="swatch custom" title="Other color"><input type="color" id="csOtherColor" aria-label="Other color"></label></div>`;

		$("csAddPart").addEventListener("click", addPart);
		$("csSave").addEventListener("click", save);
		$("csDelete").addEventListener("click", remove);
		$("csStartFrom").addEventListener("change", (e) => {
			const set = LEGO_SETS.find(s => s.id === e.target.value);
			e.target.value = "";
			if (!set) return;
			for (const p of set.parts) {
				const row = rows.find(r => r.type === p[4] && r.rgb.join(",") === `${p[0]},${p[1]},${p[2]}`);
				if (row) row.count = (row.count || 0) + p[3];
				else rows.push({ type: p[4], rgb: [p[0], p[1], p[2]], count: p[3] });
			}
			if (!$("csName").value.trim()) $("csName").value = `My ${set.name}`;
			closePalette();
			render();
		});

		const parts = $("csParts");
		parts.addEventListener("click", (e) => {
			const rowEl = e.target.closest("[data-row]");
			if (!rowEl) return;
			const i = Number(rowEl.dataset.row);
			for (const mode of ["type", "color"]) {
				if (e.target.closest(mode === "type" ? "[data-typebtn]" : "[data-color]")) {
					if (paletteRow === i && paletteMode === mode) closePalette();
					else placePalette(i, mode);
					return;
				}
			}
			if (e.target.closest("[data-remove-row]")) {
				rows.splice(i, 1);
				if (paletteRow === i) paletteRow = -1;
				else if (paletteRow > i) paletteRow--;
				render();
			}
		});
		parts.addEventListener("input", (e) => {
			if (!e.target.classList.contains("cs-count")) return;
			const i = Number(e.target.closest("[data-row]").dataset.row);
			rows[i].count = Math.max(0, Math.floor(Number(e.target.value) || 0));
			updateTotal();
			$("csError").hidden = true;
		});

		$("csPalette").addEventListener("click", (e) => {
			const typeButton = e.target.closest("[data-type]");
			if (typeButton && paletteRow >= 0) {
				const i = paletteRow;
				setRowType(i, Number(typeButton.dataset.type));
				// next: the color
				placePalette(i, "color");
				return;
			}
			const swatch = e.target.closest("[data-rgb]");
			if (!swatch || paletteRow < 0) return;
			const i = paletteRow;
			setRowColor(i, swatch.dataset.rgb.split(",").map(Number));
			closePalette();
			// next: the number of parts
			$("csParts").querySelector(`[data-row="${i}"] .cs-count`).focus();
		});
		$("csOtherColor").addEventListener("input", (e) => {
			if (paletteRow < 0) return;
			setRowColor(paletteRow, [1, 3, 5].map(k => parseInt(e.target.value.slice(k, k + 2), 16)));
			placePalette(paletteRow, "color");
		});
		$("customSetModal").addEventListener("keydown", (e) => {
			if (e.key === "Enter" && e.target.classList.contains("cs-count")) {
				e.preventDefault();
				addPart();
			}
		});
	}

	return { open, init };
})();
