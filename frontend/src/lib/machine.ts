/**
 * The machine's files as `make vm` publishes them (vm/lib/publish.ts) in a source's `machine/`
 * and each case's folder: named by content, cut into parts, listed with their SHA-256. Parts are kept in the browser's Cache API: their names
 * never change meaning, so the first case pays for the download (about 100 MiB, mostly k3s) and
 * every later one, or a reload, reads them from disk.
 */
import unkernelPackage from 'unkernel/package.json';

export interface Entry {
	sha256: string;
	size: number;
	parts: string[];
}

/** machine/manifest.json */
export interface Manifest {
	unkernel: string;
	k3sVersion: string;
	files: Record<string, Entry>;
}

/** scenarios/<id>/case.json */
export interface CaseManifest {
	takenAt: number;
	k3sVersion: string;
	k3sArgs: string;
	files: Record<string, Entry>;
}

const CACHE = 'kubenoire-vm';

/**
 * The kernel: from jsDelivr at the version of the SDK this page runs (kernel and SDK go
 * together), which a cross-origin-isolated page may load (it sends CORS and CORP headers), or
 * `VITE_VM_KERNEL`: `local` (the copy `make vm` publishes) or a URL.
 */
export function kernelUrl(base: string, manifest: Manifest): string {
	const setting = (import.meta.env.VITE_VM_KERNEL as string | undefined) ?? 'cdn';
	if (setting === 'local') return `${base}/${manifest.files['unkernel.wasm'].parts[0]}`;
	if (setting !== 'cdn') return setting;
	return `https://cdn.jsdelivr.net/npm/unkernel@${unkernelPackage.version}/dist/unkernel.wasm`;
}

export async function fetchJson<T>(url: string): Promise<T> {
	const res = await fetch(url, { cache: 'no-cache' });
	if (!res.ok) throw new Error(`${url}: HTTP ${res.status}${res.status === 404 ? ' (run `make vm`)' : ''}`);
	return (await res.json()) as T;
}

async function openCache(): Promise<Cache | null> {
	try {
		return 'caches' in globalThis ? await caches.open(CACHE) : null;
	} catch {
		return null; // private windows and some embedded views have no Cache API
	}
}

/** Fetches entries' parts, reporting bytes as they arrive (from the cache or the network). */
export class Downloader {
	loaded = 0;
	total = 0;
	private readonly cache: Promise<Cache | null> = openCache();
	private readonly used = new Set<string>();

	constructor(private readonly onProgress: (loaded: number, total: number) => void) {}

	/** Count `entries` in the total before fetching, so progress is over everything. */
	plan(entries: Entry[]): void {
		for (const e of entries) this.total += e.size;
		this.onProgress(this.loaded, this.total);
	}

	/** One entry, put back together from its parts under `dir` and checked. */
	async get(dir: string, entry: Entry): Promise<Uint8Array> {
		const parts = await Promise.all(entry.parts.map((p) => this.part(`${dir}/${p}`)));
		const damaged = async (): Promise<never> => {
			// A bad copy must not stay cached.
			const cache = await this.cache;
			await Promise.all(entry.parts.map((p) => cache?.delete(new URL(`${dir}/${p}`, location.href).href)));
			throw new Error(`${entry.parts[0]}: the download is damaged (wrong size or SHA-256); reload to fetch it again`);
		};
		// Checked before copying: a part of the wrong length must not throw past the eviction.
		if (parts.reduce((n, p) => n + p.length, 0) !== entry.size) return damaged();
		const bytes = new Uint8Array(entry.size);
		let at = 0;
		for (const p of parts) {
			bytes.set(p, at);
			at += p.length;
		}
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
		if (hex !== entry.sha256) return damaged();
		return bytes;
	}

	private async part(url: string): Promise<Uint8Array> {
		const absolute = new URL(url, location.href).href;
		this.used.add(absolute);
		const cache = await this.cache;
		const hit = await cache?.match(absolute);
		if (hit) {
			const bytes = new Uint8Array(await hit.arrayBuffer());
			this.add(bytes.length);
			return bytes;
		}
		const res = await fetch(absolute);
		if (!res.ok || !res.body) throw new Error(`${url}: HTTP ${res.status}${res.status === 404 ? ' (run `make vm`)' : ''}`);
		const chunks: Uint8Array[] = [];
		let size = 0;
		const reader = res.body.getReader();
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			chunks.push(value);
			size += value.length;
			this.add(value.length);
		}
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const c of chunks) {
			bytes.set(c, at);
			at += c.length;
		}
		await cache?.put(absolute, new Response(bytes)).catch(() => {}); // a full disk only costs the next load
		return bytes;
	}

	private add(n: number): void {
		this.loaded += n;
		this.onProgress(this.loaded, this.total);
	}

	/**
	 * Drop cached parts of the machine under `machineDir` that this load did not use (earlier
	 * builds'). Cases' files stay: other cases are played again.
	 */
	async prune(machineDir: string): Promise<void> {
		const cache = await this.cache;
		if (!cache) return;
		const machine = new URL(`${machineDir}/`, location.href).href;
		for (const req of await cache.keys()) {
			if (req.url.startsWith(machine) && !this.used.has(req.url)) await cache.delete(req);
		}
	}
}
