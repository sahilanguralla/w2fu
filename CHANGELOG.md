# Changelog

## [0.16.0](https://github.com/sahilanguralla/w2fu/compare/v0.15.0...v0.16.0) (2027-01-02)


### Features

* **accounts:** link add-on cards and deduplicate spending ([#46](https://github.com/sahilanguralla/w2fu/issues/46)) ([df7d011](https://github.com/sahilanguralla/w2fu/commit/df7d011a8f4e8bd6421400f1c8b4bd313ba6c8b461402b3bb754365256ba839d))

## [0.15.0](https://github.com/sahilanguralla/w2fu/compare/v0.14.1...v0.15.0) (2026-12-31)


### Features

* add header navigation, spends categorization, and RSU vesting PDF import ([#44](https://github.com/sahilanguralla/w2fu/issues/44)) ([c52934a](https://github.com/sahilanguralla/w2fu/commit/c52934afbe5e635ad26b62b4c23cf0bb5b90e36fdaad25ff052ce9f4e1406d4e))

## [0.14.1](https://github.com/sahilanguralla/w2fu/compare/v0.14.0...v0.14.1) (2026-12-31)


### Bug Fixes

* **wealth:** follow same-origin HTTP 307 temporary redirects from SimpleFIN ([#41](https://github.com/sahilanguralla/w2fu/issues/41)) ([8e14a2e](https://github.com/sahilanguralla/w2fu/commit/8e14a2ec5396ee8d62d9da2c444195e31302228dc8749380192ac9e1651451f9))
* **wealth:** prevent expense forecast overcounting from transfers, investments, and refunds ([#43](https://github.com/sahilanguralla/w2fu/issues/43)) ([b67aeca](https://github.com/sahilanguralla/w2fu/commit/b67aeca19b9fc97b7382aad795593c08db6d3825110adf677ad7ff5cb61dd7ce))

## [0.14.0](https://github.com/sahilanguralla/w2fu/compare/v0.13.0...v0.14.0) (2026-12-30)


### Features

* **wealth:** Shareworks RSU handling, accessible wealth strip, 4-year projection, and resilient SimpleFIN sync ([#38](https://github.com/sahilanguralla/w2fu/issues/38)) ([6c98a40](https://github.com/sahilanguralla/w2fu/commit/6c98a4084dcee90de7d59e2b6e6647ea2e85462d9f4b62cdfcfd4286b0fff1d1))

## [0.13.0](https://github.com/sahilanguralla/w2fu/compare/v0.12.1...v0.13.0) (2026-12-30)


### Features

* **accounts:** unify accounts management hub with soft remove and single active data source ([#36](https://github.com/sahilanguralla/w2fu/issues/36)) ([cddc213](https://github.com/sahilanguralla/w2fu/commit/cddc21365c8a482feba420804e923d3da028fd41f0b6f408073f1d65844212ce))

## [0.12.1](https://github.com/sahilanguralla/w2fu/compare/v0.12.0...v0.12.1) (2026-12-30)


### Bug Fixes

* **wealth:** avoid counting newly connected account balances as gains ([#34](https://github.com/sahilanguralla/w2fu/issues/34)) ([6a7b322](https://github.com/sahilanguralla/w2fu/commit/6a7b32250b2ef1e212993fa940d28376ad06fded4c90d1e35a9af5d21991e54a))

## [0.12.0](https://github.com/sahilanguralla/w2fu/compare/v0.11.3...v0.12.0) (2026-12-30)


### Features

* **wealth:** auto-detect account owners and clean up duplicates on reconnect ([#32](https://github.com/sahilanguralla/w2fu/issues/32)) ([45a4f9d](https://github.com/sahilanguralla/w2fu/commit/45a4f9deb9a3c3bfd6d6139099c1f38460689fb94a93502313772427b510fa87))

## [0.11.3](https://github.com/sahilanguralla/w2fu/compare/v0.11.2...v0.11.3) (2026-12-29)


### Bug Fixes

* **wealth:** deduplicate provider/PDF accounts and add 1-click source switcher ([#30](https://github.com/sahilanguralla/w2fu/issues/30)) ([84f2614](https://github.com/sahilanguralla/w2fu/commit/84f2614447b3e20e959bda706e0336d91f54cd3198cc302dfaacf867e2095c2a))

## [0.11.2](https://github.com/sahilanguralla/w2fu/compare/v0.11.1...v0.11.2) (2026-12-29)


### Bug Fixes

* **wealth:** migrate SnapTrade client to v2 endpoints to avoid HTTP 410 ([#28](https://github.com/sahilanguralla/w2fu/issues/28)) ([6e2f007](https://github.com/sahilanguralla/w2fu/commit/6e2f007c18f1f028361496e38da992f90a36d891f5087c814764c6536d24b7f4))

## [0.11.1](https://github.com/sahilanguralla/w2fu/compare/v0.11.0...v0.11.1) (2026-12-29)


### Bug Fixes

* **db:** track applied migrations safely and forward wealth env vars in docker-compose ([#25](https://github.com/sahilanguralla/w2fu/issues/25)) ([e7a0655](https://github.com/sahilanguralla/w2fu/commit/e7a0655c1ff19592bc58f5de500a9fddf3abbd1573216d2728801950615b7399))
* **wealth:** allow beta-bridge.simplefin.org and support SnapTrade Personal API keys ([#27](https://github.com/sahilanguralla/w2fu/issues/27)) ([9931b22](https://github.com/sahilanguralla/w2fu/commit/9931b22fe2ca47414b21b3fc21df8dd4da0f8fae08dfdad1a9a906392c9a1a87))

## [0.11.0](https://github.com/sahilanguralla/w2fu/compare/v0.10.0...v0.11.0) (2026-12-29)


### Features

* **wealth:** add Total Wealth Monitoring with SimpleFIN, SnapTrade, and unified Wealth workspace ([#23](https://github.com/sahilanguralla/w2fu/issues/23)) ([b0cae1e](https://github.com/sahilanguralla/w2fu/commit/b0cae1e7ce17c471ba1e48dacb0450fccf07888f86dcad6d56de89a2cb9fbde0))

## [0.10.0](https://github.com/sahilanguralla/w2fu/compare/v0.9.1...v0.10.0) (2026-12-29)


### Features

* **overview:** redesign Annual Summary with guided action plan, horizontal agency rows, and unified basis switcher ([#21](https://github.com/sahilanguralla/w2fu/issues/21)) ([273e870](https://github.com/sahilanguralla/w2fu/commit/273e870051d58b15a9e99f83c118f472319290345981578587134121d116f01c))

## [0.9.1](https://github.com/sahilanguralla/w2fu/compare/v0.9.0...v0.9.1) (2026-12-28)


### Bug Fixes

* **earner:** preserve CA resident share and CEC YTD wages in earner breakdown ([#19](https://github.com/sahilanguralla/w2fu/issues/19)) ([3bd10fd](https://github.com/sahilanguralla/w2fu/commit/3bd10fdd2b7830eb7834545496f63c05a4170ae802237b43abf6766d1c724f19))

## [0.9.0](https://github.com/sahilanguralla/w2fu/compare/v0.8.0...v0.9.0) (2026-12-28)


### Features

* **db:** support opt-in automatic PostgreSQL migrations on startup ([#16](https://github.com/sahilanguralla/w2fu/issues/16)) ([5748ed2](https://github.com/sahilanguralla/w2fu/commit/5748ed2f748beb11479ac84e437f98c5d7548b6b8f26520b16ff78e60cf7f5ab))
* **web:** add F4 origami W2 SVG icon and theme-aware BrandIcon ([#17](https://github.com/sahilanguralla/w2fu/issues/17)) ([24dd41a](https://github.com/sahilanguralla/w2fu/commit/24dd41a3dcd3ae4ad64acd2f0f217913fbd8cbea57a070702fb0aa0b069afbc2))

## [0.8.0](https://github.com/sahilanguralla/w2fu/compare/v0.7.0...v0.8.0) (2026-12-28)


### Features

* **api:** attribute earner state tax liability by per-jurisdiction income contribution ([edf7599](https://github.com/sahilanguralla/w2fu/commit/edf75995bb5c278ca750a0952b68f342077994c706faaa40998eb7ae81566e9d))
* **documents:** redesign document management with grouped series, missing periods, owner filter, and archive/delete ([#15](https://github.com/sahilanguralla/w2fu/issues/15)) ([08995a8](https://github.com/sahilanguralla/w2fu/commit/08995a8c6e1050181af71bfa416720e2020856973cae0ef7facd0eb4abb9a7d6))
* **overview:** display per-jurisdiction income share and no-income state standing ([504f7e9](https://github.com/sahilanguralla/w2fu/commit/504f7e92aee1c1018409f3efc75d92257363fea01f3faffb097c67fcc85831f1))


### Bug Fixes

* **earner:** guard non-resident CA share from CEC fallback and clarify standing card label ([e6463e5](https://github.com/sahilanguralla/w2fu/commit/e6463e50611eee24fa74891d8a0109ee4a33ca7ab23b84fdf7c207acff514719))

## [0.7.0](https://github.com/sahilanguralla/w2fu/compare/v0.6.1...v0.7.0) (2026-12-24)


### Features

* **overview:** show earner overpaid/underpaid breakdown and annual underpayment penalty risk ([b423739](https://github.com/sahilanguralla/w2fu/commit/b423739d74f99b83e8017928e989a1e52f612c2b9f9914b1a8c8648758c0e355))

## [0.6.1](https://github.com/sahilanguralla/w2fu/compare/v0.6.0...v0.6.1) (2026-12-24)


### Bug Fixes

* **parser:** detect Shareworks wash-sale summary columns and skip blocked docs in dedup ([57d6303](https://github.com/sahilanguralla/w2fu/commit/57d630318107a17bbe8e205d31ad0eb51039b12ed06c5954fcecdccc31134646))

## [0.6.0](https://github.com/sahilanguralla/w2fu/compare/v0.5.0...v0.6.0) (2026-12-24)


### Features

* **parser:** block wash-sale-adjusted Shareworks statements with error alerts ([5073bbb](https://github.com/sahilanguralla/w2fu/commit/5073bbb0c0867d7858d0ac03f173cba0a18ab07e9794ff77d9ad227c60dfc2d2))

## [0.5.0](https://github.com/sahilanguralla/w2fu/compare/v0.4.1...v0.5.0) (2026-12-23)


### Features

* migrate to monorepo, Material UI, Airbnb ESLint, and add earner/RSU/quarterly features ([68fd594](https://github.com/sahilanguralla/w2fu/commit/68fd594f08dd78350e4762919fbbc63d20bf607af5fc763b342f5fe0800bd07f))


### Bug Fixes

* **ci:** build @w2fu/shared before ESLint on clean checkouts ([a669dc8](https://github.com/sahilanguralla/w2fu/commit/a669dc81471ea49ad672400f1d7da139b9744b030e15b80e997d9184eaac4ec2))

## [0.4.1](https://github.com/sahilanguralla/w2fu/compare/v0.4.0...v0.4.1) (2026-12-22)


### Bug Fixes

* **parsers:** scope Fidelity Investment Report 1099 exclusion to lead pages ([a5d43d4](https://github.com/sahilanguralla/w2fu/commit/a5d43d48ee08ba22fd1fa2a9b5069952c3416d6beeba29c542daaf0072d878fd))

## [0.4.0](https://github.com/sahilanguralla/w2fu/compare/v0.3.1...v0.4.0) (2026-12-22)


### Features

* **parsers:** harden return/W-2 parsers and add Fidelity Investment Report parser ([ef46d0f](https://github.com/sahilanguralla/w2fu/commit/ef46d0fbecfc23f2822455d61d12705d211517093ac7daecca8965cb5a378957))

## [0.3.1](https://github.com/sahilanguralla/w2fu/compare/v0.3.0...v0.3.1) (2026-12-22)


### Bug Fixes

* **docker:** include build-fomantic script in Docker build context ([26a31ea](https://github.com/sahilanguralla/w2fu/commit/26a31ea8182c1e3edfc8ff0e7bc857a1fe7975365886e7ea5f35e9210a610a08))

## [0.3.0](https://github.com/sahilanguralla/w2fu/compare/v0.2.0...v0.3.0) (2026-12-22)


### Features

* add same-period bonus reconciliation, semantic duplicate review, and Fomantic-UI theming ([438d283](https://github.com/sahilanguralla/w2fu/commit/438d283a1579c339ee722e830baa963e4330e200bf4599f58459d38663f8346c))
* **parser:** support Shareworks YTD Account Summary RSU statements ([0fe88d3](https://github.com/sahilanguralla/w2fu/commit/0fe88d3f05a11624a5d89269dd782c5873bcf510d8f1cbe52b2e34e8551e4415))
* **parser:** support Workday USOnlinePayslip multi-page format ([984cc33](https://github.com/sahilanguralla/w2fu/commit/984cc336398fad24a9ea39e194d0e9284c1de6d4e0dce46e207de583135473d4))


### Bug Fixes

* **parser:** avoid matching 'Married filing jointly' as joint owner ([c613a27](https://github.com/sahilanguralla/w2fu/commit/c613a27081dc3639e9c3b173b9c158aa0db29ad00c46efa78ebd0f23e93c9acd))

## [0.2.0](https://github.com/sahilanguralla/w2fu/compare/v0.1.0...v0.2.0) (2026-12-21)


### Features

* add Komodo UI stack and Forgejo compatibility ([91f25a0](https://github.com/sahilanguralla/w2fu/commit/91f25a0ad989919557c9f84e77079906b5b6314dac90b358dda6f482ef47de0d))
* add Komodo UI stack and Forgejo compatibility ([2795082](https://github.com/sahilanguralla/w2fu/commit/279508275db9c07f826d32a818f9667e88b525cc0346829fc98dd2e4c127ca9c))

## [0.1.0](https://github.com/sahilanguralla/w2fu/compare/v0.0.1...v0.1.0) (2026-12-21)


### Features

* **ui:** add Overview helper utilities and unit tests ([cea7d50](https://github.com/sahilanguralla/w2fu/commit/cea7d50edc41eb824f8e7c29a5c4c68de5d1d1fd5b8abac4196cf38ee12259cd))
* **ui:** focused workspace interface redesign ([a4986a5](https://github.com/sahilanguralla/w2fu/commit/a4986a5458dae5ebb03b5fb26d83f2c23d2ac2e2a1b777b4c305c2ad7afff2ba))
* **ui:** replace Settings pill bar with focused 5-section navigation ([43ea2d9](https://github.com/sahilanguralla/w2fu/commit/43ea2d9fb4d873a72b24ea2502fb499477dfe8488a5becb652919ebc149c5e40))
* **ui:** split Overview into sub-tabs with scenario drawer and payment modal ([1c08992](https://github.com/sahilanguralla/w2fu/commit/1c0899281a835bbb5e30cde7e2e99d57ce68af40e9e44c2281c692737299b34a))
* **ui:** streamline RSU vest entry and Withholding Planner split layout ([edbf38b](https://github.com/sahilanguralla/w2fu/commit/edbf38ba28e7f12d3130704297111a3c5b31bf5ded1af05b71b20583cee43467))
* **ui:** streamline topbar PII warning and move Documents sync bar ([74013af](https://github.com/sahilanguralla/w2fu/commit/74013af42a23a4119311ade14b64aba4cd51a538ed125856e8b4585ed5f320a6))


### Bug Fixes

* **ui:** preserve payment modal inputs, show sync errors, and prevent 375px segmented clipping ([7eaa0c8](https://github.com/sahilanguralla/w2fu/commit/7eaa0c82c070f92613fe8a5931ac85fc1e8e264e8fec82621df8b042e8ef76f0))

## 0.0.1 (2026-12-01)


### Code Refactoring

* migrate backend, parsers, frontend, and tooling to strict TypeScript ([d56fd42](https://github.com/sahilanguralla/w2fu/commit/d56fd4286435dc1c1acfe11bc76cd0ecfe1c85ddffe21bd8ee023a749b70fa7d))
