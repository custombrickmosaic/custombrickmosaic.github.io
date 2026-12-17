// Runs the mosaic solver off the main thread, so the page stays responsive.
// A running calculation is cancelled by terminating the worker (see runSolver in brickMosaic.js).
//
// in:  { data, width, height, colorList, rawPixels, ignoreBlack }
// out: { type: 'progress', phase, value } | { type: 'done', result } | { type: 'error', message }

importScripts('mosaicSolver.js' + self.location.search);   // same version as the worker

onmessage = async (e) => {
	try {
		const result = await solveMosaic(Object.assign({}, e.data, {
			onProgress: async (phase, value) => postMessage({ type: 'progress', phase, value }),
		}));
		postMessage({ type: 'done', result });
	} catch (err) {
		postMessage({ type: 'error', message: err.message });
	}
};
