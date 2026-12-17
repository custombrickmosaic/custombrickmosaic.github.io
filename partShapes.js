// Shaped 1x1 tiles: half circle, quarter circle, triangle. They cover only part of the stud cell,
// the base plate shows elsewhere, so their orientation matters: each one can lie in 4 rotations
// (0..3, turned by 90° clockwise). Geometry in the unit cell [0,1]² (y down), rotation 0:
//   half circle:    flat half on the left, rounded half on the right
//   quarter circle: center of the circle in the bottom left corner
//   triangle:       the bottom left half (below the diagonal)

const SHAPED_PARTS = { 24246: "half", 25269: "quarter", 35787: "triangle" };
const isShapedPart = (type) => SHAPED_PARTS[type] !== undefined;
const SUB_PIXELS = 4;          // the image is scored at 4x4 sub-pixels per stud for shaped parts
// Round parts are 7.8 mm wide on the 8 mm grid, so the plate shows around them. Square parts and
// the straight edges of shaped parts close up to a thin seam, practically no plate shows there.
const PART_INSET = 0.0125;
const partInset = (type) => (isSquarePart(type) || isShapedPart(type)) ? 0 : PART_INSET;

// outline of a shaped part as a polygon (arcs as short segments), points [u, v] in the unit cell
function shapePolygon(type, rot, inset = 0, segments = 24) {
	const g = inset, pts = [];
	const arc = (cx, cy, r, a0, a1) => {
		for (let i = 0; i <= segments; i++) {
			const a = a0 + (a1 - a0) * i / segments;
			pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
		}
	};
	switch (SHAPED_PARTS[type]) {
		case "half":
			pts.push([0.5, g], [g, g], [g, 1 - g], [0.5, 1 - g]);
			arc(0.5, 0.5, 0.5 - g, Math.PI / 2, -Math.PI / 2);
			break;
		case "quarter":
			pts.push([g, 1 - g]);
			arc(g, 1 - g, 1 - 2 * g, -Math.PI / 2, 0);
			break;
		case "triangle":
			pts.push([g, g], [1 - g, 1 - g], [g, 1 - g]);
			break;
		default:
			return null;
	}
	return pts.map(([u, v]) => rotateInCell(u, v, rot));
}

// turn a point of the unit cell by rot x 90° clockwise around the center
function rotateInCell(u, v, rot) {
	for (let i = 0; i < (rot & 3); i++) [u, v] = [1 - v, u];
	return [u, v];
}

// a point inside the polygon? (even-odd rule)
function insidePolygon(pts, u, v) {
	let inside = false;
	for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
		const [ui, vi] = pts[i], [uj, vj] = pts[j];
		if ((vi > v) !== (vj > v) && u < (uj - ui) * (v - vi) / (vj - vi) + ui) inside = !inside;
	}
	return inside;
}

// coverage of each of the SUB_PIXELS² sub-pixels (0..1), row-major
var shapeMaskCache = new Map();
function shapeMask(type, rot) {
	const key = `${type},${rot}`;
	if (shapeMaskCache.has(key)) return shapeMaskCache.get(key);
	const pts = shapePolygon(type, rot, 0, 48);
	const S = SUB_PIXELS, SS = 8;   // 8x8 samples per sub-pixel
	const mask = new Float32Array(S * S);
	for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
		let n = 0;
		for (let j = 0; j < SS; j++) for (let i = 0; i < SS; i++) {
			if (insidePolygon(pts, (sx + (i + 0.5) / SS) / S, (sy + (j + 0.5) / SS) / S)) n++;
		}
		mask[sy * S + sx] = n / (SS * SS);
	}
	shapeMaskCache.set(key, mask);
	return mask;
}

// share of the cell covered by a shaped part
function shapeCoverage(type) {
	const mask = shapeMask(type, 0);
	return mask.reduce((a, b) => a + b, 0) / mask.length;
}

// where a number fits on the part (PDF instructions), [u, v] in the unit cell
function shapeLabelPoint(type, rot) {
	const p = { half: [0.42, 0.5], quarter: [0.36, 0.64], triangle: [0.3, 0.72] }[SHAPED_PARTS[type]] || [0.5, 0.5];
	return rotateInCell(p[0], p[1], rot);
}

// canvas path of any part (square, round, shaped) in the cell at (x, y) of the given size;
// inset = gap to the cell border, as share of the cell size (default: the real size of the part)
function tracePart(g, x, y, size, type, rot = 0, inset = partInset(type)) {
	g.beginPath();
	if (isShapedPart(type)) {
		const pts = shapePolygon(type, rot, inset);
		pts.forEach(([u, v], i) => (i ? g.lineTo : g.moveTo).call(g, x + u * size, y + v * size));
		g.closePath();
	} else if (isSquarePart(type)) {
		g.rect(x + inset * size, y + inset * size, (1 - 2 * inset) * size, (1 - 2 * inset) * size);
	} else {
		g.arc(x + size / 2, y + size / 2, (0.5 - inset) * size, 0, 2 * Math.PI);
	}
}
