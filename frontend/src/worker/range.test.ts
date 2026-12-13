import { describe, expect, it } from 'vitest';

import { parseRange, rangeless, withRange } from './range';

describe('parseRange', () => {
	it('reads start-end, open-ended and suffix ranges', () => {
		expect(parseRange('bytes=0-99', 1000)).toEqual([0, 100]);
		expect(parseRange('bytes=900-', 1000)).toEqual([900, 1000]);
		expect(parseRange('bytes=-100', 1000)).toEqual([900, 1000]);
		expect(parseRange('bytes=-5000', 1000)).toEqual([0, 1000]);
		expect(parseRange('bytes=990-2000', 1000)).toEqual([990, 1000]);
	});
	it('refuses what cannot be satisfied', () => {
		expect(parseRange('bytes=1000-', 1000)).toBeNull();
		expect(parseRange('bytes=50-10', 1000)).toBeNull();
		expect(parseRange('bytes=-0', 1000)).toBeNull();
		expect(parseRange('bytes=-', 1000)).toBeNull();
		expect(parseRange('items=0-1', 1000)).toBeNull();
	});
});

describe('withRange', () => {
	const file = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
	const asset = () =>
		new Response(file, { status: 200, headers: { ETag: '"x"', 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'gzip' } });
	const get = (range?: string) => new Request('http://x/registry/machine/a', { headers: range ? { Range: range } : {} });

	it('cuts the asked range out of a whole-file answer', async () => {
		const res = await withRange(get('bytes=16-31'), asset());
		expect(res.status).toBe(206);
		expect(res.headers.get('Content-Range')).toBe('bytes 16-31/256');
		expect(res.headers.get('Content-Encoding')).toBeNull(); // the slice is sent as it is
		expect(res.headers.get('ETag')).toBe('"x"');
		expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([...file.slice(16, 32)]);
	});
	it('gives the whole file when If-Range no longer matches', async () => {
		const stale = new Request('http://x/a', { headers: { Range: 'bytes=0-1', 'If-Range': '"old"' } });
		const fresh = new Request('http://x/a', { headers: { Range: 'bytes=0-1', 'If-Range': '"x"' } });
		const res = asset();
		expect(await withRange(stale, res)).toBe(res);
		expect((await withRange(fresh, asset())).status).toBe(206);
	});
	it('asks the assets for the whole file, unconditionally', () => {
		const req = rangeless(new Request('http://x/a', { headers: { Range: 'bytes=0-1', 'If-None-Match': '"x"', 'If-Range': '"x"', Accept: '*/*' } }));
		expect([...req.headers.keys()]).toEqual(['accept']);
		const plain = get();
		expect(rangeless(plain)).toBe(plain);
	});
	it('answers 416 past the end', async () => {
		const res = await withRange(get('bytes=300-'), asset());
		expect(res.status).toBe(416);
		expect(res.headers.get('Content-Range')).toBe('bytes */256');
	});
	it('passes through plain requests, multi-ranges, errors and answers already ranged', async () => {
		for (const [req, res] of [
			[get(), asset()],
			[get('bytes=0-1,4-5'), asset()],
			[get('bytes=0-1'), new Response('gone', { status: 404 })],
			[get('bytes=0-1'), new Response(file.slice(0, 2), { status: 206 })]
		] as const) {
			expect(await withRange(req, res)).toBe(res);
		}
	});
});

describe('isFallbackPage', () => {
	it('tells the page served for a missing registry file', async () => {
		const { isFallbackPage } = await import('./index');
		const html = new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
		const json = new Response('{}', { headers: { 'Content-Type': 'application/json' } });
		expect(isFallbackPage(new Request('http://x/registry/scenarios/nope/scenario.json'), html)).toBe(true);
		expect(isFallbackPage(new Request('http://x/registry/scenarios/index.json'), json)).toBe(false);
		expect(isFallbackPage(new Request('http://x/?case=nope'), html)).toBe(false);
	});
});
