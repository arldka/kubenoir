import { describe, expect, it } from 'vitest';

import { formatDuration } from './caseStatus';

describe('formatDuration', () => {
	it('formats minutes and hours', () => {
		expect(formatDuration(0)).toBe('00:00');
		expect(formatDuration(83)).toBe('01:23');
		expect(formatDuration(3725)).toBe('1:02:05');
		expect(formatDuration(-5)).toBe('00:00');
	});
});
