# Everyday tasks. `make` lists them; `make ci` runs what the GitHub workflow runs.

SHELL := /bin/bash
.DEFAULT_GOAL := help

# rustup's tools must win over any system Rust (which lacks the aarch64-musl target).
export PATH := $(HOME)/.cargo/bin:$(PATH)

# Template container apps and the case registry: Linux arm64 binaries, the cases' images.
APPS := apps/Cargo.toml

.PHONY: help setup doctor apps vm vm-check vm-test registry fmt lint test check build dev e2e preview-worker deploy ci clean

help: ## Show this help
	@grep -hE '^[a-zA-Z0-9_-]+:.*## ' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  \033[33m%-14s\033[0m %s\n", $$1, $$2}'

setup: vm/node_modules ## Install the frontend and machine tooling dependencies
	cd frontend && bun install
	@echo "For the browser tests also run: cd frontend && bunx playwright install chromium"

doctor: ## Check the toolchain and say what to fix
	@./scripts/doctor.sh

apps: ## Build the template apps and the case registry as arm64 Linux binaries
	cd apps && cargo build --release --target aarch64-unknown-linux-musl

# The cases' machine: k3s in unkernel (docs/vm.md). Needs Node 24.
vm/node_modules: vm/package.json vm/package-lock.json
	cd vm && npm ci
	@touch $@

vm: apps vm/node_modules ## Build every case's cluster into the local registry (skips unchanged ones; FORCE=1); VM_SCENARIO=path for one, VM_JOBS=n machines at once
	cd vm && $(if $(VM_SCENARIO),SCENARIO=$(abspath $(VM_SCENARIO))) $(if $(VM_JOBS),VM_JOBS=$(VM_JOBS)) node build.ts

vm-check: vm/node_modules ## Play every case's solution and alternates on its restored cluster (skips ones already passed; FORCE=1); VM_SCENARIO=path for one, VM_JOBS=n machines at once
	cd vm && $(if $(VM_SCENARIO),SCENARIO=$(abspath $(VM_SCENARIO))) $(if $(VM_JOBS),VM_JOBS=$(VM_JOBS)) node check.ts

vm-test: vm/node_modules ## Type-check and unit-test the machine tooling and the judge
	cd vm && npm run typecheck && npm test

registry: vm ## Build the local registry into frontend/static/registry (same as `make vm`)

fmt: ## Format the Rust code
	cargo fmt --all --manifest-path $(APPS)

lint: ## Check formatting and run clippy with warnings as errors
	cargo fmt --all --manifest-path $(APPS) --check
	cargo clippy --manifest-path $(APPS) --all-targets -- -D warnings

test: vm-test ## Run the app, machine tooling and frontend unit tests
	cargo test --manifest-path $(APPS)
	cd frontend && bun run test

check: ## Type-check the frontend
	cd frontend && bun run check

build: registry ## Production build of the frontend
	cd frontend && bun run build

dev: registry ## Start the dev server
	cd frontend && bun run dev

e2e: registry ## Play the game in Chromium (Playwright), the build served by wrangler dev as deployed
	cd frontend && bun run test:e2e

preview-worker: build ## Serve the production build with its Worker script (wrangler dev), as deployed
	cd frontend && bunx wrangler dev

deploy: build ## Deploy the build to the Cloudflare Worker (CI does this on main)
	cd frontend && bunx wrangler deploy

ci: lint test check vm-check build e2e ## Everything CI runs

clean: ## Remove build outputs
	cargo clean --manifest-path $(APPS)
	rm -rf frontend/static/registry frontend/build frontend/.svelte-kit frontend/test-results
