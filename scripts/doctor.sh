#!/usr/bin/env bash
# Checks the toolchain and says what to fix. Exits non-zero if a required tool is missing.
set -u

failed=0
ok() { printf '  ok       %-12s %s\n' "$1" "$2"; }
bad() { printf '  MISSING  %-12s %s\n' "$1" "$2"; failed=1; }
warn() { printf '  warning  %-12s %s\n' "$1" "$2"; }

echo "Toolchain"
if command -v rustup >/dev/null 2>&1; then
  ok rustup "$(rustup --version 2>/dev/null | head -1)"
else
  bad rustup "install it from https://rustup.rs"
fi

cargo_path="$(command -v cargo || true)"
case "$cargo_path" in
  "$HOME"/.cargo/*) ok cargo "$cargo_path" ;;
  "") bad cargo "not found; install rustup" ;;
  *) bad cargo "$cargo_path is not rustup's cargo; put ~/.cargo/bin first on PATH or remove the system Rust" ;;
esac

# The apps are arm64 Linux programs, linked with the toolchain's own rust-lld (no C toolchain).
target=aarch64-unknown-linux-musl
if rustup target list --installed 2>/dev/null | grep -qx "$target"; then
  ok target "$target"
else
  bad target "run: rustup target add $target (rust-toolchain.toml does this on the next cargo run)"
fi

# The machine tooling (vm/) is TypeScript Node runs as is: Node 24 or newer.
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]')"
  if [ "$major" -ge 24 ]; then ok node "$(node --version)"; else bad node "$(node --version) is too old; vm/ needs Node 24+"; fi
else
  bad node "not found; vm/ needs Node 24+ (https://nodejs.org, or mise/nvm)"
fi
if command -v bun >/dev/null 2>&1; then ok bun "$(bun --version)"; else bad bun "install from https://bun.sh"; fi

echo "End-to-end tests (optional)"
if [ -n "${PLAYWRIGHT_CHROMIUM_PATH:-}" ] && [ -x "$PLAYWRIGHT_CHROMIUM_PATH" ]; then
  ok chromium "$PLAYWRIGHT_CHROMIUM_PATH"
elif ls -d "$HOME"/.cache/ms-playwright/chromium* "$HOME"/Library/Caches/ms-playwright/chromium* 2>/dev/null | grep -q .; then
  ok chromium "found in Playwright's cache"
else
  warn chromium "not found; run: cd frontend && bunx playwright install chromium"
fi

if [ "$failed" -eq 0 ]; then echo "All required tools are in place."; else echo "Fix the MISSING items above."; fi
exit "$failed"
