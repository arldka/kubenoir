/**
 * Where cases come from. The local registry (`/registry`, built by `make registry`) and any
 * remote source serve the same layout (docs/registry.md), so one client handles both:
 *
 *   {source}/scenarios/index.json             [{ id, title, objective, chapter? }]
 *   {source}/scenarios/{id}/scenario.json     the case
 *   {source}/scenarios/{id}/case.json         its built cluster, and the files it lists
 *   {source}/machine/manifest.json            the machine every case runs on, and its files
 *
 * Sources are tried in order; the first that has the case wins. A case's machine comes from the
 * source that served the case (see `machineUrl`).
 */
export interface Sources {
	/** Base URLs serving `scenarios/` and `machine/`. */
	scenarios: string[];
	/** Reserved for the progress service (not used yet). */
	progress?: string;
	/** Reserved for the scores/leaderboard service (not used yet). */
	scores?: string;
}

export interface ScenarioSummary {
	id: string;
	title: string;
	objective: string;
	/** Position in the campaign (1 is first); cases without one come after, by id. */
	chapter?: number;
}

/** Campaign order: by chapter, then by id. */
export function inCampaignOrder(cases: ScenarioSummary[]): ScenarioSummary[] {
	return [...cases].sort(
		(a, b) => (a.chapter ?? Infinity) - (b.chapter ?? Infinity) || a.id.localeCompare(b.id)
	);
}

/** A scenario file and the folder its built cluster is in. */
export interface ScenarioSource {
	json: string;
	/** URL of the scenario's folder, ending in `/`. */
	base: string;
}

/**
 * Where the machine a case runs on is published: `machine/` beside the source's `scenarios/`
 * (`/registry/scenarios/case/` → `/registry/machine`).
 */
export function machineUrl(source: ScenarioSource): string {
	return source.base.replace(/[^/]+\/[^/]+\/$/, 'machine');
}

/** The folder of a file URL: everything up to and including the last `/`. */
function folderOf(url: string): string {
	return url.slice(0, url.lastIndexOf('/') + 1);
}

type Env = Record<string, string | boolean | undefined>;

function list(value: unknown): string[] {
	return typeof value === 'string'
		? value
				.split(',')
				.map((s) => s.trim().replace(/\/+$/, ''))
				.filter(Boolean)
		: [];
}

/**
 * Sources from build-time env (`VITE_SCENARIO_SOURCES`: comma-separated base URLs;
 * `VITE_PROGRESS_URL`, `VITE_SCORES_URL`). Unset, the local registry under `localBase` (the app's
 * base path + `/registry`).
 */
export function sourcesFromEnv(env: Env, localBase: string): Sources {
	const local = [localBase.replace(/\/+$/, '')];
	const scenarios = list(env.VITE_SCENARIO_SOURCES);
	const optional = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
	return {
		scenarios: scenarios.length ? scenarios : local,
		progress: optional(env.VITE_PROGRESS_URL),
		scores: optional(env.VITE_SCORES_URL)
	};
}

/** Ids become URL path segments: keep them to safe characters. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export class Registry {
	readonly #sources: Sources;
	readonly #fetch: typeof fetch;

	constructor(sources: Sources, fetchFn: typeof fetch = fetch) {
		this.#sources = sources;
		this.#fetch = fetchFn;
	}

	/**
	 * GET `path` from each base in turn; the first OK response wins. A 404 moves on to the next
	 * base, as does an unreachable one. Throws naming every place tried.
	 */
	async #first(bases: string[], path: string, what: string): Promise<{ response: Response; url: string }> {
		const tried: string[] = [];
		for (const base of bases) {
			const url = `${base}/${path}`;
			try {
				const response = await this.#fetch(url);
				if (response.ok) return { response, url };
				tried.push(`${url} (${response.status})`);
			} catch (e) {
				tried.push(`${url} (${e instanceof Error ? e.message : String(e)})`);
			}
		}
		throw new Error(`${what} could not be fetched; tried ${tried.join(', ')}`);
	}

	/** Every listed scenario across the sources; an id listed twice is taken from the first. */
	async listScenarios(): Promise<ScenarioSummary[]> {
		const seen = new Map<string, ScenarioSummary>();
		const failures: string[] = [];
		for (const base of this.#sources.scenarios) {
			try {
				const response = await this.#fetch(`${base}/scenarios/index.json`);
				if (!response.ok) throw new Error(String(response.status));
				const entries: unknown = await response.json();
				if (!Array.isArray(entries)) throw new Error('index is not a list');
				for (const entry of entries as Partial<ScenarioSummary>[]) {
					if (typeof entry?.id === 'string' && SEGMENT.test(entry.id) && !seen.has(entry.id)) {
						seen.set(entry.id, {
							id: entry.id,
							title: String(entry.title ?? entry.id),
							objective: String(entry.objective ?? ''),
							chapter: typeof entry.chapter === 'number' && Number.isFinite(entry.chapter) ? entry.chapter : undefined
						});
					}
				}
			} catch (e) {
				failures.push(`${base} (${e instanceof Error ? e.message : String(e)})`);
			}
		}
		if (failures.length === this.#sources.scenarios.length) {
			throw new Error(`No scenario index could be fetched; tried ${failures.join(', ')}`);
		}
		return inCampaignOrder([...seen.values()]);
	}

	/** The scenario JSON for `id`, and where its manifests live (the source that served it). */
	async fetchScenario(id: string): Promise<ScenarioSource> {
		if (!SEGMENT.test(id)) throw new Error(`Invalid case id "${id}"`);
		const { response, url } = await this.#first(
			this.#sources.scenarios,
			`scenarios/${id}/scenario.json`,
			`Case "${id}"`
		);
		return { json: await response.text(), base: folderOf(url) };
	}
}

/**
 * The scenario the page should play: `?scenarioUrl=` (any URL; dev builds only, for authors
 * trying a file), else `?case={id}`, else the first case in campaign order that the player has
 * not finished (the first one for a new player, the last one once everything is done).
 */
export async function pickCase(
	registry: Registry,
	params: URLSearchParams,
	options: { dev: boolean; fetchFn?: typeof fetch; completed?: ReadonlySet<string> }
): Promise<ScenarioSource> {
	const url = params.get('scenarioUrl');
	if (url && options.dev) {
		const response = await (options.fetchFn ?? fetch)(url);
		if (!response.ok) throw new Error(`${url} could not be fetched (${response.status})`);
		return { json: await response.text(), base: folderOf(url) };
	}
	let id = params.get('case');
	if (!id) {
		const cases = await registry.listScenarios();
		id = (cases.find((c) => !options.completed?.has(c.id)) ?? cases.at(-1))?.id ?? null;
	}
	if (!id) throw new Error('No cases are published yet');
	return registry.fetchScenario(id);
}
