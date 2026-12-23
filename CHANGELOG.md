# Changelog

## [0.9.0](https://github.com/jgnagy/bb-plugin-madmax/compare/v0.8.1...v0.9.0) (2026-12-23)


### Features

* attach screenshots and files to polecat_report messages ([aeb957c](https://github.com/jgnagy/bb-plugin-madmax/commit/aeb957c13b78c21d9428409d60294f9f9891111a))


### Bug Fixes

* bound and harden report attachment delivery ([997f6f1](https://github.com/jgnagy/bb-plugin-madmax/commit/997f6f1ace4ba892ab65935ff268edb3bc80e2cf))
* enforce attachment caps and filenames at delivery time ([ddca271](https://github.com/jgnagy/bb-plugin-madmax/commit/ddca2715388e3c078ad53399c859007bd996babe))
* re-enforce attachment rules at delivery time ([a69efc9](https://github.com/jgnagy/bb-plugin-madmax/commit/a69efc99953af806a2d7ce5308d2f7d13f6ccb0c))

## [0.8.1](https://github.com/jgnagy/bb-plugin-madmax/compare/v0.8.0...v0.8.1) (2026-12-07)


### Bug Fixes

* classify heartbeat failures before alerting; drop stale lifecycle alerts ([ff093fe](https://github.com/jgnagy/bb-plugin-madmax/commit/ff093fe13ec9a509501dba6a36b73e604aa78e09))
* classify heartbeat failures before alerting; drop stale lifecycle alerts ([0091fff](https://github.com/jgnagy/bb-plugin-madmax/commit/0091fff4145455987949fa77f4720e65b210fedc))
* make the reviewer persona example stack-aware ([f8d2657](https://github.com/jgnagy/bb-plugin-madmax/commit/f8d2657e739d8c82dc9acdb20a366036c00b74ba))
* make the reviewer persona example stack-aware ([c00c46b](https://github.com/jgnagy/bb-plugin-madmax/commit/c00c46bb645b8adf052390155f04ac2e27f728a9))

## [0.8.0](https://github.com/jgnagy/bb-plugin-madmax/compare/bb-plugin-madmax-v0.7.0...bb-plugin-madmax-v0.8.0) (2026-12-07)


### Features

* adoption — bring existing threads and outside PRs into the town ([60c73c9](https://github.com/jgnagy/bb-plugin-madmax/commit/60c73c979b77f46911a4f5b5756f5e6c1386adf0))
* conversational rig onboarding — town_create_rig ([6f7b9b2](https://github.com/jgnagy/bb-plugin-madmax/commit/6f7b9b2391a42b67fe90bee8b484fb0e45fe05d1))
* custom mayor glyph; bb.branding.icon uses it ([05678ea](https://github.com/jgnagy/bb-plugin-madmax/commit/05678eaefac9bd454a75d8fc453e7756b2e2caad))
* expose town folder path in status + bb madmax town command ([de148fe](https://github.com/jgnagy/bb-plugin-madmax/commit/de148fe0c85a81d40743f9c8ed06375ff588e3b8))
* expose town folder path in status and add bb madmax town command ([e333c6d](https://github.com/jgnagy/bb-plugin-madmax/commit/e333c6d36929c21d61093580fae61783225cae95))
* first-run onboarding — the town asks where it should live ([b2314c2](https://github.com/jgnagy/bb-plugin-madmax/commit/b2314c29adf60a3af3193a62b77a78f044b58983))
* folder browser for the new-town path field ([8347a28](https://github.com/jgnagy/bb-plugin-madmax/commit/8347a283dd72365cb577706cb46899373ec88df3))
* patrol roles (Buzzard, Imperator), clean artifacts, CI ([5b2a3e2](https://github.com/jgnagy/bb-plugin-madmax/commit/5b2a3e2eb37b557742601d9d9408264a061ca5f4))
* per-rig forges, polecat self-review, merged-PR close-out, town-local skills ([01bd1d8](https://github.com/jgnagy/bb-plugin-madmax/commit/01bd1d8c2270bccada9f0effc319976bf5b1d731))
* Phase 1 — the town core ([63e691a](https://github.com/jgnagy/bb-plugin-madmax/commit/63e691a80cfa71d1f7501d32c4df044a827fbf5a))
* Phase 2 — the Beads ledger layer ([e800fc9](https://github.com/jgnagy/bb-plugin-madmax/commit/e800fc90a3f9fc73ef8256f22e2ffe99631c08e5))
* Phase 3 — the Town Hall ([1f225ea](https://github.com/jgnagy/bb-plugin-madmax/commit/1f225eaee73c1f1702b7d1236d84ddea3c9d2413))
* Phase 4 — the refinery: verify, review, land ([bfea1e4](https://github.com/jgnagy/bb-plugin-madmax/commit/bfea1e40dc66965b216b740c00dacb0e993292bd))
* PR authorization, adversarial reviews, PR review tasks, STE briefs ([4bdc76e](https://github.com/jgnagy/bb-plugin-madmax/commit/4bdc76e257f67cc0e2abfa7ddfc59f104f775569))
* slinging without a bead now files one automatically ([bb31f3b](https://github.com/jgnagy/bb-plugin-madmax/commit/bb31f3be61af93b0ea686aed1689bd7eb654e6ac))
* the Mayor runs directly in the town checkout ([5dba6bf](https://github.com/jgnagy/bb-plugin-madmax/commit/5dba6bf997ceb21e603349671fdd7615b95d8510))
* the Mayor stays responsive — no blocking in the owner's interface ([cbfa626](https://github.com/jgnagy/bb-plugin-madmax/commit/cbfa626d1758437d5fbb3ee9aefa5b49fd847002))
* the town task board — pipeline and by-convoy kanban in Town Hall ([82160fe](https://github.com/jgnagy/bb-plugin-madmax/commit/82160fedc0e14e3a568da2a5e4c9825cb44b91b4))
* town_review reuses a fresh verdict instead of re-reviewing ([9a9e3b7](https://github.com/jgnagy/bb-plugin-madmax/commit/9a9e3b7d65a8a512b528919e92cb3baf1f9171be))


### Bug Fixes

* archive the duplicate Mayor instead of leaving it to revive ([ab67c11](https://github.com/jgnagy/bb-plugin-madmax/commit/ab67c11b6b4bd27ea7dafae01227aff841a5113a))
* archive the duplicate Mayor instead of leaving it to revive ([5da057f](https://github.com/jgnagy/bb-plugin-madmax/commit/5da057f47c6d6a78e90f7487556771f1abfa70b5))
* createTown bootstraps the town folder before registering it ([c58a3f8](https://github.com/jgnagy/bb-plugin-madmax/commit/c58a3f8ef961de31f099b98bde4e7552dccb100e))
* keep plugin migrations append-only so existing towns upgrade ([5ee8069](https://github.com/jgnagy/bb-plugin-madmax/commit/5ee8069e8274d6c80738cf8f084e2ced8eec20f1))
* only respawn the Mayor when there is no live one ([a330f17](https://github.com/jgnagy/bb-plugin-madmax/commit/a330f1782080a3ebb636eda787f6929b28fc4042))
* only respawn the Mayor when there is no live one ([2950f40](https://github.com/jgnagy/bb-plugin-madmax/commit/2950f40e0d4410af9dc4c5cda96299066f1d5ba1))
* polecats spawned without an explicit title stored none ([5134196](https://github.com/jgnagy/bb-plugin-madmax/commit/513419646455cc843a83cdfb1a1eac3d4faeacf1))
* stop duplicate Mayor spawns on plugin reload; never adopt a failed Mayor ([#7](https://github.com/jgnagy/bb-plugin-madmax/issues/7)) ([f3907ae](https://github.com/jgnagy/bb-plugin-madmax/commit/f3907ae09a5e473ca4b601d496276e2e596b7cd0))
