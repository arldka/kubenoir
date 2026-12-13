import { describe, expect, it, vi } from 'vitest';

import { machineUrl, pickCase, Registry, sourcesFromEnv, type Sources } from './registry';

/** A fake `fetch` over `url -> body`; anything else is a 404, and `down` hosts throw. */
function fakeFetch(files: Record<string, string | Uint8Array>, down: string[] = []) {
	return vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		if (down.some((host) => url.startsWith(host))) throw new Error('connection refused');
		const body = files[url];
		if (body === undefined) return new Response('not found', { status: 404 });
		return new Response(body as BodyInit);
	}) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

const sources = (over: Partial<Sources> = {}): Sources => ({
	scenarios: ['https://remote', '/registry'],
	...over
});

describe('sourcesFromEnv', () => {
	it('defaults to the local registry', () => {
		expect(sourcesFromEnv({}, '/registry')).toEqual({
			scenarios: ['/registry'],
			progress: undefined,
			scores: undefined
		});
	});

	it('reads comma-separated lists and the reserved services', () => {
		const s = sourcesFromEnv(
			{
				VITE_SCENARIO_SOURCES: ' https://a/ , /registry',
				VITE_PROGRESS_URL: 'https://progress',
				VITE_SCORES_URL: ' '
			},
			'/base/registry/'
		);
		expect(s).toEqual({
			scenarios: ['https://a', '/registry'],
			progress: 'https://progress',
			scores: undefined
		});
	});
});

describe('machineUrl', () => {
	it('is the machine folder of the source that served the case', () => {
		expect(machineUrl({ json: '', base: '/registry/scenarios/case/' })).toBe('/registry/machine');
		expect(machineUrl({ json: '', base: 'https://remote/x/scenarios/case/' })).toBe('https://remote/x/machine');
	});
});

describe('Registry', () => {
	it('fetches a scenario from the first source that has it', async () => {
		const fetch = fakeFetch({ '/registry/scenarios/case/scenario.json': '{"id":"case"}' });
		expect(await new Registry(sources(), fetch).fetchScenario('case')).toEqual({
			json: '{"id":"case"}',
			base: '/registry/scenarios/case/'
		});
		expect(fetch.mock.calls.map((c) => String(c[0]))).toEqual([
			'https://remote/scenarios/case/scenario.json',
			'/registry/scenarios/case/scenario.json'
		]);
	});

	it('names every place it tried when a scenario is missing', async () => {
		const registry = new Registry(sources(), fakeFetch({}, ['https://remote']));
		await expect(registry.fetchScenario('nope')).rejects.toThrow(
			'Case "nope" could not be fetched; tried https://remote/scenarios/nope/scenario.json (connection refused), /registry/scenarios/nope/scenario.json (404)'
		);
		await expect(registry.fetchScenario('../x')).rejects.toThrow(/Invalid case id/);
	});

	it('merges scenario indexes, first source wins, and tolerates one being down', async () => {
		const fetch = fakeFetch({
			'https://remote/scenarios/index.json': JSON.stringify([{ id: 'b', title: 'Remote B', objective: 'o' }]),
			'/registry/scenarios/index.json': JSON.stringify([
				{ id: 'a', title: 'A', objective: 'o' },
				{ id: 'b', title: 'Local B', objective: 'o' },
				{ id: '../bad', title: 'x' }
			])
		});
		const list = await new Registry(sources(), fetch).listScenarios();
		// First source wins for an id; the list itself is in campaign order (here: by id).
		expect(list.map((s) => [s.id, s.title])).toEqual([
			['a', 'A'],
			['b', 'Remote B']
		]);

		const half = await new Registry(sources(), fakeFetch({ '/registry/scenarios/index.json': '[]' }, ['https://remote'])).listScenarios();
		expect(half).toEqual([]);
		await expect(new Registry(sources(), fakeFetch({})).listScenarios()).rejects.toThrow(/No scenario index/);
	});

	it('lists cases in campaign order: by chapter, then by id, chapterless last', async () => {
		const fetch = fakeFetch({
			'/registry/scenarios/index.json': JSON.stringify([
				{ id: 'zeta' },
				{ id: 'late', chapter: 3 },
				{ id: 'alpha' },
				{ id: 'first', chapter: 1 },
				{ id: 'second', chapter: 2 },
				{ id: 'odd', chapter: 'x' }
			])
		});
		const list = await new Registry(sources({ scenarios: ['/registry'] }), fetch).listScenarios();
		expect(list.map((s) => s.id)).toEqual(['first', 'second', 'late', 'alpha', 'odd', 'zeta']);
	});
});

describe('pickCase', () => {
	const files = {
		'/registry/scenarios/index.json': JSON.stringify([{ id: 'first' }, { id: 'second' }]),
		'/registry/scenarios/first/scenario.json': 'FIRST',
		'/registry/scenarios/second/scenario.json': 'SECOND',
		'http://dev/cases/mine.json': 'MINE'
	};
	const pick = (query: string, dev = false) => {
		const fetch = fakeFetch(files);
		return pickCase(new Registry(sources({ scenarios: ['/registry'] }), fetch), new URLSearchParams(query), {
			dev,
			fetchFn: fetch
		});
	};

	it('plays ?case=, else the first listed case', async () => {
		expect(await pick('')).toEqual({ json: 'FIRST', base: '/registry/scenarios/first/' });
		expect((await pick('case=second')).json).toBe('SECOND');
		await expect(pick('case=nope')).rejects.toThrow(/Case "nope" could not be fetched/);
	});

	it('without ?case= plays the first case the player has not finished', async () => {
		const fetch = fakeFetch({
			...files,
			'/registry/scenarios/index.json': JSON.stringify([
				{ id: 'second', chapter: 2 },
				{ id: 'first', chapter: 1 }
			])
		});
		const registry = new Registry(sources({ scenarios: ['/registry'] }), fetch);
		const play = (completed: string[]) =>
			pickCase(registry, new URLSearchParams(), { dev: false, completed: new Set(completed) }).then((s) => s.json);
		expect(await play([])).toBe('FIRST');
		expect(await play(['first'])).toBe('SECOND');
		// Everything done: the last case, not an error.
		expect(await play(['first', 'second'])).toBe('SECOND');
		// An address names its case whatever the progress.
		const named = await pickCase(registry, new URLSearchParams('case=second'), { dev: false, completed: new Set() });
		expect(named.json).toBe('SECOND');
	});

	it('plays ?scenarioUrl= only in dev builds', async () => {
		expect(await pick('scenarioUrl=http://dev/cases/mine.json', true)).toEqual({ json: 'MINE', base: 'http://dev/cases/' });
		expect((await pick('scenarioUrl=http://dev/cases/mine.json', false)).json).toBe('FIRST');
		await expect(pick('scenarioUrl=http://dev/gone.json', true)).rejects.toThrow(/gone.json could not be fetched \(404\)/);
	});

	it('says so when nothing is published', async () => {
		const empty = fakeFetch({ '/registry/scenarios/index.json': '[]' });
		await expect(
			pickCase(new Registry(sources({ scenarios: ['/registry'] }), empty), new URLSearchParams(), { dev: false })
		).rejects.toThrow('No cases are published yet');
	});
});
