<script lang="ts">
	/**
	 * The case's terminal: xterm.js wired straight to a login shell on a pty in the case's
	 * machine. Everything the player types goes to the guest (its own line editing,
	 * history, completion, vim); only the typewriter sounds are made here.
	 */
	import { onMount } from 'svelte';
	import { FitAddon } from '@xterm/addon-fit';
	import { Terminal } from '@xterm/xterm';
	import '@xterm/xterm/css/xterm.css';

	import { getSoundscape, soundForKey } from '../audio/index.js';
	import { openShell } from '../case.js';
	import { parseKeys } from './keys.js';

	let { title }: { title: string } = $props();

	let host: HTMLDivElement;
	let term: Terminal | undefined;

	onMount(() => {
		let disposed = false;
		let cleanup = () => {};

		(async () => {
			await Promise.all([
				document.fonts.load('16px "Courier Prime"'),
				document.fonts.load('bold 16px "Courier Prime"')
			]).catch(() => {});
			if (disposed) return;

			const t = new Terminal({
				fontFamily: '"Courier Prime", ui-monospace, "Courier New", monospace',
				fontSize: window.innerWidth < 640 ? 12 : 16,
				lineHeight: 1.15,
				cursorBlink: true,
				scrollback: 5000,
				theme: {
					background: '#17130f',
					foreground: '#e6d9bc',
					cursor: '#e0a63a',
					cursorAccent: '#17130f',
					selectionBackground: '#6b5430'
				}
			});
			term = t;
			// Until the shell is wired in, unmounting only has the terminal to dispose.
			cleanup = () => {
				t.dispose();
				term = undefined;
			};
			const fit = new FitAddon();
			t.loadAddon(fit);
			t.open(host);
			fit.fit();
			t.write(`\x1b[38;5;179m${title}\x1b[0m\r\nYou are on the cluster's bastion. kubectl is ready.\r\n\r\n`);

			let pty;
			try {
				pty = await openShell(t.cols, t.rows);
			} catch (e) {
				t.write(`\r\nThe line went dead: ${e instanceof Error ? e.message : String(e)}\r\n`);
				return;
			}
			if (disposed) {
				// Unmounted while the shell was opening: the cleanup already ran.
				void pty.close();
				return;
			}
			const shell = pty;
			const reader = shell.output.getReader();
			void (async () => {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					t.write(value);
				}
				t.write('\r\n\x1b[38;5;137m[the line went dead]\x1b[0m\r\n');
			})().catch(() => {});

			const input = t.onData((data) => {
				for (const key of parseKeys(data)) {
					const sound = soundForKey(key);
					if (sound) getSoundscape().keystroke(sound);
				}
				void shell.write(data);
			});
			const observer = new ResizeObserver(() => {
				fit.fit();
				shell.resize(t.cols, t.rows);
			});
			observer.observe(host);
			t.focus();
			cleanup = () => {
				observer.disconnect();
				input.dispose();
				void reader.cancel().catch(() => {});
				void shell.close().catch(() => {});
				t.dispose();
				term = undefined;
			};
		})();

		return () => {
			disposed = true;
			cleanup();
		};
	});
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div bind:this={host} class="terminal-host h-full w-full" aria-label="Case terminal" onclick={() => term?.focus()}></div>

<style>
	.terminal-host {
		background-color: var(--color-screen);
	}
	.terminal-host :global(.xterm) {
		height: 100%;
	}
	.terminal-host :global(.xterm-viewport) {
		background-color: transparent !important;
	}
</style>
