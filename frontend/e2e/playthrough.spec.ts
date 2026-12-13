import { expect, test, type Page } from '@playwright/test';

// The case's cluster is real (k3s in the tab), so each test boots one: ~40 s, more on a cold
// cache. The judge's logic (time limit, constraints, findings) is unit-tested in vm/lib.

const BOOT = { timeout: 240_000 };
const screen = (page: Page) => page.locator('.xterm-rows');

async function openCase(page: Page, id: string) {
	const problems: string[] = [];
	page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
	await page.goto(`/?case=${id}`);
	await expect(screen(page)).toContainText('detective@cluster:~#', BOOT);
	return problems;
}

/** Type a command into the case's shell and wait until the screen shows `expected`. */
async function run(page: Page, command: string, expected: string | RegExp, timeout = 60_000) {
	await page.locator('.xterm').click();
	await page.keyboard.type(command);
	await page.keyboard.press('Enter');
	await expect(screen(page)).toContainText(expected, { timeout });
}

test('the whole case can be solved in the browser, and investigating uncovers findings', async ({ page }) => {
	const problems = await openCase(page, 'crashloop-env-typo');
	await expect(page.getByText('Connected')).toBeVisible();

	await run(page, 'kubectl get pods', /payments-api-\S+/);
	// A restored cluster has just started its containers again: a read of the logs that lands
	// before the app has said why it dies shows less, so ask again, as a player would.
	await expect(async () => {
		await run(page, 'kubectl logs deploy/payments-api', 'DATABASE_URL is not set', 10_000);
	}).toPass({ timeout: 120_000 });
	// Findings are judged from the command log: the sidebar counts them within a poll or two.
	await expect(page.getByText('1 / 3')).toBeVisible({ timeout: 30_000 });

	await run(
		page,
		'kubectl set env deployment/payments-api DATABASE_URL=postgres://payments@postgres.default.svc.cluster.local:5432/payments DATABSE_URL-',
		'env updated'
	);
	const report = page.getByRole('dialog');
	await expect(report).toContainText(/case closed/i, { timeout: 180_000 });
	await expect(report).toContainText('payments-api is available again');
	expect(problems).toEqual([]);
});

test('restarting while the cluster comes up leaves one machine, which works', async ({ page }) => {
	await page.goto('/?case=crashloop-env-typo');
	await page.waitForTimeout(8_000);
	await page.getByRole('button', { name: 'Restart case' }).click();
	await page.getByRole('button', { name: 'Restart', exact: true }).click();
	await expect(screen(page)).toContainText('detective@cluster:~#', BOOT);
	// One machine: its CPUs are the page's workers (4 at most), not twice as many.
	expect(page.workers().length).toBeLessThanOrEqual(5);
	await run(page, 'kubectl get deploy', 'payments-api');
});

test('an unknown case says what could not be found', async ({ page }) => {
	await page.goto('/?case=no-such-case');
	await expect(page.getByRole('alert')).toContainText('Case "no-such-case" could not be fetched');
});

test('the campaign opens with its first case; the others wait their turn', async ({ page }) => {
	await page.goto('/');
	const list = page.getByTestId('case-list');
	await expect(list.locator('li')).toHaveCount(7);
	// Nothing solved yet: the first case is open (and is the one shown), the rest are locked.
	await expect(list.locator('li[data-state="locked"]')).toHaveCount(6);
	const first = list.getByRole('link');
	await expect(first).toHaveAttribute('aria-current', 'page');
	await expect(page.locator('h1').first()).toHaveText(await first.innerText());
});
