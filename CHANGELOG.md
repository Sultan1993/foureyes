# Changelog

## [1.4.7](https://github.com/Sultan1993/foureyes/compare/v1.4.6...v1.4.7) (2026-12-09)


### Features

* **critic:** codex-critic.sh sends the prompt over stdin; review modes untrusted ([b45a865](https://github.com/Sultan1993/foureyes/commit/b45a865944ee08519902ad53f1c9b5c8b93bad31))
* **review:** a failure nothing real can trigger is not a finding ([ea3e6fe](https://github.com/Sultan1993/foureyes/commit/ea3e6fe83be414eb77b808797d2a051e55727286))
* **review:** agents: PRIOR, reintroduced, inline POOL ([cb6d328](https://github.com/Sultan1993/foureyes/commit/cb6d328f084c9eaefee775372959b462456a2ee7))
* **review:** Minor findings only in a branch's first two reviews ([12a06bc](https://github.com/Sultan1993/foureyes/commit/12a06bcb2f2970179fe0833ecf06d3087ece30d6))
* **review:** review-run.mjs runs reviews, marking, refutation and report ([f739ce2](https://github.com/Sultan1993/foureyes/commit/f739ce2749d1136d51c6858cb0d5af7d8db36075))
* **review:** review-synth: prior kind, reintroduction, keys, renderRun ([138039f](https://github.com/Sultan1993/foureyes/commit/138039f0dda2e6dffa529dbb47327230034e7142))
* **review:** SKILL.md steps 3-6 become one runner call ([6dc3cc6](https://github.com/Sultan1993/foureyes/commit/6dc3cc6cbd72167418c1eaa1999b6c64cc3e82ca))
* **stats:** pipeline-stats reports kind prior ([44d6ff8](https://github.com/Sultan1993/foureyes/commit/44d6ff80d7de5cd59db6b616529329b36f28a277))


### Bug Fixes

* **review:** Sol round 1: process cleanup, input checks, parser, prior fields, labels, docs, redaction ([aefedef](https://github.com/Sultan1993/foureyes/commit/aefedefc4c9e97d07506cc2f60ab168784139569))
* **review:** Sol round 2: physical path trust key, decoded-token redaction, prior schema, refuter git, stats row ([bbd7c0c](https://github.com/Sultan1993/foureyes/commit/bbd7c0c0d1346c0243ce0ec95701b8a739b201c7))


### Documentation

* **review:** README, docs page and acceptance notes for the runner ([a541224](https://github.com/Sultan1993/foureyes/commit/a5412249abfa94d09327c1417d83b7fdc60692b3))
* **review:** review runner spec, approaches and critique log ([c952398](https://github.com/Sultan1993/foureyes/commit/c9523987fa533cd062191e18a37693b748c8315d))


### Miscellaneous Chores

* **review:** runner build progress ([9c45c3a](https://github.com/Sultan1993/foureyes/commit/9c45c3a7e1cbc4edcf40135e02b2e29884d9d990))
* **review:** runner build: all tasks complete ([b6ff866](https://github.com/Sultan1993/foureyes/commit/b6ff866fea2f9364184e8dbdf20139a1250f52c8))


### Tests

* **review:** runner smoke record: nested, isolated, read-only calls on both hosts ([640204f](https://github.com/Sultan1993/foureyes/commit/640204f5a0a24f4c76fada5a699784e94ad14f96))

## [1.4.6](https://github.com/Sultan1993/foureyes/compare/v1.4.5...v1.4.6) (2026-12-09)


### Features

* **investigate:** a refutation is checked against the code, never taken on argument ([9b5277e](https://github.com/Sultan1993/foureyes/commit/9b5277e3a986546379cadc58bab60b40be1fb1f7))
* **investigate:** blind proposers first, scouts only in round 2, appealable kills ([52046ac](https://github.com/Sultan1993/foureyes/commit/52046acbc0e777cbe116954cefb5abe484db20a6))
* **investigate:** full context in, predictions confirm causes, outcomes, harder round two ([0abc5d4](https://github.com/Sultan1993/foureyes/commit/0abc5d45e5cea34dcca1be7559ea93b4d13b1336))
* **investigate:** Opus coordinator, Fable + Astra at medium, six scouts with telemetry ([99ca3e6](https://github.com/Sultan1993/foureyes/commit/99ca3e64f892dd705e4f120264d8366f4c679a9a))
* **review:** materiality bar for Critical and Important ([0c1d62b](https://github.com/Sultan1993/foureyes/commit/0c1d62b279993bbf65ed13e14a2886f097cd61c3))
* **review:** refutations need a fact, refuted findings stay visible, intent in, records for the ledger ([8ab449f](https://github.com/Sultan1993/foureyes/commit/8ab449f3aa5ac77ec03ddb6f2265a0b307d25446))


### Bug Fixes

* **skills:** use the running plugin's own files, not the newest cached copy ([43b4c72](https://github.com/Sultan1993/foureyes/commit/43b4c726decbb974c76847c4ba29942af6eec58b))

## [1.4.5](https://github.com/Sultan1993/foureyes/compare/v1.4.4...v1.4.5) (2026-12-09)


### Features

* **review:** Fable + Astra at medium, both models mark duplicates, lower severity counts ([0fbd5bb](https://github.com/Sultan1993/foureyes/commit/0fbd5bba81f29ee6093b189a6e524ff3e8474f73))


### Miscellaneous Chores

* undo the 1.5.0 release, ship the review change as 1.4.5 ([b3b57a1](https://github.com/Sultan1993/foureyes/commit/b3b57a19461de90cc7367ca3aa5c83fca93502a6))

## [1.4.4](https://github.com/Sultan1993/foureyes/compare/v1.4.3...v1.4.4) (2026-11-25)


### Bug Fixes

* **critic:** move Sol to gpt-6.2-sol and Claude's frontier roles to Fable ([b76b2ae](https://github.com/Sultan1993/foureyes/commit/b76b2ae4bc09588f72d081476930e53755439b40))

## [1.4.3](https://github.com/Sultan1993/foureyes/compare/v1.4.2...v1.4.3) (2026-11-14)


### Bug Fixes

* **build:** date the xhigh measurement behind the effort pin ([d275700](https://github.com/Sultan1993/foureyes/commit/d275700f6e91c62a0f50341fcc74dfa10e6558c0))

## [1.4.2](https://github.com/Sultan1993/foureyes/compare/v1.4.1...v1.4.2) (2026-11-09)


### Bug Fixes

* **critic:** follow the user's docs lookup order before Context7 ([d976e47](https://github.com/Sultan1993/foureyes/commit/d976e4762d867517749ec9f80def3bc92fc76e32))

## [1.4.1](https://github.com/Sultan1993/foureyes/compare/v1.4.0...v1.4.1) (2026-09-29)


### Bug Fixes

* **critic:** upgrade Sol to gpt-6.1-sol at high effort ([3424acc](https://github.com/Sultan1993/foureyes/commit/3424acc1bd82413bda2aa695e025e5f3f56f6b8f))

## [1.4.0](https://github.com/Sultan1993/foureyes/compare/v1.3.0...v1.4.0) (2026-09-25)


### Features

* **critic:** Sol runs at high effort; the name Sol is permanent ([3d28636](https://github.com/Sultan1993/foureyes/commit/3d286368dc19173685f64aa5697e08c5e3dc1f50))

## [1.3.0](https://github.com/Sultan1993/foureyes/compare/v1.2.0...v1.3.0) (2026-09-24)


### Features

* **critic:** move Codex to gpt-6-sol ([dd6d851](https://github.com/Sultan1993/foureyes/commit/dd6d851a12299d7fdefa36538582692dc7f97e03))
* **critic:** remove the fast service tier ([91b3c52](https://github.com/Sultan1993/foureyes/commit/91b3c522927e81d794cc1612faa877d24e4e3255))
* **critic:** rename the critic Astra → Sol ([5dd2528](https://github.com/Sultan1993/foureyes/commit/5dd2528d0c66e5773fe83994a7658a7ea6e5abe5))
* **critic:** run Astra at medium effort by default ([2960037](https://github.com/Sultan1993/foureyes/commit/2960037c4aee377822f43fa1c36d72b15fdd3e5b))

## [1.2.0](https://github.com/Sultan1993/foureyes/compare/v1.1.1...v1.2.0) (2026-09-23)


### Features

* **agents:** implementers, reviewer and code critic work from the spec ([809c87a](https://github.com/Sultan1993/foureyes/commit/809c87aec16bdf82b6d8161a32e3497c26ca7df0))
* **agents:** implementers, reviewer and code critic work from the spec: Astra fixes ([ab37155](https://github.com/Sultan1993/foureyes/commit/ab371550d38237b9fa611db15baca52268d3ed47))
* **brainstorm:** one document seam; delete the plan draft, critique and parts protocol ([a0cbeae](https://github.com/Sultan1993/foureyes/commit/a0cbeaef713106e9e0db1590487b2217b8db0f7a))
* **brainstorm:** one document seam: review fixes ([102fda1](https://github.com/Sultan1993/foureyes/commit/102fda177200673fe306ed4951ba64bbe2c2ff3b))
* **build:** execute the spec; forward contracts, stop on has-steps ([c8dbe5f](https://github.com/Sultan1993/foureyes/commit/c8dbe5f4e1bd45779ee2c166a1da26b711c53667))
* **critic:** spec critic absorbs task checks; delete the plan critic ([9a564f0](https://github.com/Sultan1993/foureyes/commit/9a564f0cef2f185d619adb599170df73e339bd96))
* **drafter:** the spec owns its tasks; no Steps, no plan assignment ([3dc4f9e](https://github.com/Sultan1993/foureyes/commit/3dc4f9ef2243c80aa3a8f545931f614736e0e9ff))
* **plan-viz:** has-steps check; drop the splicer and the Steps card ([0b1aa0d](https://github.com/Sultan1993/foureyes/commit/0b1aa0d3a6447794386a2335fdcd8e7c0e8192ba))
* **plan-viz:** has-steps check; drop the splicer and the Steps card: review fixes ([01676c9](https://github.com/Sultan1993/foureyes/commit/01676c988c91a1e23f46abaf49d86099db1bfc9e))
* **stats:** scan specs and legacy plans; drop the plan critic from the ledger and skills ([aaec918](https://github.com/Sultan1993/foureyes/commit/aaec918e851b1d4b8d81cba3bc97a730e1a901a4))

## [1.1.1](https://github.com/Sultan1993/foureyes/compare/v1.1.0...v1.1.1) (2026-09-21)


### Bug Fixes

* **critic:** run Astra at the normal service tier by default; effort stays high ([38a1ffb](https://github.com/Sultan1993/foureyes/commit/38a1ffb70464b02e1ab1a8a7bede7fb69849c20d))

## [1.1.0](https://github.com/Sultan1993/foureyes/compare/v1.0.3...v1.1.0) (2026-09-06)


### Features

* **critic:** move Codex to gpt-6-astra and rename the critic Sol → Astra ([3da3148](https://github.com/Sultan1993/foureyes/commit/3da314839377930096e12ea376bb74ca673d2dae))

## [1.0.3](https://github.com/Sultan1993/foureyes/compare/v1.0.2...v1.0.3) (2026-09-05)


### Bug Fixes

* **skills:** retry transient agent failures three times before degrading, never ask ([a279c30](https://github.com/Sultan1993/foureyes/commit/a279c30d4987ea01f36c72e8ab7d3820d3dad7a8))

## [1.0.2](https://github.com/Sultan1993/foureyes/compare/v1.0.1...v1.0.2) (2026-08-23)


### Bug Fixes

* **brainstorm:** decide the mode before the report so --continue never stalls ([b3cf13f](https://github.com/Sultan1993/foureyes/commit/b3cf13f2063d9625d6bda8cc3c21c0ee0bb586e4))

## [1.0.1](https://github.com/Sultan1993/foureyes/compare/v1.0.0...v1.0.1) (2026-08-16)


### Bug Fixes

* **implementer:** bound the change inside a file, not just across files ([2a30fe2](https://github.com/Sultan1993/foureyes/commit/2a30fe2d46d870803fe341bb4cb61bbc36e2cbe3))

## Changelog

All notable changes to foureyes are documented here. This file is maintained by
release-please from conventional commits.
