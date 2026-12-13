/**
 * The case being played: its cluster runs on k3s inside unkernel (Linux on WebAssembly) in this
 * tab, restored from the case's built cluster, and the player types into a real shell. The
 * machine and judge code is shared with the Node tools in /vm (vm/lib); the files come from the
 * case's source (docs/registry.md), built by `make vm`.
 */
import { writable, type Readable } from 'svelte/store';

import { Judge } from '../../../vm/lib/judge.ts';
import { CaseMachine, judgeLoop, type Pty } from '../../../vm/lib/session.ts';
import type { CaseStatus } from './caseStatus';
import { Downloader, fetchJson, kernelUrl, type CaseManifest, type Manifest } from './machine';
import { machineUrl, type ScenarioSource } from './registry';

export type MachineState =
	| { status: 'loading' }
	| { status: 'ready' }
	| { status: 'error'; error: string }
	/** This browser cannot run the machine; `reasons` say why. */
	| { status: 'unsupported'; reasons: string[] };

const state = writable<MachineState>({ status: 'loading' });
const clock = writable<string | null>(null);
const status = writable<CaseStatus | null>(null);
const progress = writable<string>('');

/** Whether the case's machine is coming up, running, or could not. */
export const machineState: Readable<MachineState> = { subscribe: state.subscribe };
/** The cluster's clock (RFC 3339), or null before the machine is up. */
export const clusterTime: Readable<string | null> = { subscribe: clock.subscribe };
/** How the case stands (findings so far, and the verdict once it is closed). */
export const caseStatus: Readable<CaseStatus | null> = { subscribe: status.subscribe };
/** What the machine is doing while it comes up, for the loading screen. */
export const bootProgress: Readable<string> = { subscribe: progress.subscribe };

let machine: CaseMachine | undefined;
/**
 * Which load is current: each `openCase` and `closeCase` takes the next number, and a load that
 * finds it has been overtaken stops what it started instead of installing it (a restart pressed
 * during a boot must not leave a second machine running).
 */
let generation = 0;
/** Cancels the load under way (its download and its machine's boot). */
let cancelLoad = () => {};
let stopJudge = () => {};
/** Guest clock minus this tab's, in seconds: the guest runs at the time the case was saved. */
let clockOffset = 0;

const nowSecs = () => Math.floor(Date.now() / 1000) + clockOffset;

/** The files the guest gets under /kw (vm/build.ts SHARED). */
const SHARED = ['k3s', 'system-images.tar.zst', 'boot.sh', 'kubectl', 'readlog', 'registry', 'audit-policy.yaml'];

/** What the boot script's stages mean to the player. */
const STAGES: Record<string, string> = {
	'machine up': 'Starting the machine…',
	"restoring the case's cluster": 'Restoring the cluster from the evidence locker…',
	'starting the control plane': 'Starting the control plane…',
	'control plane up': 'Control plane up; waiting for the node…',
	'node ready': 'Node ready…',
	ready: 'Bringing the workloads back…',
	'case ready': 'Ready.',
	'the machine stalled; starting a new one': 'The machine stalled; starting a new one…'
};

function report(line: string): void {
	const stage = line.replace(/^kubenoire: /, '');
	progress.set(STAGES[stage] ?? (stage.startsWith('waiting for ') ? `Bringing the workloads back (${stage.slice(12)})…` : stage));
}

const MiB = (n: number) => (n / 1048576).toFixed(0);

/**
 * Why this browser cannot run the machine (empty: it can). It needs WebAssembly JSPI (the kernel
 * suspends on it), a cross-origin isolated page (CPUs are workers on shared memory) and 2 CPUs
 * (k3s needs the SMP kernel's cgroup controllers).
 */
export function unsupportedReasons(): string[] {
	const reasons: string[] = [];
	if (!('Suspending' in WebAssembly)) {
		reasons.push('It lacks WebAssembly JSPI: use Chrome or Edge 137+, Firefox 153+, or Safari 27+.');
	}
	if (!globalThis.crossOriginIsolated) reasons.push('The page is not cross-origin isolated (its COOP/COEP headers are missing).');
	if ((navigator.hardwareConcurrency || 1) < 2) reasons.push('It offers a single CPU; the cluster needs two.');
	return reasons;
}

async function tearDown(): Promise<void> {
	stopJudge();
	stopJudge = () => {};
	const old = machine;
	machine = undefined;
	await old?.stop();
}

