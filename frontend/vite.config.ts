import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import type { Connect, Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/**
 * Cross-origin isolation: the case machine (k3s in unkernel, see lib/case.ts) runs the kernel's CPUs as
 * workers on shared memory, which browsers only allow on an isolated page. Same as static/_headers.
 */
const isolation = {
	'Cross-Origin-Opener-Policy': 'same-origin',
	'Cross-Origin-Embedder-Policy': 'require-corp'
};

/** Sets `isolation` on every response of the dev and preview servers, ahead of SvelteKit's own. */
function crossOriginIsolation(): Plugin {
	const setHeaders: Connect.NextHandleFunction = (_req, res, next) => {
		for (const [name, value] of Object.entries(isolation)) res.setHeader(name, value);
		next();
	};
	return {
		name: 'cross-origin-isolation',
		configureServer: (server) => void server.middlewares.use(setHeaders),
		configurePreviewServer: (server) => void server.middlewares.use(setHeaders)
	};
}

export default defineConfig({
	test: {
		include: ['src/**/*.test.ts'],
		environment: 'node'
	},
	server: {
		// Scenario JSON lives in the repo-root /scenarios folder, outside the Vite root, and the
		// real-cluster session code in /vm.
		fs: { allow: ['..'] }
	},
	// The SDK loads its kernel and workers relative to its own files: serve them as published.
	optimizeDeps: { exclude: ['unkernel'] },
	plugins: [
		crossOriginIsolation(),
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter()
		})
	]
});
