# Changelog

## [1.7.4](https://github.com/Sultan1993/foureyes/compare/v1.7.3...v1.7.4) (2026-12-19)


### Features

* build gives a blocked writer the files its spec forgot ([#36](https://github.com/Sultan1993/foureyes/issues/36)) ([138bc93](https://github.com/Sultan1993/foureyes/commit/138bc93158b92c8f294c3c21950fe73915c4a4b5))

## [1.7.3](https://github.com/Sultan1993/foureyes/compare/v1.7.2...v1.7.3) (2026-12-19)


### Bug Fixes

* build matches review criteria by number; specs list every file a task breaks ([#34](https://github.com/Sultan1993/foureyes/issues/34)) ([f446a62](https://github.com/Sultan1993/foureyes/commit/f446a62e8ad25684b86315735545589f52fcc4b8))

## [1.7.2](https://github.com/Sultan1993/foureyes/compare/v1.7.1...v1.7.2) (2026-12-15)


### Bug Fixes

* build stops rejecting good task reviews; narrow and frontier roles move to Opus ([#32](https://github.com/Sultan1993/foureyes/issues/32)) ([f47d71b](https://github.com/Sultan1993/foureyes/commit/f47d71b6f955c9bc05b09ccacacae36b9d7e0708))

## [1.7.1](https://github.com/Sultan1993/foureyes/compare/v1.7.0...v1.7.1) (2026-12-15)


### Features

* build leaves a clean commit history; progress lines name the model ([#30](https://github.com/Sultan1993/foureyes/issues/30)) ([44c3e45](https://github.com/Sultan1993/foureyes/commit/44c3e45bd830cb3032622e086ae4f20b0e3fd342))

## [1.7.0](https://github.com/Sultan1993/foureyes/compare/v1.6.0...v1.7.0) (2026-12-15)


### Features

* build, review and investigate show what they are doing while they run ([#27](https://github.com/Sultan1993/foureyes/issues/27)) ([9895d10](https://github.com/Sultan1993/foureyes/commit/9895d10b63364ba3f0b0ed6ab9d5ea0a31ff2aca))

## [1.6.0](https://github.com/Sultan1993/foureyes/compare/v1.5.0...v1.6.0) (2026-12-12)


### Features

* Codex critics and reviewers run on gpt-6.3-astra ([#24](https://github.com/Sultan1993/foureyes/issues/24)) ([ad5263b](https://github.com/Sultan1993/foureyes/commit/ad5263b82e3f21d5f750a0de59090ad17ae824ef))

## [1.5.0](https://github.com/Sultan1993/foureyes/compare/v1.4.8...v1.5.0) (2026-12-11)


### Features

* **build:** implementers run their own task's Verify; foureyes names no machine ([#23](https://github.com/Sultan1993/foureyes/issues/23)) ([8a1d3cc](https://github.com/Sultan1993/foureyes/commit/8a1d3cc414a1f54e13ad5e44a9edeb30b7e22f2d))
* **review:** a latent defect is reported as Minor, never deleted ([#20](https://github.com/Sultan1993/foureyes/issues/20)) ([8ed4afa](https://github.com/Sultan1993/foureyes/commit/8ed4afaa4af066dc4135bfc1af8e71119dbc966f))


### Bug Fixes

* **build:** checks obey the user's Bash hooks and never run in POSIX sh ([#21](https://github.com/Sultan1993/foureyes/issues/21)) ([13024fa](https://github.com/Sultan1993/foureyes/commit/13024faa49b9ad751f3d5b9c2c572d5207a469f2))

## [1.4.8](https://github.com/Sultan1993/foureyes/compare/v1.4.7...v1.4.8) (2026-12-10)


### Features

* **build:** Agents for runner mode ([436e364](https://github.com/Sultan1993/foureyes/commit/436e364400c405930211a8fce070ba55a95d97ba))
* **build:** build-exec.mjs: execution-phase logic ([f3c7875](https://github.com/Sultan1993/foureyes/commit/f3c7875f1bfe9c949775a2db20090a7b2aa5dc7b))
* **build:** build-exec.mjs: execution-phase logic: review fixes ([ef13218](https://github.com/Sultan1993/foureyes/commit/ef1321831919301edae800a147f5cf21fbe35db3))
* **build:** build-plan.mjs: spec-phase logic ([f565611](https://github.com/Sultan1993/foureyes/commit/f56561178765643128951635206310bd81817fb5))
* **build:** CLI: run, resume, wait, crash recovery ([ec8af58](https://github.com/Sultan1993/foureyes/commit/ec8af58a26a27f39a16fca7cd20dd7912e1d60f7))
* **build:** CLI: run, resume, wait, crash recovery: review fixes ([bb33cb7](https://github.com/Sultan1993/foureyes/commit/bb33cb700e9a111050a7bc59e17db3e972587ccd))
* **build:** code critic gets severity definitions and the review's materiality bar ([25e78f0](https://github.com/Sultan1993/foureyes/commit/25e78f034f93b43db9f5dba50ffe00c8f26eddcf))
* **build:** Core: state, workspace, calls, git, recovery ([e32b057](https://github.com/Sultan1993/foureyes/commit/e32b057bf1a5a22ef20ae8d272c5a2772375fabb))
* **build:** Core: state, workspace, calls, git, recovery: review fixes ([d190f41](https://github.com/Sultan1993/foureyes/commit/d190f418efd72960ee9be887ba765bd0cee8ca10))
* **build:** Fable at medium everywhere, Codex as Astra at medium ([7b1f15b](https://github.com/Sultan1993/foureyes/commit/7b1f15b0d669414ed3182eda02d6919928ce2459))
* **build:** Live-gate script and fixture brief ([d5cfafd](https://github.com/Sultan1993/foureyes/commit/d5cfafd2dd89721829f9325209aaeb851f082f7e))
* **build:** One scheduler: file-aware waves ([32aa408](https://github.com/Sultan1993/foureyes/commit/32aa40814e129ade614ce3bf6d4f9d3e2d147cfa))
* **build:** One scheduler: file-aware waves: review fixes ([5b4163a](https://github.com/Sultan1993/foureyes/commit/5b4163a1d93f53b45ad1cea2f4c1d7bacb2ef8c3))
* **build:** pipeline-stats: cost from a transcript folder ([98c0e32](https://github.com/Sultan1993/foureyes/commit/98c0e32e368ec783b23fd8954a8e121341b091bf))
* **build:** pipeline-stats: cost from a transcript folder: review fixes ([2bc0b65](https://github.com/Sultan1993/foureyes/commit/2bc0b65d4e20db5140d652e07986fb014ede063a))
* **build:** README and docs page ([3edac61](https://github.com/Sultan1993/foureyes/commit/3edac61ff2898a3d9fb83053e449e834194ed058))
* **build:** README and docs page: CLI corrections ([dabf4b9](https://github.com/Sultan1993/foureyes/commit/dabf4b918546f541440ff29dddea4eca4890b574))
* **build:** README and docs page: review fixes ([b57c458](https://github.com/Sultan1993/foureyes/commit/b57c458a0ea2a7c263920158ae3b9894cb56a047))
* **build:** Scaffold: move plan-viz, stub modules, pin fixtures ([63ebf15](https://github.com/Sultan1993/foureyes/commit/63ebf1582f7d7525dd3305ed27703e37c3b89011))
* **build:** Skill rewrite and brainstorm removal ([254137f](https://github.com/Sultan1993/foureyes/commit/254137f0762b2b019ec75ad0045b4404bc2b9708))
* **build:** Smoke: writer argv, resume, saved sessions ([b444e91](https://github.com/Sultan1993/foureyes/commit/b444e91d3d9a813600fb4b8e02dc67ffff922d86))
* **build:** Stage: code seam, final pass, report ([7d741ff](https://github.com/Sultan1993/foureyes/commit/7d741ff6954db82ba9d5f9fc948de4b1ac18d677))
* **build:** Stage: code seam, final pass, report: review fixes ([af85c92](https://github.com/Sultan1993/foureyes/commit/af85c924901d05ebf67956e76ec00a997132194e))
* **build:** Stage: execution phase ([4156bba](https://github.com/Sultan1993/foureyes/commit/4156bbad3c2b4630160d3ebc86ac960fc880c2e4))
* **build:** Stage: spec phase ([bfd81aa](https://github.com/Sultan1993/foureyes/commit/bfd81aab22c8f30bab69fc841e3acb66ec9f686d))
* **build:** Stage: spec phase: resume after a crash at docs 1 ([4ec531c](https://github.com/Sultan1993/foureyes/commit/4ec531cf16fa7773e206de8cc28d3691db9237f7))
* **build:** Stage: spec phase: review fixes ([8feedaa](https://github.com/Sultan1993/foureyes/commit/8feedaa8cae399c1cb1e01cb5860062f5923b94a))


### Bug Fixes

* **build:** code seam and refuter are told which files the runner owns; live gate prints the whole report on FAIL ([b013491](https://github.com/Sultan1993/foureyes/commit/b013491be8de381d524702bb58937f0955b2086d))
* **build:** every task brief names the whole spec, so design under a heading naming no file still reaches the implementer ([763ab46](https://github.com/Sultan1993/foureyes/commit/763ab46866b60dc9526161a7691cf82ea1e52bd4))
* **build:** open Minor findings are listed in the report; a gate's criteria must be readable in its Verify output ([1d32534](https://github.com/Sultan1993/foureyes/commit/1d325349881bad4378676d2626d121b4ba20eee5))
* **build:** Sol round 1: crash-resume holes, unproven criteria, deadline kills children, streamed redaction, custom default branch ([977f087](https://github.com/Sultan1993/foureyes/commit/977f08761b7017690558420046279398dd8cada2))
* **build:** Sol round 2: barrier on resume, exact declared paths, mode changes, barrier-output scope, repair reviews, non-blank proofs, resume takes its lock first; live gate uses the M2 as its own builder ([8f538a9](https://github.com/Sultan1993/foureyes/commit/8f538a9dabcfeb56b8cadd95946169e867607430))
* **build:** task briefs keep the ### subsections of Cross-Task Contracts and Global Constraints ([6421246](https://github.com/Sultan1993/foureyes/commit/6421246574c1327ded6ca45bf2970453bf200207))
* **hooks:** pre-commit runs the suites without git's location variables ([2f13119](https://github.com/Sultan1993/foureyes/commit/2f131191a58267b98b5ff4033b3093066ec8b679))


### Documentation

* **build:** build v2 spec, approaches and critique log ([c9f40a6](https://github.com/Sultan1993/foureyes/commit/c9f40a619eacf55e1a718a996550b38790cf06cf))


### Miscellaneous Chores

* **build:** build progress: tasks 1-15 complete ([9b7e434](https://github.com/Sultan1993/foureyes/commit/9b7e434a7db595a282bc4f3c0720a09b4ad82dad))
* **build:** build v2 complete: all 18 tasks ([81f75df](https://github.com/Sultan1993/foureyes/commit/81f75dfedc09bf1c954ede3296e8fc61a970db3a))
* **build:** open tasks count as done; skill wording; critics name build's spec phase ([076426d](https://github.com/Sultan1993/foureyes/commit/076426db437d52b6c0619e13bd7e5518dbc41368))


### Tests

* **build:** comparison against 1.4.7 on one issue; tasks 16-17 complete ([5cdce35](https://github.com/Sultan1993/foureyes/commit/5cdce355d2076d9f2f5a1ada098093ffeb7c73da))
* **critic:** codex-critic tests ignore the caller's CODEX_CRITIC_* overrides ([59b7ff3](https://github.com/Sultan1993/foureyes/commit/59b7ff3493a78f2896a4f02c54f9f1bc6ae93ddc))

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
