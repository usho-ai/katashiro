# Changelog

## [0.3.0](https://github.com/usho-ai/katashiro/compare/v0.2.0...v0.3.0) (2026-12-12)


### Features

* **core,cli:** add JSON declaration index and skeleton source anchors ([#6](https://github.com/usho-ai/katashiro/issues/6)) ([8d75ec1](https://github.com/usho-ai/katashiro/commit/8d75ec1c032ed397ff9a5217c83bb860a6910295))

## [0.2.0](https://github.com/usho-ai/katashiro/compare/v0.1.1...v0.2.0) (2026-12-12)


### Features

* **core,cli:** support --emit skeleton --scope exports ([#4](https://github.com/usho-ai/katashiro/issues/4)) ([cb1dcb7](https://github.com/usho-ai/katashiro/commit/cb1dcb790ec3dcade0c46a664f689910ffa6b117))

## [0.1.1](https://github.com/usho-ai/katashiro/compare/v0.1.0...v0.1.1) (2026-12-12)


### Bug Fixes

* **core:** strip expression arrow bodies, surface parse errors, use .ts for skeleton split, and update README ([#2](https://github.com/usho-ai/katashiro/issues/2)) ([13ee039](https://github.com/usho-ai/katashiro/commit/13ee03957a862840759f40368f0185f3c2bba5ec))

## 0.1.0 (2026-12-11)


### Features

* add --scope used, --emit skeleton, collectUsage, and fix no-tsconfig rootDir ([07cb4b4](https://github.com/usho-ai/katashiro/commit/07cb4b4712991dc6e7c128438d3054bf7f560a06))
* add @org/add package, @org/cli app, and org rename task ([5b46eb8](https://github.com/usho-ai/katashiro/commit/5b46eb886463181d8e9cf7a8ac0bfb84976cb595))
* **cli:** publish CLI as @katashiro/cli and revert yatano rename ([0e4b97d](https://github.com/usho-ai/katashiro/commit/0e4b97d125a834b8fa46044323e9d6087a5f6802))
* **cli:** rename packages to katashiro and configure publishable CLI bin ([1a77685](https://github.com/usho-ai/katashiro/commit/1a7768584ec1a46f8c9be84e2e0a85e8469178e6))
* extract @org/root-workspace package and integrate upward workspace discovery ([6bee1c7](https://github.com/usho-ai/katashiro/commit/6bee1c77b42a81959fa5c31ab3d7e258ddc7b760))
* implement @org/core signature extraction library and signatures CLI ([a2e71d3](https://github.com/usho-ai/katashiro/commit/a2e71d317fbe37347fc2749c50bcf459a00f6714))


### Bug Fixes

* exclude nested tsconfig-only dirs under matched workspace packages ([3b04cb6](https://github.com/usho-ai/katashiro/commit/3b04cb67bfa9387ed7048b47adf84abda208873c))
* only suppress tsconfig-only dirs under matched manifest members ([ac45881](https://github.com/usho-ai/katashiro/commit/ac45881e12c544b8cf1a65834b0722226f9aa347))
* prevent out-of-root dts writes and address review findings ([dbbb4f7](https://github.com/usho-ai/katashiro/commit/dbbb4f7c3e3bbde3e4cffe395f85854a68c6101a))


### Refactoring

* **cli:** migrate @org/cli from citty to hacksh ([39dab71](https://github.com/usho-ai/katashiro/commit/39dab7104fe2bace05e785060d8e3f041c9b962e))
* rename project packages from katashiro to yatano ([cf1e891](https://github.com/usho-ai/katashiro/commit/cf1e8911f542e642eb2cdb8fcdcff8c7e93d5610))
* rename to @org/find-workspace-root and fix review findings ([d4f1df7](https://github.com/usho-ai/katashiro/commit/d4f1df75e8668f0008ccde7062984a557974683c))


### CI/CD

* **release:** add release-please workflow and npm provenance metadata ([1ee9edc](https://github.com/usho-ai/katashiro/commit/1ee9edc2cd944946cc3aedfe6c1f2af3cb7512a2))


### Miscellaneous

* add knip check and remove unused vite devDependencies ([c628c66](https://github.com/usho-ai/katashiro/commit/c628c66f8148505a9a0769190c42ebef52589aff))
* boilerplate pnpm and vite-plus monorepo ([3ae0ce4](https://github.com/usho-ai/katashiro/commit/3ae0ce4e058c8ce2c71bae5205fb8eb740dad5bb))
