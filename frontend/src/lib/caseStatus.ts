/** How the case stands: the judge's status (vm/lib/judge.ts). */
import type { Status } from '../../../vm/lib/judge.ts';

export type CaseStatus = Status;
export type FoundFinding = Status['findings']['found'][number];
export type Report = NonNullable<Status['report']>;

/** `83` -> `01:23`, `3725` -> `1:02:05`. */
export function formatDuration(totalSeconds: number): string {
	const s = Math.max(0, Math.floor(totalSeconds));
	const h = Math.floor(s / 3600);
	const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
	const sec = String(s % 60).padStart(2, '0');
	return h > 0 ? `${h}:${m}:${sec}` : `${m}:${sec}`;
}