/** Stop the case's machine (leaving the page), and any load still under way. */
export async function closeCase(): Promise<void> {
	generation++;
	cancelLoad();
	await tearDown();
}

/** Bring up the case's cluster, replacing (and stopping) any previous one. */
export async function openCase(source: ScenarioSource): Promise<void> {
	const mine = ++generation;
	const current = () => mine === generation;
	// The load this one replaces stops booting now, not when its machine would have been up.
	cancelLoad();
	const cancel = new AbortController();
	cancelLoad = () => cancel.abort();
	state.set({ status: 'loading' });
	status.set(null);
	clock.set(null);
	try {
		await tearDown();
		const reasons = unsupportedReasons();
		if (reasons.length) {
			state.set({ status: 'unsupported', reasons });
			return;
		}
		const scenario = JSON.parse(source.json);
		const dir = source.base.replace(/\/$/, '');
		const machineDir = machineUrl(source);
		const [manifest, meta] = await Promise.all([
			fetchJson<Manifest>(`${machineDir}/manifest.json`),
			fetchJson<CaseManifest>(`${dir}/case.json`).catch(() => {
				throw new Error('This case has no cluster built yet (run `make vm`).');
			})
		]);
		const download = new Downloader((loaded, total) =>
			progress.set(`Fetching the machine: ${MiB(loaded)} of ${MiB(total)} MiB (kept for next time)…`)
		);
		download.plan([...SHARED.map((n) => manifest.files[n]), ...Object.values(meta.files)]);
		const [sdk, sharedBytes, caseBytes] = await Promise.all([
			import('unkernel/web'),
			Promise.all(SHARED.map((n) => download.get(machineDir, manifest.files[n]))),
			Promise.all(Object.values(meta.files).map((e) => download.get(dir, e)))
		]);
		void download.prune(machineDir);
		const files: Record<string, Uint8Array | string> = { 'case/k3s.args': meta.k3sArgs };
		SHARED.forEach((n, i) => (files[n] = sharedBytes[i]));
		Object.keys(meta.files).forEach((n, i) => (files[`case/${n}`] = caseBytes[i]));

		const next = await CaseMachine.start({
			sdk: { createKernel: sdk.createKernel as never, MemoryFs: sdk.MemoryFs as never },
			kernel: {
				worker: true,
				// k3s needs the SMP kernel (2+ CPUs: its cgroup controllers).
				cpus: Math.max(2, Math.min(4, navigator.hardwareConcurrency || 2)),
				memoryMiB: 3072,
				memoryFallbackMiB: [2048],
				kernel: kernelUrl(machineDir, manifest),
				// Read lazily with HTTP ranges by the SDK.
				distro: `${machineDir}/${manifest.files['alpine.erofs'].parts[0]}`
			},
			files,
			boot: { mode: 'restore', takenAt: meta.takenAt },
			onProgress: (line) => current() && report(line),
			signal: cancel.signal
		});
		if (!current()) {
			await next.stop();
			return;
		}
		machine = next;
		clockOffset = (await next.now()) - Math.floor(Date.now() / 1000);
		if (!current()) {
			// Only ours: a newer load may have installed its own machine meanwhile.
			if (machine === next) machine = undefined;
			await next.stop();
			return;
		}
		const judge = Judge.forScenario(scenario);
		judge.start(nowSecs());
		stopJudge = judgeLoop({
			machine: next,
			judge,
			clockOffset,
			onStatus: (s) => status.set(s),
			onError: (e) => console.warn('judge:', e)
		});
		status.set(judge.status(nowSecs()));
		clock.set(new Date(nowSecs() * 1000).toISOString());
		state.set({ status: 'ready' });
	} catch (e) {
		if (!current()) return; // a newer load owns the state now
		await tearDown();
		state.set({ status: 'error', error: e instanceof Error ? e.message : String(e) });
	}
}

/** The player's shell on the case's machine. */
export function openShell(cols: number, rows: number): Promise<Pty> {
	if (!machine) return Promise.reject(new Error('No machine running'));
	return machine.shell({ cols, rows });
}

/** Keep the case clock showing the cluster's time. Returns a stop function. */
export function startClock(): () => void {
	const id = setInterval(() => {
		if (machine) clock.set(new Date(nowSecs() * 1000).toISOString());
	}, 1000);
	return () => clearInterval(id);
}
