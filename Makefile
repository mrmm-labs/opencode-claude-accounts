.PHONY: graph hooks build test test-models lint fix format clean intercept intercept-all intercept-update validate-oauth validate-oauth-dry

build:
	pnpm run build

test:
	pnpm test

test-models:
	pnpm run test:models

lint:
	pnpm run lint

fix:
	pnpm run lint:fix

format:
	pnpm run format

clean:
	rm -rf dist

intercept:
	pnpm run intercept

intercept-all:
	pnpm run intercept:all

intercept-update:
	pnpm run intercept:update

validate-oauth: build  ## Run live OAuth refresh (rotates token, writes back)
	pnpm run validate:oauth

validate-oauth-dry: build  ## Dry-run OAuth refresh (no network request)
	pnpm run validate:oauth -- --dry-run

graph:  ## Refresh the knowledge graph (graphify-out/)
	pnpm run graph

hooks:  ## Refresh the graph after every merge
	git config core.hooksPath .githooks

all: lint build test
