/**
 * The Cloudflare Worker in front of the static build (wrangler.jsonc). It runs only for the
 * registry (`run_worker_first`): it answers byte ranges, which the static assets ignore, and a
 * missing file with a 404 instead of the page (the single-page fallback is for the page's own
 * routes, not for a case that does not exist). Everything else is served by the assets directly.
 */
import { rangeless, withRange } from './range';

interface Env {
	ASSETS: { fetch(request: Request): Promise<Response> };
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const asset = await env.ASSETS.fetch(rangeless(request));
		if (isFallbackPage(request, asset)) return new Response('Not found', { status: 404 });
		return withRange(request, asset);
	}
};

/** The page served in place of a registry file that does not exist. */
export function isFallbackPage(request: Request, asset: Response): boolean {
	return new URL(request.url).pathname.startsWith('/registry/') && (asset.headers.get('Content-Type') ?? '').startsWith('text/html');
}
