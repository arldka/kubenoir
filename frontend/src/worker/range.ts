/**
 * Byte ranges for the Worker's static assets, which answer a `Range` request with the whole file
 * (200). The machine's disk image is read lazily with ranges and needs a 206 with the exact
 * `Content-Range` (unkernel's HTTP disk), so the Worker cuts the range out of the asset itself.
 */

/** The single byte range `header` asks of a file of `size` bytes: [start, end) or null (unsatisfiable or not a single range). */
export function parseRange(header: string, size: number): [number, number] | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!m || (m[1] === '' && m[2] === '')) return null;
	if (m[1] === '') {
		// The last n bytes.
		const n = Number(m[2]);
		return n > 0 && size > 0 ? [Math.max(0, size - n), size] : null;
	}
	const start = Number(m[1]);
	const end = m[2] === '' ? size : Math.min(size, Number(m[2]) + 1);
	return start < size && start < end ? [start, end] : null;
}

/**
 * What to ask the assets for a ranged request: the whole file, unconditionally (a 304 to a range
 * would leave the reader with whatever the browser cached of another range). `If-Range` is
 * checked here instead (`withRange`).
 */
export function rangeless(request: Request): Request {
	if (!request.headers.has('Range')) return request;
	const headers = new Headers(request.headers);
	for (const h of ['Range', 'If-Range', 'If-None-Match', 'If-Modified-Since']) headers.delete(h);
	return new Request(request.url, { method: request.method, headers });
}

/**
 * `asset` (what the assets answered `request` with) as the request's range asks: a 206 with that
 * slice, a 416 when it cannot be satisfied, or `asset` as it is (no range, a multi-range, an
 * error, or the assets already answered the range).
 */
export async function withRange(request: Request, asset: Response): Promise<Response> {
	const header = request.headers.get('Range');
	if (!header || asset.status !== 200 || request.method !== 'GET' || !/^bytes=\d*-\d*$/.test(header.trim())) {
		return asset;
	}
	// The file changed since the reader's first range: it gets the whole new file (RFC 9110 If-Range).
	const ifRange = request.headers.get('If-Range');
	if (ifRange && ifRange !== asset.headers.get('ETag')) return asset;
	const body = new Uint8Array(await asset.arrayBuffer()); // decoded
	const headers = new Headers(asset.headers);
	// A range is of the file's own bytes: the slice goes out as it is. A Content-Encoding kept from
	// the asset would have the runtime compress it again, and its length no longer match.
	headers.delete('Content-Encoding');
	headers.delete('Content-Length');
	headers.set('Accept-Ranges', 'bytes');
	// Slices are cut again on each request: the browser must not piece ranges together from its cache.
	headers.set('Cache-Control', 'no-store');
	const range = parseRange(header, body.length);
	if (!range) {
		headers.set('Content-Range', `bytes */${body.length}`);
		headers.delete('Content-Length');
		return new Response(null, { status: 416, headers });
	}
	const [start, end] = range;
	headers.set('Content-Range', `bytes ${start}-${end - 1}/${body.length}`);
	return new Response(body.slice(start, end), { status: 206, headers });
}
