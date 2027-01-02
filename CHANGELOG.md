# Changelog

## [2.11.0](https://github.com/teamupstart/mission-control/compare/v2.10.0...v2.11.0) (2027-01-02)


### Features

* **inbox:** open the session from every workflow run card ([#2815](https://github.com/teamupstart/mission-control/issues/2815)) ([24e6aa2](https://github.com/teamupstart/mission-control/commit/24e6aa21597750ed800446ad212d601426556617))
* **mod:** give Esc one rule on every screen and show the screen keys ([#2788](https://github.com/teamupstart/mission-control/issues/2788)) ([33fd4c3](https://github.com/teamupstart/mission-control/commit/33fd4c33547c64f45883aa2a7e8902a54a18f1a8))
* **plugins:** add plugin folders and approve exact copies in Settings ([#2813](https://github.com/teamupstart/mission-control/issues/2813)) ([36cd032](https://github.com/teamupstart/mission-control/commit/36cd032836ee1fa3e8803bc1da776872d69259d1))
* **plugins:** install from a Git link, take updates and go back ([#2818](https://github.com/teamupstart/mission-control/issues/2818)) ([601cb34](https://github.com/teamupstart/mission-control/commit/601cb341746721f6c22007bb76573a9ae1f06ed7))
* **plugins:** let plugins message agents, manage tasks and answer questions ([#2820](https://github.com/teamupstart/mission-control/issues/2820)) ([aad27c3](https://github.com/teamupstart/mission-control/commit/aad27c3ee6afa6bafb49150880b5c5dcb7fb08d4))
* **plugins:** show an approved plugin's page in a sealed frame ([#2816](https://github.com/teamupstart/mission-control/issues/2816)) ([266bf59](https://github.com/teamupstart/mission-control/commit/266bf59d574987ed817ec049157b1a701ece7d40))
* **plugins:** use a plugin's board and conversation window ([#2821](https://github.com/teamupstart/mission-control/issues/2821)) ([0e51328](https://github.com/teamupstart/mission-control/commit/0e51328a9fcdd4177509c0f980720abe8c132bc6))
* **shaping:** deliver guidance per repository from saved choices and a three-day cache ([#2801](https://github.com/teamupstart/mission-control/issues/2801)) ([8ae80e9](https://github.com/teamupstart/mission-control/commit/8ae80e98879ee6b36f9e0e3f35fe6047d72cce90))
* **voice:** correct names after the wake word and allow a short pause ([#2799](https://github.com/teamupstart/mission-control/issues/2799)) ([a3aeeec](https://github.com/teamupstart/mission-control/commit/a3aeeec943e29d7370ab54d4f1b0c239da822edc))
* **voice:** require a wake word for Always-on listening ([#2790](https://github.com/teamupstart/mission-control/issues/2790)) ([8d6c883](https://github.com/teamupstart/mission-control/commit/8d6c8832766e0dc3f9c5127c2082c0794fd0d531))
* **voice:** show when voice is waiting for the wake word and when it hears it ([#2797](https://github.com/teamupstart/mission-control/issues/2797)) ([2939c8c](https://github.com/teamupstart/mission-control/commit/2939c8cfac45e97beade2114080823a1513b9df6))
* **web:** show how many workflow runs are working in the top bar ([#2798](https://github.com/teamupstart/mission-control/issues/2798)) ([4cb3350](https://github.com/teamupstart/mission-control/commit/4cb33505b73908df542229b8d644f30693058acf))
* **workflows:** export and import Workflows V2 as files ([#2789](https://github.com/teamupstart/mission-control/issues/2789)) ([74d1fd1](https://github.com/teamupstart/mission-control/commit/74d1fd138e0b0bbad670388b41ee68fb860ad0b0))
* **workflows:** ship the Workflows V2 built-ins, Copy to V2 and the default switch ([#2809](https://github.com/teamupstart/mission-control/issues/2809)) ([88922a6](https://github.com/teamupstart/mission-control/commit/88922a6ec5015ae92b66eea07d11b0076e263786))
* **workflows:** show Workflows V2 next to V1 in the dashboard ([#2785](https://github.com/teamupstart/mission-control/issues/2785)) ([91c3d85](https://github.com/teamupstart/mission-control/commit/91c3d8594f9ff78d18b7bc7553168b1328301e4a))
* **workflows:** take a Workflows V2 task to its open pull requests ([#2793](https://github.com/teamupstart/mission-control/issues/2793)) ([92589dc](https://github.com/teamupstart/mission-control/commit/92589dcd6771ec72d1f65f8460c8d641a07b8493))
* **workflows:** use Workflows V2 for plans, ensembles, terminals and Claude Code dispatch ([#2800](https://github.com/teamupstart/mission-control/issues/2800)) ([95ec39a](https://github.com/teamupstart/mission-control/commit/95ec39a446dd4bd0c80aa17dec5e12faf87d26dc))


### Bug Fixes

* guide residents and sessions to request_session_control instead of request_input ([#2803](https://github.com/teamupstart/mission-control/issues/2803)) ([fba8eaf](https://github.com/teamupstart/mission-control/commit/fba8eaf06be9ca174bac49bda961d9d8b754e2c6))
* **headless:** save filed work and start only on an order to run ([#2811](https://github.com/teamupstart/mission-control/issues/2811)) ([a178992](https://github.com/teamupstart/mission-control/commit/a178992d986752b25aa4010478f23bd677823e62))
* **headless:** start run_task from a session Mission Control does not track ([#2812](https://github.com/teamupstart/mission-control/issues/2812)) ([3f0692e](https://github.com/teamupstart/mission-control/commit/3f0692ed81550ac9d789646b45bb0d5acba0d744))
* **hibernation:** let operators close tasks without resuming them ([#2806](https://github.com/teamupstart/mission-control/issues/2806)) ([1143328](https://github.com/teamupstart/mission-control/commit/1143328bd7e1faee51cf99fd112c0ce08905ce38))
* **inbox:** rank session control requests directly below agent questions ([#2805](https://github.com/teamupstart/mission-control/issues/2805)) ([c9e599d](https://github.com/teamupstart/mission-control/commit/c9e599dc3bc361e904be2af6e87db344f20a750f))
* **inspector:** recover large Gemini replies and remember serial review across pushes ([#2796](https://github.com/teamupstart/mission-control/issues/2796)) ([fecb0f4](https://github.com/teamupstart/mission-control/commit/fecb0f4a415417de0ddacc907fe4ac8494759753))
* **inspector:** retry each serial Gemini step on empty turn and forbid tools in whole-diff replies ([#2825](https://github.com/teamupstart/mission-control/issues/2825)) ([734158e](https://github.com/teamupstart/mission-control/commit/734158efd045ea56f2bdfd8858f45038c12562be))
* protect hibernated task worktrees from cleanup and removal ([#2807](https://github.com/teamupstart/mission-control/issues/2807)) ([9c0a046](https://github.com/teamupstart/mission-control/commit/9c0a0467c00b3eedd91ee60fa29204b32b046f5e))
* **sessions:** let Sitrep end terminal transfers with missing launch leases ([#2826](https://github.com/teamupstart/mission-control/issues/2826)) ([99be635](https://github.com/teamupstart/mission-control/commit/99be635188d132880d5e18075c79b47c5f6c407d))
* **shaping:** stop a cut repository summary from reading as cut task context ([#2819](https://github.com/teamupstart/mission-control/issues/2819)) ([3036d20](https://github.com/teamupstart/mission-control/commit/3036d20cbb80d853636c2769a8c48e207c14a80d))
* **shaping:** stop delivering cached guidance after a sign-in change or outside its window ([#2823](https://github.com/teamupstart/mission-control/issues/2823)) ([4b00ec0](https://github.com/teamupstart/mission-control/commit/4b00ec0cc3c2040902c6081f7ce12caae65fb820))
* **workflows:** keep verified PR notes available after publication ([#2794](https://github.com/teamupstart/mission-control/issues/2794)) ([994b33e](https://github.com/teamupstart/mission-control/commit/994b33e35b89201f0b4f15796f601a3fb69ec2f9))
* **workflows:** refresh stale Local Inspector snapshots once and name failed checks ([#2814](https://github.com/teamupstart/mission-control/issues/2814)) ([f5acc21](https://github.com/teamupstart/mission-control/commit/f5acc212a678af6697ae6b7665baf833527a1e1a))
* **workflows:** resume interrupted Local Inspector reviews after daemon restarts ([#2795](https://github.com/teamupstart/mission-control/issues/2795)) ([516af57](https://github.com/teamupstart/mission-control/commit/516af57ea9f72cca223b3a8450899436da05d743))
* **workflows:** retry safe Local Inspector verdicts and log refusal checks ([#2802](https://github.com/teamupstart/mission-control/issues/2802)) ([4daf5fe](https://github.com/teamupstart/mission-control/commit/4daf5fee807af378b389af491779229c7ab27ef8))
* **worktrees:** delete every finished worktree from the Inbox cleanup card ([#2817](https://github.com/teamupstart/mission-control/issues/2817)) ([077c25a](https://github.com/teamupstart/mission-control/commit/077c25a2ec27c5dca152b6c16ccddfb675796277))

## [2.10.0](https://github.com/teamupstart/mission-control/compare/v2.9.0...v2.10.0) (2026-12-30)


### Features

* **copilot:** add safe read-only daemon environment tool ([#2774](https://github.com/teamupstart/mission-control/issues/2774)) ([765952d](https://github.com/teamupstart/mission-control/commit/765952d17b0e70331fe44284414590ab4453d3b7))
* **mod:** add one-press shortcuts and the Sessions / Inbox rename ([#2770](https://github.com/teamupstart/mission-control/issues/2770)) ([0f404b9](https://github.com/teamupstart/mission-control/commit/0f404b904131874aa2abbb87e703126da45c06ac))
* promote eleven preview feature flags to default-on ([#2761](https://github.com/teamupstart/mission-control/issues/2761)) ([70598ab](https://github.com/teamupstart/mission-control/commit/70598ab23d1b9c055733901806f57dcbe0a6a91d))
* **security:** share secretlint-backed credential redaction across harnesses ([#2778](https://github.com/teamupstart/mission-control/issues/2778)) ([9eb7759](https://github.com/teamupstart/mission-control/commit/9eb77591d435b6ced85e6cf0615701f6dbd17501))
* **web:** change headless mode shortcuts in Settings &gt; Keyboard ([#2772](https://github.com/teamupstart/mission-control/issues/2772)) ([8ca429b](https://github.com/teamupstart/mission-control/commit/8ca429bdfa2c16e20d52f5620f7f8a3c3157db36))
* **workflows:** add shared workflow engine router and port boundary ([#2775](https://github.com/teamupstart/mission-control/issues/2775)) ([5c691c1](https://github.com/teamupstart/mission-control/commit/5c691c1ce351c7cb2da1855048b7a573821c2eb5))
* **workflows:** keep a Workflows V2 run going by itself ([#2777](https://github.com/teamupstart/mission-control/issues/2777)) ([340e3d2](https://github.com/teamupstart/mission-control/commit/340e3d25e29bf5a263bd7292f842c59dfc81f606))
* **workflows:** run Commands, CodeRabbit and Local Inspector in Workflows V2 ([#2779](https://github.com/teamupstart/mission-control/issues/2779)) ([3ff17b8](https://github.com/teamupstart/mission-control/commit/3ff17b8e90105ed10e04236f2443c7b21ae72d05))
* **workflows:** run one Workflows V2 loop end to end behind a preview flag ([#2776](https://github.com/teamupstart/mission-control/issues/2776)) ([4185b3a](https://github.com/teamupstart/mission-control/commit/4185b3abeaea9f50b6f89e455cc1386f04eb9913))


### Bug Fixes

* **inbox:** keep stalledDrawn independent of work-stream filter ([#2786](https://github.com/teamupstart/mission-control/issues/2786)) ([f03041a](https://github.com/teamupstart/mission-control/commit/f03041a700bc97dde7c2ade764d19ca69e59c2fc))
* **inspector:** recover large Gemini reviews after repeated empty replies ([#2781](https://github.com/teamupstart/mission-control/issues/2781)) ([47a0da7](https://github.com/teamupstart/mission-control/commit/47a0da70dbc62bdadc0f1bda2931fe46857de16c))
* **setup:** offer source folders for individual AGENTS.md guidance ([#2784](https://github.com/teamupstart/mission-control/issues/2784)) ([67e2e9a](https://github.com/teamupstart/mission-control/commit/67e2e9a1314408bc27188377eb7ab8bf0abbc193))
* **workflows:** retry failed Local Inspector units and reuse verified reviews ([#2787](https://github.com/teamupstart/mission-control/issues/2787)) ([f2bf301](https://github.com/teamupstart/mission-control/commit/f2bf30145699155b6758891c7e804afe0225000c))

## [2.9.0](https://github.com/teamupstart/mission-control/compare/v2.8.0...v2.9.0) (2026-12-30)


### Features

* **inbox:** delete and snooze flagged worktrees from one card ([#2709](https://github.com/teamupstart/mission-control/issues/2709)) ([ec10569](https://github.com/teamupstart/mission-control/commit/ec10569e6e95bf370c0c9f1698d218077a234c24))
* **inbox:** lead workflow and worktree cards with what needs the operator ([#2677](https://github.com/teamupstart/mission-control/issues/2677)) ([4b29f19](https://github.com/teamupstart/mission-control/commit/4b29f19c4c1fbbb4fa07a9f1c0fb7ff307313a93))
* **inbox:** open a report's session from its header ([#2714](https://github.com/teamupstart/mission-control/issues/2714)) ([605ad13](https://github.com/teamupstart/mission-control/commit/605ad13b012196661c208b0424e70e1058ff14bb))
* **inbox:** open reports on the agent's own brief ([#2706](https://github.com/teamupstart/mission-control/issues/2706)) ([52eb85b](https://github.com/teamupstart/mission-control/commit/52eb85bf0b338bf8e4fa880f4efc31074ca3614c))
* **inbox:** open voice replies on the agent's own brief ([#2720](https://github.com/teamupstart/mission-control/issues/2720)) ([c1cbf37](https://github.com/teamupstart/mission-control/commit/c1cbf379531d8804c1df804dc5647489c396f0b1))
* **inbox:** put every workflow card action in one row ([#2699](https://github.com/teamupstart/mission-control/issues/2699)) ([d12033a](https://github.com/teamupstart/mission-control/commit/d12033a2816db794aca0127721bef618e9bc0aff))
* **inbox:** show pull request, CI and Inspector status on workflow cards ([#2751](https://github.com/teamupstart/mission-control/issues/2751)) ([bbad5ca](https://github.com/teamupstart/mission-control/commit/bbad5caded95816dbdc433d3923f94734e964611))
* **inbox:** surface system alerts with acknowledge, snooze, retry and fix ([#2742](https://github.com/teamupstart/mission-control/issues/2742)) ([aca348a](https://github.com/teamupstart/mission-control/commit/aca348af281bd378904dd1988f2ac95745c4f81d))
* **inbox:** turn on Focused Inbox and Scout reports in Inbox by default ([#2680](https://github.com/teamupstart/mission-control/issues/2680)) ([a64406f](https://github.com/teamupstart/mission-control/commit/a64406fd1e402b149875ed7115be9f647947a863))
* let agents move tasks between work streams ([#2683](https://github.com/teamupstart/mission-control/issues/2683)) ([6c63e6f](https://github.com/teamupstart/mission-control/commit/6c63e6f48c14d24d08657b4fc3030a4b477323d7))
* **models:** default cheap tier to Haiku 5.5 and unlock Voice routing ([#2678](https://github.com/teamupstart/mission-control/issues/2678)) ([4e74ae2](https://github.com/teamupstart/mission-control/commit/4e74ae2ee1cc449d9e44dd2244f6f76c20cf63b8))
* notify inbox on database backup failures ([#2756](https://github.com/teamupstart/mission-control/issues/2756)) ([4bad63d](https://github.com/teamupstart/mission-control/commit/4bad63d4845d9acff829f53af33c24cf3d22b658))
* **residents:** check open pull requests in Agent Shepherd ([#2741](https://github.com/teamupstart/mission-control/issues/2741)) ([74366b7](https://github.com/teamupstart/mission-control/commit/74366b718bd48a5b664167af2d0f03413eb47501))
* **residents:** follow latest Claude family models by default ([#2703](https://github.com/teamupstart/mission-control/issues/2703)) ([9a5caea](https://github.com/teamupstart/mission-control/commit/9a5caea80535d9b1b8c65146876cf26b96775e9a))
* **scouts:** add a full reader view and a resizable prompt to the report reader ([#2762](https://github.com/teamupstart/mission-control/issues/2762)) ([382fee1](https://github.com/teamupstart/mission-control/commit/382fee1187d50cf64435f0d5cd7eccd32213d092))
* **settings:** split Settings &gt; Inbox into an overview and pages ([#2690](https://github.com/teamupstart/mission-control/issues/2690)) ([218e53f](https://github.com/teamupstart/mission-control/commit/218e53fe8ad3a84238db335fec39cc68094865db))
* **setup:** review repository guidance matches in setup behind guidance-matching ([#2676](https://github.com/teamupstart/mission-control/issues/2676)) ([c092d6a](https://github.com/teamupstart/mission-control/commit/c092d6a1d1e1aa7714d27bd6f0d5609a44e6b1e2))
* **shaping:** tabbed context review with a read-only Open file ([#2658](https://github.com/teamupstart/mission-control/issues/2658)) ([030fc92](https://github.com/teamupstart/mission-control/commit/030fc92d9bb8d130dd6318c9090a26bbeac04c67))
* **storage:** show removed worktrees and approve the legacy drain ([#2754](https://github.com/teamupstart/mission-control/issues/2754)) ([3b7c288](https://github.com/teamupstart/mission-control/commit/3b7c288854e6e4e4632f1ec16049523c748fb587))
* **system-notifications:** add core daemon service, persistence, and remediation chat ([#2724](https://github.com/teamupstart/mission-control/issues/2724)) ([a9124ee](https://github.com/teamupstart/mission-control/commit/a9124eef8f812d8e06d368c90c4337517181ae22))
* **ui:** make session rail resizable by dragging ([#2705](https://github.com/teamupstart/mission-control/issues/2705)) ([a474fdc](https://github.com/teamupstart/mission-control/commit/a474fdcb99034fd728729bd5823c9d5b7328a069))
* **usage:** answer cost questions from an agent tool and export judge, effort and PR cost ([#2725](https://github.com/teamupstart/mission-control/issues/2725)) ([f00d62e](https://github.com/teamupstart/mission-control/commit/f00d62e610a2b872aa4bb9b327c78ffbe4b40100))
* **usage:** keep cost by day, task and pull request ([#2702](https://github.com/teamupstart/mission-control/issues/2702)) ([2cec6b5](https://github.com/teamupstart/mission-control/commit/2cec6b5bfb3a0b2d2f925b31970db2b428f56556))
* **usage:** point out what stands out in cost, and show one per-PR figure everywhere ([#2727](https://github.com/teamupstart/mission-control/issues/2727)) ([68e178a](https://github.com/teamupstart/mission-control/commit/68e178a6a69758a5a236c5e23e9edefdc3b4ce05))
* **usage:** show what a merged pull request costs in Settings &gt; Cost ([#2717](https://github.com/teamupstart/mission-control/issues/2717)) ([c8d7fc5](https://github.com/teamupstart/mission-control/commit/c8d7fc5e2383251d5b6477edb7ddf3f3457c3222))
* **voice:** add Sidekick as a default custom word ([#2712](https://github.com/teamupstart/mission-control/issues/2712)) ([8054a76](https://github.com/teamupstart/mission-control/commit/8054a763ddad9092503d56777938488a2477e5c6))
* **work-streams:** expand work stream palette to 18 named colors ([#2722](https://github.com/teamupstart/mission-control/issues/2722)) ([0c50f70](https://github.com/teamupstart/mission-control/commit/0c50f7083268a35563927f96d18e35fd376cb219))
* **worktrees:** delete rebuildable ignored files from removed worktrees ([#2737](https://github.com/teamupstart/mission-control/issues/2737)) ([2a9f5ea](https://github.com/teamupstart/mission-control/commit/2a9f5ea0f4215f7d1af132927cb8df10284845ed))
* **worktrees:** filter disposable ignored inflow behind preview flag ([#2734](https://github.com/teamupstart/mission-control/issues/2734)) ([0217cd9](https://github.com/teamupstart/mission-control/commit/0217cd94f310af19450d3f3a2aed23009c6e01ab))
* **worktrees:** make Settings &gt; Worktrees searchable, with plain-language actions ([#2687](https://github.com/teamupstart/mission-control/issues/2687)) ([b236e9b](https://github.com/teamupstart/mission-control/commit/b236e9bee8803bfd1222099d1b2364dad88a9f67))


### Bug Fixes

* **backups:** reclaim space for scheduled copies and explain failures in Storage ([#2716](https://github.com/teamupstart/mission-control/issues/2716)) ([f972d8b](https://github.com/teamupstart/mission-control/commit/f972d8b874922869db2bde4563e879a07cf696cb))
* **ci:** resolve three recurring test flakes ([#2700](https://github.com/teamupstart/mission-control/issues/2700)) ([7177723](https://github.com/teamupstart/mission-control/commit/71777233bf86ad9abea8053270666408c1c56500))
* **desktop:** keep voice working across Headless Mode changes and restarts ([#2682](https://github.com/teamupstart/mission-control/issues/2682)) ([468b201](https://github.com/teamupstart/mission-control/commit/468b2013b81f0578c7e92497022a1926e5933fd5))
* **foreman:** relay blocking gaps once on an open pull request ([#2743](https://github.com/teamupstart/mission-control/issues/2743)) ([ee32b95](https://github.com/teamupstart/mission-control/commit/ee32b95235feb1db5475df4ce01bf010fcd1644c))
* **github:** retry transient capture failures and share quota pauses ([#2746](https://github.com/teamupstart/mission-control/issues/2746)) ([cfc74ca](https://github.com/teamupstart/mission-control/commit/cfc74ca8bdd3a7d67f3b6a2563b923279ea71756))
* **inbox:** say up front when a daemon cannot confirm a workflow decision ([#2673](https://github.com/teamupstart/mission-control/issues/2673)) ([f24bc8a](https://github.com/teamupstart/mission-control/commit/f24bc8aca59631198834ca1186223002f92ccbce))
* **inspector:** pre-read prior findings and retry invalid closure citations ([#2698](https://github.com/teamupstart/mission-control/issues/2698)) ([0edba7c](https://github.com/teamupstart/mission-control/commit/0edba7c796a3ad4ab30e220479d685b89cbade4d))
* **inspector:** recover from empty Gemini reviews and expose retry controls ([#2744](https://github.com/teamupstart/mission-control/issues/2744)) ([5d1ae8f](https://github.com/teamupstart/mission-control/commit/5d1ae8f0d29994bd054d07ff9a7c5a4ea0fa34a4))
* **intent:** say what changed on every intent change card ([#2747](https://github.com/teamupstart/mission-control/issues/2747)) ([dad8916](https://github.com/teamupstart/mission-control/commit/dad8916effae4768929a318a423c9cc805c72c46))
* keep live session runtime state out of tmpdir and restore missing tokens ([#2759](https://github.com/teamupstart/mission-control/issues/2759)) ([b423d53](https://github.com/teamupstart/mission-control/commit/b423d53501f3591da63414c3e34c6a48e62775a0))
* remove delivery from codeowners ([#2749](https://github.com/teamupstart/mission-control/issues/2749)) ([719646e](https://github.com/teamupstart/mission-control/commit/719646ed4dfd333c0363fc15b4cbee63263c57e8))
* **residents:** recover or end lost residents without a Session history prompt ([#2679](https://github.com/teamupstart/mission-control/issues/2679)) ([61b0226](https://github.com/teamupstart/mission-control/commit/61b02268933923894aed5fe64fea9968268b81ae))
* **security:** remediate 1 vulnerability ([#2669](https://github.com/teamupstart/mission-control/issues/2669)) ([32cd29e](https://github.com/teamupstart/mission-control/commit/32cd29e6f3084d159a49affd46fc3611c84e63a9))
* **security:** remediate 6 vulnerabilities ([#2738](https://github.com/teamupstart/mission-control/issues/2738)) ([d624e07](https://github.com/teamupstart/mission-control/commit/d624e078ce8a8310454d341d9053ffc369f33afd))
* **tasks:** allow cancelling aged-out saved tasks ([#2701](https://github.com/teamupstart/mission-control/issues/2701)) ([e750c9c](https://github.com/teamupstart/mission-control/commit/e750c9cd6764ff18bd0ed5db85897a2b9984a3b6))
* **ui:** keep the Copilot tab clear of the Work streams buttons ([#2704](https://github.com/teamupstart/mission-control/issues/2704)) ([7283bc2](https://github.com/teamupstart/mission-control/commit/7283bc2d0a8993701208ceaa092fcb8e8897e57d))
* **updates:** back up the database before an update commits ([#2719](https://github.com/teamupstart/mission-control/issues/2719)) ([55650b7](https://github.com/teamupstart/mission-control/commit/55650b73022eb28e297cc91d0afb56b10c02c6b6))
* **voice:** decode speech at user-interactive priority and log decode time ([#2675](https://github.com/teamupstart/mission-control/issues/2675)) ([6d7c8bb](https://github.com/teamupstart/mission-control/commit/6d7c8bbc1c8a2c92674782d298b5202d967f1bae))
* **voice:** hold spoken replies while you speak or can still cancel in Always-on ([#2674](https://github.com/teamupstart/mission-control/issues/2674)) ([72b2bd5](https://github.com/teamupstart/mission-control/commit/72b2bd53d1df835504ed0741d0bfcfa535f1f0c7))
* **voice:** preserve direct push-to-talk holds across speech handoff and unmask speaker revocations ([#2684](https://github.com/teamupstart/mission-control/issues/2684)) ([83d8d7b](https://github.com/teamupstart/mission-control/commit/83d8d7b89303303b0e29dd70dcf02dd2068c3297))
* **voice:** smooth post-dictation reply queueing and dictation TTL crediting ([#2688](https://github.com/teamupstart/mission-control/issues/2688)) ([76a6896](https://github.com/teamupstart/mission-control/commit/76a689631d33ee736bc42d47798385166d55dc91))
* **work-streams:** align hovered rail swatches with expanded flyout rows ([#2718](https://github.com/teamupstart/mission-control/issues/2718)) ([9d66093](https://github.com/teamupstart/mission-control/commit/9d66093765e1e5db1008ea8d3a6bc4d25c416de9))
* **workflows:** accept opening PR changes after a reviewed commit ([#2731](https://github.com/teamupstart/mission-control/issues/2731)) ([364b37d](https://github.com/teamupstart/mission-control/commit/364b37d84e6473aff4e151b33ca7882e9e91829d))
* **workflows:** bypass and withdraw disabled checks and personas from occupied slots ([#2763](https://github.com/teamupstart/mission-control/issues/2763)) ([c3d5712](https://github.com/teamupstart/mission-control/commit/c3d5712c011741fa8cf7958e4f25bc40033ea0e4))
* **workflows:** complete final PR actions on the reviewed publication ([#2697](https://github.com/teamupstart/mission-control/issues/2697)) ([67ed59d](https://github.com/teamupstart/mission-control/commit/67ed59d7e275d8300ee2e8d2875024166eff76ca))
* **workflows:** delete released snapshots after a reboot renumbers the disk ([#2733](https://github.com/teamupstart/mission-control/issues/2733)) ([d1c4498](https://github.com/teamupstart/mission-control/commit/d1c4498d34af81d8a58578ffd2de1864976968bf))
* **workflows:** hold stall checks during declared waits and raise default to 30m ([#2765](https://github.com/teamupstart/mission-control/issues/2765)) ([e7976a5](https://github.com/teamupstart/mission-control/commit/e7976a507b274a3490aa8350316772e605695a0f))
* **workflows:** keep Inspector gates moving after a stack parent merges ([#2752](https://github.com/teamupstart/mission-control/issues/2752)) ([1465e46](https://github.com/teamupstart/mission-control/commit/1465e4624157129fd7efbec964868b24207e8694))
* **workflows:** keep PR prompts and compaction out of review intent ([#2730](https://github.com/teamupstart/mission-control/issues/2730)) ([b067c94](https://github.com/teamupstart/mission-control/commit/b067c94a6cff86bf2d1394a27095007bdaf6288b))
* **workflows:** keep the reviewed PR opening when later pushes reach Inspector ([#2711](https://github.com/teamupstart/mission-control/issues/2711)) ([9565331](https://github.com/teamupstart/mission-control/commit/9565331f1bf4c4f1bad7d57f1e97c9d51ecfd16f))
* **workflows:** label CodeRabbit change requests ([#2726](https://github.com/teamupstart/mission-control/issues/2726)) ([476a578](https://github.com/teamupstart/mission-control/commit/476a57814df6a217bf8f4ae5f75d9f47036436f8))
* **workflows:** label Local Inspector change requests and stage folds as Changes requested ([#2707](https://github.com/teamupstart/mission-control/issues/2707)) ([2b607cd](https://github.com/teamupstart/mission-control/commit/2b607cd76d8ac6553cc8b2a0116c80401b536654))
* **workflows:** latch completed PR workflows and suppress superseded PR-closed inbox cards ([#2750](https://github.com/teamupstart/mission-control/issues/2750)) ([7ce31d6](https://github.com/teamupstart/mission-control/commit/7ce31d68426179f4e43d3493c1bb3d444fd0f23e))
* **workflows:** offer Resubmit when the checkout changes after review ([#2745](https://github.com/teamupstart/mission-control/issues/2745)) ([52ff934](https://github.com/teamupstart/mission-control/commit/52ff9348979b8ff1c486fe5009906f828921c429))
* **workflows:** prevent No-Mistakes Review from stalling before Local Inspector ([#2685](https://github.com/teamupstart/mission-control/issues/2685)) ([5b33401](https://github.com/teamupstart/mission-control/commit/5b3340137b63dfaa8e32954b4bc1e5f357e783b5))
* **workflows:** prevent review reuse across tasks in recycled worktrees ([#2693](https://github.com/teamupstart/mission-control/issues/2693)) ([22237ed](https://github.com/teamupstart/mission-control/commit/22237eddc0fa882cf0d54f92f90b4533996c2982))
* **workflows:** recover Inspector gates for mixed-case PR URLs ([#2692](https://github.com/teamupstart/mission-control/issues/2692)) ([55b3194](https://github.com/teamupstart/mission-control/commit/55b3194328e39c4dad72fb4e024a08fca81a494f))
* **workflows:** report macOS check priority and load on failure ([#2769](https://github.com/teamupstart/mission-control/issues/2769)) ([39817a1](https://github.com/teamupstart/mission-control/commit/39817a1e1117d5ab8175cbb374c381a8e5c66ef1))
* **workflows:** resume interrupted evidence captures on unchanged checkouts ([#2740](https://github.com/teamupstart/mission-control/issues/2740)) ([f7bafa5](https://github.com/teamupstart/mission-control/commit/f7bafa582385437c1d043925a1483c522e01a78a))
* **workflows:** resume Local Inspector after Claude login renewal ([#2715](https://github.com/teamupstart/mission-control/issues/2715)) ([80897cb](https://github.com/teamupstart/mission-control/commit/80897cb6448a72387a30b3e2758fe427f1a41621))
* **workflows:** reuse accepted reviews across unchanged follow-up turns ([#2689](https://github.com/teamupstart/mission-control/issues/2689)) ([db61c91](https://github.com/teamupstart/mission-control/commit/db61c91b67e6e4b1afaebdc53ff4abacb1cbc924))
* **workflows:** skip disabled command checks before queue admission ([#2760](https://github.com/teamupstart/mission-control/issues/2760)) ([c941496](https://github.com/teamupstart/mission-control/commit/c941496de0eda148f356cf103cb51f4e07bfdeaa))
* **workflows:** stop reviewed work stalling on the Pull Request action ([#2686](https://github.com/teamupstart/mission-control/issues/2686)) ([f83987b](https://github.com/teamupstart/mission-control/commit/f83987b87b77dbb7c54eb67b533ee06b29c2ba7a))
* **workflows:** use utility priority for macOS check supervisors ([#2768](https://github.com/teamupstart/mission-control/issues/2768)) ([2430120](https://github.com/teamupstart/mission-control/commit/2430120e0456ba4b3e3fd2553de5ef67384bcdc2))
* **worktrees:** save or delete a completed checkout from Inbox ([#2691](https://github.com/teamupstart/mission-control/issues/2691)) ([98288db](https://github.com/teamupstart/mission-control/commit/98288db32ee1a32c05fd8e2be31857378521dcc6))

## [2.8.0](https://github.com/teamupstart/mission-control/compare/v2.7.0...v2.8.0) (2026-12-26)


### Features

* add actionable worktree cleanup card to Attention Inbox ([#2552](https://github.com/teamupstart/mission-control/issues/2552)) ([c9e21e1](https://github.com/teamupstart/mission-control/commit/c9e21e159957d86c22f7d24c43cbeca0f7328960))
* add automatic Inbox summaries with provider safeguards ([#2548](https://github.com/teamupstart/mission-control/issues/2548)) ([3b1f981](https://github.com/teamupstart/mission-control/commit/3b1f981003892ace2ef3838cc1df2c2283be05c9))
* add bulk task source sync review ([#2648](https://github.com/teamupstart/mission-control/issues/2648)) ([c1443bd](https://github.com/teamupstart/mission-control/commit/c1443bd1557962391ac316a0d9e9707b8379f797))
* add resident-only standing instructions ([#2538](https://github.com/teamupstart/mission-control/issues/2538)) ([d0caf9a](https://github.com/teamupstart/mission-control/commit/d0caf9a828f769c25c0d8c9730c9034a995133b0))
* allow quoted strings in backlog search ([#2584](https://github.com/teamupstart/mission-control/issues/2584)) ([ead281d](https://github.com/teamupstart/mission-control/commit/ead281d14fe41ffa22b9e5e889d6b2c766dfaa54))
* **cli:** show the banner's session figures in mctl status and --line ([#2588](https://github.com/teamupstart/mission-control/issues/2588)) ([76e327a](https://github.com/teamupstart/mission-control/commit/76e327a562e72a4ac6a4ee61060dc61cb99affb7))
* **clone:** make cloning from GitHub the default (first dispatch phase 7) ([#2507](https://github.com/teamupstart/mission-control/issues/2507)) ([b142be5](https://github.com/teamupstart/mission-control/commit/b142be5dccbcc88768dd362b6ec618f4205b9312))
* default auto mode across harnesses and hide mode indicator by default ([#2599](https://github.com/teamupstart/mission-control/issues/2599)) ([112d38f](https://github.com/teamupstart/mission-control/commit/112d38fe71def0085ac19f0ec31584ec684b52fc))
* **factory:** attach scoped Mission MCP tools on launch and resume ([#2446](https://github.com/teamupstart/mission-control/issues/2446)) ([70aa064](https://github.com/teamupstart/mission-control/commit/70aa0648e5252d4cd662aaaceb159cf74dc3dcae))
* **factory:** verify native compaction for idle managed sessions ([#2443](https://github.com/teamupstart/mission-control/issues/2443)) ([4b8fa15](https://github.com/teamupstart/mission-control/commit/4b8fa1511e331d51cd117fccf10f6096d1ada8ce))
* **inbox:** hand workflow recovery to the Inbox and control desktop alerts ([#2560](https://github.com/teamupstart/mission-control/issues/2560)) ([3bf1500](https://github.com/teamupstart/mission-control/commit/3bf150022eb61bc53500e50f881b7f424823607c))
* **inbox:** send scout reports to Reports and read evidence inline ([#2598](https://github.com/teamupstart/mission-control/issues/2598)) ([fc4d3df](https://github.com/teamupstart/mission-control/commit/fc4d3dfe09476ddc7a09a084bb38177fed75f118))
* **inspector:** add Gemini headless (agy acp) Local Inspector provider ([#2634](https://github.com/teamupstart/mission-control/issues/2634)) ([e483308](https://github.com/teamupstart/mission-control/commit/e483308d308e8ebe69ddce1158dd047dd230ff6c))
* **inspector:** add Gemini workload contracts, diagnostics, and spend plumbing ([#2601](https://github.com/teamupstart/mission-control/issues/2601)) ([1eb0810](https://github.com/teamupstart/mission-control/commit/1eb0810ae47cf0291102432309a8d7ece66e0bf8))
* **inspector:** enable Gemini local reviews and show readiness in Settings ([#2641](https://github.com/teamupstart/mission-control/issues/2641)) ([9722f7a](https://github.com/teamupstart/mission-control/commit/9722f7adb7f120ea92203746af36e7a1c598cb71))
* **markdown:** copy button on fenced code blocks behind a preview flag ([#1912](https://github.com/teamupstart/mission-control/issues/1912)) ([bb57c29](https://github.com/teamupstart/mission-control/commit/bb57c29212bc2eb0b28abc7ed82da4070e9d3581))
* **modv2:** draw the agent setup row above the Claude Code prompt ([#2592](https://github.com/teamupstart/mission-control/issues/2592)) ([e0ebfaa](https://github.com/teamupstart/mission-control/commit/e0ebfaa1092ad008c64597e3ea61438567ff6be8))
* **prompts:** escalate material review findings via request_input ([#2606](https://github.com/teamupstart/mission-control/issues/2606)) ([0e5b9d4](https://github.com/teamupstart/mission-control/commit/0e5b9d4f1ed25e4e7f6433ddaeea3350cdc61601))
* **repo-setup:** deterministic agent setup check, per-repository Not now and Never, and the setup contract ([#2490](https://github.com/teamupstart/mission-control/issues/2490)) ([17ca55e](https://github.com/teamupstart/mission-control/commit/17ca55e2fa3458c51c9fb414b6a2d8a39eb019ac))
* **repo-setup:** file one agent setup task per repository, ending in a draft pull request ([#2557](https://github.com/teamupstart/mission-control/issues/2557)) ([fb0fc3f](https://github.com/teamupstart/mission-control/commit/fb0fc3fb9fd9d7d5639b929bc2e72144417568a3))
* **repo-setup:** show the agent setup note in the new-task form and list Never repositories in Settings &gt; Dispatch ([#2565](https://github.com/teamupstart/mission-control/issues/2565)) ([aea667f](https://github.com/teamupstart/mission-control/commit/aea667f497ca6f8ade22bd12832d1e842835f1ca))
* **residents:** Remote Control on while running, with a per-run switch (Remote Control phase 6) ([#2547](https://github.com/teamupstart/mission-control/issues/2547)) ([7028c84](https://github.com/teamupstart/mission-control/commit/7028c84f48d3fa5cf2cd3e783847df67659c3047))
* **sessions:** answer inbox cards and approve tool calls from a Remote Control phone turn (Remote Control phase 5) ([#2554](https://github.com/teamupstart/mission-control/issues/2554)) ([a570c2d](https://github.com/teamupstart/mission-control/commit/a570c2d9eb68827f531b566f5b56ddf39fc78790))
* **sessions:** Remote Control for Claude SDK task sessions (Remote Control phase 3) ([#2543](https://github.com/teamupstart/mission-control/issues/2543)) ([dc5e82c](https://github.com/teamupstart/mission-control/commit/dc5e82c2f58eb5d5c76cac6cdfb5c2d357f6a9dd))
* **sessions:** show phone messages as the operator's Remote Control steering ([#2546](https://github.com/teamupstart/mission-control/issues/2546)) ([924a751](https://github.com/teamupstart/mission-control/commit/924a7519799181dc49d9a721b7103b1b8ea21a4a))
* **shaping:** open Settings &gt; Task shaping on an "Is task shaping working?" checklist ([#2529](https://github.com/teamupstart/mission-control/issues/2529)) ([ce920ee](https://github.com/teamupstart/mission-control/commit/ce920ee81bafea20f8aa7135d8fc02a26383eda4))
* **shaping:** say who answered on the task context line, mark only degraded launches ([#2518](https://github.com/teamupstart/mission-control/issues/2518)) ([a79fa95](https://github.com/teamupstart/mission-control/commit/a79fa955d7994a5cd172279420983cc599dde556))
* **terminal:** add Herdr Desktop as an opt-in terminal backend ([#2571](https://github.com/teamupstart/mission-control/issues/2571)) ([aebfd9f](https://github.com/teamupstart/mission-control/commit/aebfd9fe9eacb6ba3806265fc1f32ad6a635cc32))
* **ui:** align authoring and execution pages with Orca visual language (Phase 4) ([#2562](https://github.com/teamupstart/mission-control/issues/2562)) ([4775c77](https://github.com/teamupstart/mission-control/commit/4775c77eb6a0732ac3a5e6161cf948a0afd95d13))
* **ui:** Orca restyle phase 1 - Orca Dark and Light skins, shared primitives, Geist and Icon ([#2537](https://github.com/teamupstart/mission-control/issues/2537)) ([8fa0e2b](https://github.com/teamupstart/mission-control/commit/8fa0e2b77e4bcd4aeb6920506597db8a3e1e2f00))
* **ui:** restyle Fleet core chrome in Orca visual language ([#2549](https://github.com/teamupstart/mission-control/issues/2549)) ([4902bf8](https://github.com/teamupstart/mission-control/commit/4902bf89721d4e7e2c5daaf0d7b53b0780f26542))
* **ui:** restyle Settings, Residents, Copilot, Achievements, Tours, and Voice Practice in Orca visual language ([#2559](https://github.com/teamupstart/mission-control/issues/2559)) ([ae4557f](https://github.com/teamupstart/mission-control/commit/ae4557f2edbb18c11cfcc55a93835b5bad8f664f))
* **ui:** restyle triage and interactive overlays in Orca language (Phase 3) ([#2566](https://github.com/teamupstart/mission-control/issues/2566)) ([875ddd5](https://github.com/teamupstart/mission-control/commit/875ddd51a236491279c53910ce9869ca2f988f0b))
* **voice:** confirm spoken inbox answers during conversations ([#2581](https://github.com/teamupstart/mission-control/issues/2581)) ([f4a24f9](https://github.com/teamupstart/mission-control/commit/f4a24f986f2bddc6def91d782f08cb5dfd419006))
* **voice:** mute spoken replies during calls, with a separate hold for after the call ([#2519](https://github.com/teamupstart/mission-control/issues/2519)) ([4e3b9ec](https://github.com/teamupstart/mission-control/commit/4e3b9ec1c648d1294524a664e29da32cf048c5e0))
* **voice:** offer one announced question during a private conversation ([#2637](https://github.com/teamupstart/mission-control/issues/2637)) ([8061fff](https://github.com/teamupstart/mission-control/commit/8061fff5f62156d54a977e8aa86febc2736a963f))
* **web:** deliver Work streams Phase 2 dashboard preview ([#2631](https://github.com/teamupstart/mission-control/issues/2631)) ([8221a4b](https://github.com/teamupstart/mission-control/commit/8221a4b81b02fe5b2d13708e202d3cef6b6cc96a))
* **work-streams:** add Phase 1 membership, lifecycle, and preview flag ([#2602](https://github.com/teamupstart/mission-control/issues/2602)) ([ac021c3](https://github.com/teamupstart/mission-control/commit/ac021c38d66a989a40e3c2e239160addfd5cfd6a))
* **work-streams:** extend Work streams to automation, CLI, and command palette ([#2650](https://github.com/teamupstart/mission-control/issues/2650)) ([0e2f733](https://github.com/teamupstart/mission-control/commit/0e2f733ac3c413e15669186bc1565bbea698870c))
* **workflows:** finish the Inbox stage ledger rollout ([#2659](https://github.com/teamupstart/mission-control/issues/2659)) ([d743fd0](https://github.com/teamupstart/mission-control/commit/d743fd02a47141dd0dbdd8910226366295a362de))
* **workflows:** implement Gemini Gen AI SDK Local Inspector provider (Phase 3) ([#2611](https://github.com/teamupstart/mission-control/issues/2611)) ([4ddc65b](https://github.com/teamupstart/mission-control/commit/4ddc65beb58c53156f8dd15419d3c13d5fcff77c))
* **workflows:** publish and edit in-use library items through MCP behind operator approval cards (preview) ([#2544](https://github.com/teamupstart/mission-control/issues/2544)) ([13dd70a](https://github.com/teamupstart/mission-control/commit/13dd70ad41e764f0a5b1be62ac56483dd8dfd6d4))
* **workflows:** publish operator attention on run summaries ([#2541](https://github.com/teamupstart/mission-control/issues/2541)) ([b322191](https://github.com/teamupstart/mission-control/commit/b322191d68c54819c6fc6cb342d16e6ce3fbcddd))
* **workflows:** rerun with scoped Inbox stage exceptions ([#2649](https://github.com/teamupstart/mission-control/issues/2649)) ([0ba24c2](https://github.com/teamupstart/mission-control/commit/0ba24c2512587d1e2b1755f1db97c12ed00ca44c))
* **workflows:** share recovery moves and hand off PRs after cancellation ([#2545](https://github.com/teamupstart/mission-control/issues/2545)) ([88f0cde](https://github.com/teamupstart/mission-control/commit/88f0cdec343dfb940166424838be98ce11bb8089))
* **workflows:** show stage evidence in the workflow Inbox ([#2632](https://github.com/teamupstart/mission-control/issues/2632)) ([da56916](https://github.com/teamupstart/mission-control/commit/da56916227392937551ca71d8ccf25b2fbe864e7))
* **worktrees:** add read-only inbox cleanup Q&A inspector and endpoint ([#2539](https://github.com/teamupstart/mission-control/issues/2539)) ([3ff3cdb](https://github.com/teamupstart/mission-control/commit/3ff3cdbb7cba04cdba2da85ce1a8d7f1a1c253b9))
* **worktrees:** add snapshot-bound inbox cleanup API and 6-class direct removers ([#2542](https://github.com/teamupstart/mission-control/issues/2542)) ([92c9ff0](https://github.com/teamupstart/mission-control/commit/92c9ff0f79beadaeef26076296d45cf023eeb1d7))
* **worktrees:** bound ordinary cleanup retries and show force review immediately ([#2665](https://github.com/teamupstart/mission-control/issues/2665)) ([5a93b54](https://github.com/teamupstart/mission-control/commit/5a93b54814b057e7b400c4003b7e9f97a37e7fa0))
* **worktrees:** check selected cleanup targets and preserve per-path results ([#2618](https://github.com/teamupstart/mission-control/issues/2618)) ([4065420](https://github.com/teamupstart/mission-control/commit/4065420f75693e163ca4c15598845fdf2920bfac))
* **worktrees:** guard bulk force removal with a separate review and per-path receipts ([#2642](https://github.com/teamupstart/mission-control/issues/2642)) ([741d8f3](https://github.com/teamupstart/mission-control/commit/741d8f324f3097bc491e46fee0fb2b2d8e857f57))
* **worktrees:** keep cleanup dismissals stable per case ([#2587](https://github.com/teamupstart/mission-control/issues/2587)) ([48157cf](https://github.com/teamupstart/mission-control/commit/48157cf025eaae9ae1c555ba12a112b4680cb8f7))
* **worktrees:** repair stale checkout records and recover missing archive submissions ([#2655](https://github.com/teamupstart/mission-control/issues/2655)) ([2ddeda6](https://github.com/teamupstart/mission-control/commit/2ddeda615e2799a43aac102e803989ce99c82bcc))


### Bug Fixes

* **claude:** support Opus 5.6 and Sonnet 5.6 ([#2643](https://github.com/teamupstart/mission-control/issues/2643)) ([afd86e1](https://github.com/teamupstart/mission-control/commit/afd86e1382d80c5d4423a2b62103e373097e6b78))
* **copilot:** keep pages clear of the bottom-docked Copilot ([#2666](https://github.com/teamupstart/mission-control/issues/2666)) ([b6c1d33](https://github.com/teamupstart/mission-control/commit/b6c1d335b13a4b49e87c4b760eb615028567738a))
* enable keyboard submission for backlog deletion ([#2570](https://github.com/teamupstart/mission-control/issues/2570)) ([3d3fb4e](https://github.com/teamupstart/mission-control/commit/3d3fb4ea7a869e93519ae87c54def1fd7353f6ec))
* **factory:** redact Basic credentials and generic token fields ([#2449](https://github.com/teamupstart/mission-control/issues/2449)) ([0a61176](https://github.com/teamupstart/mission-control/commit/0a611765fe71c3572c97875e06bd30f3ad1ad4ab))
* **feedback:** use the login shell's GitHub CLI for screenshots ([#2616](https://github.com/teamupstart/mission-control/issues/2616)) ([8d3190a](https://github.com/teamupstart/mission-control/commit/8d3190a9839566685d8ccb4bd163fff1742c4d5c))
* **fleet:** seek the automation twin index so the bucket rebuild takes seconds ([#2489](https://github.com/teamupstart/mission-control/issues/2489)) ([bbea07c](https://github.com/teamupstart/mission-control/commit/bbea07ceade4ee17e5dcf133b3065b3e81fcd0ad))
* **foreman:** report direct handoff recovery failures ([#2615](https://github.com/teamupstart/mission-control/issues/2615)) ([99c64c2](https://github.com/teamupstart/mission-control/commit/99c64c2cd8ec3a92707f82d4a2aec7483c3e487e))
* **gemini:** harden Phase 1 probe mode, confinement, teardown, audit, and exit checks ([#2607](https://github.com/teamupstart/mission-control/issues/2607)) ([27c8e9a](https://github.com/teamupstart/mission-control/commit/27c8e9a5c6f16e0cc9150a366df6d99774dfa131))
* **git:** retry remote default branch freezes when the tip moves ([#2578](https://github.com/teamupstart/mission-control/issues/2578)) ([2c7b419](https://github.com/teamupstart/mission-control/commit/2c7b419b364b32d21efaf8c11d583352f4bc1f83))
* **harnesses:** unlock Pi SDK from a fresh Setup check and name what blocks it ([#2664](https://github.com/teamupstart/mission-control/issues/2664)) ([a36cbff](https://github.com/teamupstart/mission-control/commit/a36cbff216a51f032d027eb2e885a8e6c0b6a6e4))
* **harness:** use a supported runtime for dispatch fallback ([#2190](https://github.com/teamupstart/mission-control/issues/2190)) ([ee63e0b](https://github.com/teamupstart/mission-control/commit/ee63e0b7ddf425d0df6e13c4e4d1792b4bb35d71))
* **headless:** align the banner and inbox with the dashboard on needs you and session counts ([#2483](https://github.com/teamupstart/mission-control/issues/2483)) ([ff55214](https://github.com/teamupstart/mission-control/commit/ff552141d8bc04f89237ddfccc6e00f3409ea0f1))
* **headless:** show live sessions in the workflow band ([#2484](https://github.com/teamupstart/mission-control/issues/2484)) ([c715a86](https://github.com/teamupstart/mission-control/commit/c715a86b5a5266ec39a11c473f9cfb3c252b1cdb))
* **inbox:** keep healthy long-running workflow phases out of the Inbox ([#2663](https://github.com/teamupstart/mission-control/issues/2663)) ([2f607a5](https://github.com/teamupstart/mission-control/commit/2f607a58f3327b503f1a93b71b4fdd3dc0b3086e))
* **inbox:** keep permission prompts actionable until answered ([#2608](https://github.com/teamupstart/mission-control/issues/2608)) ([bce15b7](https://github.com/teamupstart/mission-control/commit/bce15b71c14313ef32cbb01d74dddcd419857934))
* **inbox:** make Cmd+Enter press the open entry's default, and bind the operator-approved gaps ([#2617](https://github.com/teamupstart/mission-control/issues/2617)) ([45f7ec2](https://github.com/teamupstart/mission-control/commit/45f7ec2f60304bed524c2795e3191aca8924552d))
* **inbox:** update default report guidance ([#2589](https://github.com/teamupstart/mission-control/issues/2589)) ([aaa76f5](https://github.com/teamupstart/mission-control/commit/aaa76f596e6c07185c03b08cb89b0f27d5fb6016))
* **inbox:** withdraw workflow notices when work resumes ([#2640](https://github.com/teamupstart/mission-control/issues/2640)) ([c340b1e](https://github.com/teamupstart/mission-control/commit/c340b1efbc5789a706cb7d234ced2c595ae8efe2))
* **inspector:** let reviewers investigate changes and request missing evidence ([#2654](https://github.com/teamupstart/mission-control/issues/2654)) ([f2284a4](https://github.com/teamupstart/mission-control/commit/f2284a4748be0536bafb4ce8b05a243a8b16d913))
* **repo-setup:** let a slow setup view finish and read it after registration ([#2583](https://github.com/teamupstart/mission-control/issues/2583)) ([131f5b1](https://github.com/teamupstart/mission-control/commit/131f5b150f988046c76c84bc86e339098e2d6419))
* **repo-setup:** let the pending read wait for a slow setup view ([#2613](https://github.com/teamupstart/mission-control/issues/2613)) ([115adae](https://github.com/teamupstart/mission-control/commit/115adae15781c7d834e1fb8d748af3a694e992eb))
* **repo-setup:** record the setup push branch as action state, and refuse unrecorded held packets ([#2564](https://github.com/teamupstart/mission-control/issues/2564)) ([545d683](https://github.com/teamupstart/mission-control/commit/545d683ce6b94919884b77d17175164546980de6))
* **repo-setup:** track the setup check's link blob read in the pending cleanup ([#2620](https://github.com/teamupstart/mission-control/issues/2620)) ([3b57cdf](https://github.com/teamupstart/mission-control/commit/3b57cdf86c0cdc28e3e705a44177206f6ce6adf9))
* **residents:** bind recovered wakes to their native conversation ([#2575](https://github.com/teamupstart/mission-control/issues/2575)) ([a293970](https://github.com/teamupstart/mission-control/commit/a2939701bd73d793a7c6d0df687cd083a0e150f6))
* **sdk:** let workflows resume after completed Codex repairs ([#2577](https://github.com/teamupstart/mission-control/issues/2577)) ([c526544](https://github.com/teamupstart/mission-control/commit/c5265443b654b0ce8aa684e64a56557056bc3dc2))
* **sdk:** use utility priority for managed macOS sessions ([#2651](https://github.com/teamupstart/mission-control/issues/2651)) ([7c48ad5](https://github.com/teamupstart/mission-control/commit/7c48ad56460e47a88285229359815ab47a55ad62))
* **security:** only the dashboard can answer inbox cards as the operator ([#2540](https://github.com/teamupstart/mission-control/issues/2540)) ([83e4563](https://github.com/teamupstart/mission-control/commit/83e45630757dc8fe89bfc0937c30769bc9ae4127))
* **session-control:** deliver a delegated answer's chosen options to the asking session ([#2531](https://github.com/teamupstart/mission-control/issues/2531)) ([e82aa4b](https://github.com/teamupstart/mission-control/commit/e82aa4b77c4186ad0142ba3760fd45ba89912756))
* **shaping:** deliver only the context every repository chose (the intersection) on multi-repository tasks ([#2555](https://github.com/teamupstart/mission-control/issues/2555)) ([3a5d62d](https://github.com/teamupstart/mission-control/commit/3a5d62d0c9c41a17594215d5c75cd70d0e8b1ebc))
* **skills:** stop waiting on /reload-skills for SDK sessions ([#2572](https://github.com/teamupstart/mission-control/issues/2572)) ([065aa6f](https://github.com/teamupstart/mission-control/commit/065aa6ffbc65fea6466d2bb5146d77ae00a819a4))
* **task-sources:** map GitHub issue labels to task kinds ([#2585](https://github.com/teamupstart/mission-control/issues/2585)) ([6b7320a](https://github.com/teamupstart/mission-control/commit/6b7320ace0928820bd61a6ee1965dd576385e1b8))
* **ui:** remove hover translateY oscillation on board and settings cards ([#2525](https://github.com/teamupstart/mission-control/issues/2525)) ([bd6d9e6](https://github.com/teamupstart/mission-control/commit/bd6d9e6a9d25cc88eed88037e8cb1012629d9deb))
* **ui:** rename the Orca theme labels to Graphite ([#2579](https://github.com/teamupstart/mission-control/issues/2579)) ([0d82df6](https://github.com/teamupstart/mission-control/commit/0d82df6190635076b6469ca987d770b42ca4737a))
* **updater:** recover in-place updates that fail before the new build opens ([#2593](https://github.com/teamupstart/mission-control/issues/2593)) ([6470e3a](https://github.com/teamupstart/mission-control/commit/6470e3a1ce5bdc7863d6fcfd9095d6246740a83c))
* **updater:** step past a dead app's LaunchServices row everywhere and stop agent leftovers on Quit ([#2644](https://github.com/teamupstart/mission-control/issues/2644)) ([ec30271](https://github.com/teamupstart/mission-control/commit/ec3027122c3e13aef1d59c63b22bb346b932a28b))
* **voice:** close retest database before removing its state home ([#2610](https://github.com/teamupstart/mission-control/issues/2610)) ([c1371e4](https://github.com/teamupstart/mission-control/commit/c1371e4cf1057d81753a5ed902e144a1276df848))
* **voice:** expand automatic call signs to 100 names ([#2534](https://github.com/teamupstart/mission-control/issues/2534)) ([a8425bf](https://github.com/teamupstart/mission-control/commit/a8425bf86d3f58b5c47fc5f574c65a37715c0d6a))
* **voice:** keep queued receipts on one line ([#2556](https://github.com/teamupstart/mission-control/issues/2556)) ([4ddf94b](https://github.com/teamupstart/mission-control/commit/4ddf94b0d88c5bb8e903b82625049fc9b7300451))
* **voice:** make speech deadlines and listener loops stall-tolerant ([#2647](https://github.com/teamupstart/mission-control/issues/2647)) ([9ceac4b](https://github.com/teamupstart/mission-control/commit/9ceac4ba5fff25811ee3c3e2c5088d73a0155705))
* **voice:** suppress fully spoken covers:true replies under unspoken filing ([#2595](https://github.com/teamupstart/mission-control/issues/2595)) ([581cc09](https://github.com/teamupstart/mission-control/commit/581cc093b06325bec5c9a8d198d43adad40d085b))
* **workflows:** expose executable resubmits in MCP recovery ([#2635](https://github.com/teamupstart/mission-control/issues/2635)) ([219e127](https://github.com/teamupstart/mission-control/commit/219e127e143d1113558e71a74b6a92d6a1a8c067))
* **workflows:** keep CodeRabbit out of the check slots and make the limit a setting ([#2662](https://github.com/teamupstart/mission-control/issues/2662)) ([8625f36](https://github.com/teamupstart/mission-control/commit/8625f36a88d6c3eab47c6283002f93ceac0a869a))
* **workflows:** let agents free staged text and recover blocked handoffs ([#2580](https://github.com/teamupstart/mission-control/issues/2580)) ([3844a45](https://github.com/teamupstart/mission-control/commit/3844a457b4941e477070b0564552097844ed8c90))
* **workflows:** publish from the reviewed checkout without re-asking the session ([#2667](https://github.com/teamupstart/mission-control/issues/2667)) ([ae6f013](https://github.com/teamupstart/mission-control/commit/ae6f013112e31ff28f6a1481a1329eb4e316b496))
* **workflows:** recover evidence capture across verified stacked merges ([#2561](https://github.com/teamupstart/mission-control/issues/2561)) ([7d211e6](https://github.com/teamupstart/mission-control/commit/7d211e6f49ba4ac3bf32cf0155e58e9d9033ab02))
* **workflows:** retry paused Persona transport failures ([#2582](https://github.com/teamupstart/mission-control/issues/2582)) ([0749bb1](https://github.com/teamupstart/mission-control/commit/0749bb11f9f3e2ad750cabd7432ca4405cbe878b))
* **workflows:** start explicit reviews on unchanged heads ([#2568](https://github.com/teamupstart/mission-control/issues/2568)) ([a441d11](https://github.com/teamupstart/mission-control/commit/a441d11bb9ae682de4e7f5335687e200ffff72fe))
* **workflows:** write pull requests after review ([#2609](https://github.com/teamupstart/mission-control/issues/2609)) ([ebf5ba3](https://github.com/teamupstart/mission-control/commit/ebf5ba350dfe0b64d79a9e40729b25e1d5cbda18))
* **worktrees:** make retention pause independent of sweep mode ([#2621](https://github.com/teamupstart/mission-control/issues/2621)) ([9aa0168](https://github.com/teamupstart/mission-control/commit/9aa01682f7677308f5801cb8ca2e0a76c7dc2f97))

## [2.7.0](https://github.com/teamupstart/mission-control/compare/v2.6.0...v2.7.0) (2026-12-19)


### Features

* add contextual help bubble for task intent in Inbox and Intent tab ([#2424](https://github.com/teamupstart/mission-control/issues/2424)) ([2e1ab77](https://github.com/teamupstart/mission-control/commit/2e1ab77de86310566b89d66041cf65965a6cb8b4))
* **bugfix:** require investigation and operator path choice via request_input ([#2413](https://github.com/teamupstart/mission-control/issues/2413)) ([385d0c0](https://github.com/teamupstart/mission-control/commit/385d0c04a7f5521a9bf7c41d45ad57905c0ce541))
* **cli:** add mctl clone, a setup offer and a repo refusal hint for headless first clones ([#2476](https://github.com/teamupstart/mission-control/issues/2476)) ([2781359](https://github.com/teamupstart/mission-control/commit/27813593e2f7ac356fb1f4b9452c9fc8f9369aeb))
* **cli:** list session kinds in mctl ls ([#2400](https://github.com/teamupstart/mission-control/issues/2400)) ([394b8da](https://github.com/teamupstart/mission-control/commit/394b8dad014e23bcfb7ae127577e719fdad05f76))
* **daemon:** add optional live duration with graceful drain ([#1892](https://github.com/teamupstart/mission-control/issues/1892)) ([9baad97](https://github.com/teamupstart/mission-control/commit/9baad9700e056e994a5e160ab62a688f546ad5e1))
* **factory:** manage resumable Droid SDK sessions ([#2198](https://github.com/teamupstart/mission-control/issues/2198)) ([dad8b32](https://github.com/teamupstart/mission-control/commit/dad8b32b32dbbf08615b8ce460ec4d6865c823b4))
* **factory:** register gated SDK Dispatch preview ([#2403](https://github.com/teamupstart/mission-control/issues/2403)) ([b7d57d1](https://github.com/teamupstart/mission-control/commit/b7d57d17f3e39cce9d6f5cab94e49e79edc0b27d))
* **factory:** route Droid questions and approvals to the attention inbox ([#2200](https://github.com/teamupstart/mission-control/issues/2200)) ([10917e0](https://github.com/teamupstart/mission-control/commit/10917e07f385ec41c304c70189748084509aeada))
* **factory:** show live Droid output and verified tool activity ([#2439](https://github.com/teamupstart/mission-control/issues/2439)) ([dd942b0](https://github.com/teamupstart/mission-control/commit/dd942b0af83c4f151f95fd8355dd4f6e09b93515))
* **foreman:** auto-submit an idle bound workflow after one continuation ([#2502](https://github.com/teamupstart/mission-control/issues/2502)) ([b85b8d0](https://github.com/teamupstart/mission-control/commit/b85b8d058f5c62bdfb6a4bab23c900377e0aa535))
* **foreman:** raise the Max agents ceiling to 64 and explain a rejected value ([#2514](https://github.com/teamupstart/mission-control/issues/2514)) ([c1010d4](https://github.com/teamupstart/mission-control/commit/c1010d42e8521fc6d4c02b06f738b31d59991e44))
* **foreman:** show unstarted bound workflows in the inbox with Submit now ([#2487](https://github.com/teamupstart/mission-control/issues/2487)) ([9c7b342](https://github.com/teamupstart/mission-control/commit/9c7b3429825bc8cd7f542446953efe8feb47f60d))
* **headless:** add Run retro, /mission-retro and the result line to the v2 mod ([#2391](https://github.com/teamupstart/mission-control/issues/2391)) ([a68327d](https://github.com/teamupstart/mission-control/commit/a68327d80788d267fd07ae2d8be9946ba6b3e9ef))
* **headless:** name launch-context parts and offer task candidates ([#2463](https://github.com/teamupstart/mission-control/issues/2463)) ([7641594](https://github.com/teamupstart/mission-control/commit/7641594241c70dd5842dfb23aa751e6d438e74b8))
* **headless:** show a task's launch context from MCP and mctl describe ([#2440](https://github.com/teamupstart/mission-control/issues/2440)) ([b1be6c2](https://github.com/teamupstart/mission-control/commit/b1be6c271c61a5fc921fe4facbcfa6ad1a2ad5a9))
* **inbox:** add Phase 1 written detail controls and safe previews ([#2383](https://github.com/teamupstart/mission-control/issues/2383)) ([498dcc7](https://github.com/teamupstart/mission-control/commit/498dcc751b6c54d77fc29af7a699b31ad45556ab))
* **inbox:** Focused Inbox Phase 3 conversation summaries and unread actions ([#2475](https://github.com/teamupstart/mission-control/issues/2475)) ([0dfe24f](https://github.com/teamupstart/mission-control/commit/0dfe24fb714e185609c202a08e82a9d03a1a6ca6))
* **inbox:** pair verified reports with supplemental replies under Additional details ([#2510](https://github.com/teamupstart/mission-control/issues/2510)) ([cb26150](https://github.com/teamupstart/mission-control/commit/cb261505f9297857f5735f3562d9778f0d1ab59b))
* **inbox:** verify spoken reply delivery and held-playback clearance ([#2416](https://github.com/teamupstart/mission-control/issues/2416)) ([f9d0920](https://github.com/teamupstart/mission-control/commit/f9d092097923a7e34b9669c637068796e19def90))
* isolate macOS background child processes with taskpolicy -b ([#2409](https://github.com/teamupstart/mission-control/issues/2409)) ([16910bd](https://github.com/teamupstart/mission-control/commit/16910bd872173ccfceaf7b907f0097f63cb511d3))
* **mcp:** add run_task, a previewed free-text dispatch for operators ([#2459](https://github.com/teamupstart/mission-control/issues/2459)) ([56eaef0](https://github.com/teamupstart/mission-control/commit/56eaef03e59e72519c4bb69b736d23921aeef669))
* **mod:** start Claude's free-text dispatch with run_task instead of mctl run ([#2465](https://github.com/teamupstart/mission-control/issues/2465)) ([de15761](https://github.com/teamupstart/mission-control/commit/de15761db502454bf75d23bb37885d547d48ff9d))
* **modv2:** answer needs-you questions in Claude Code's own dialog ([#2466](https://github.com/teamupstart/mission-control/issues/2466)) ([173c626](https://github.com/teamupstart/mission-control/commit/173c626a99f2cc46c45a3b881eeac6c2fcae825d))
* **modv2:** run retros from a band above the Claude Code prompt with /mission-control-retros ([#2482](https://github.com/teamupstart/mission-control/issues/2482)) ([13c6188](https://github.com/teamupstart/mission-control/commit/13c61885f3a8134ba191eb1e259f1a95f7e949af))
* **modv2:** show workflow runs above the Claude Code prompt with /mission-control-workflows ([#2468](https://github.com/teamupstart/mission-control/issues/2468)) ([7eddde5](https://github.com/teamupstart/mission-control/commit/7eddde51e309be320c959e03a8ef81f629750a97))
* promote eight preview feature flags to default-on ([#2477](https://github.com/teamupstart/mission-control/issues/2477)) ([bff851f](https://github.com/teamupstart/mission-control/commit/bff851f3e1ba00b4b9738880dfde9b7d667d73ca))
* **repo-clone:** clone GitHub repositories by owner/name through gh (preview) ([#2421](https://github.com/teamupstart/mission-control/issues/2421)) ([7d8861b](https://github.com/teamupstart/mission-control/commit/7d8861b6ef70e91be85c4e1fa19a09900ea6ac2c))
* **repo-clone:** first-run card, Clone folder row and one-click gh sign-in (preview) ([#2430](https://github.com/teamupstart/mission-control/issues/2430)) ([bfe5905](https://github.com/teamupstart/mission-control/commit/bfe590515fc7efd94000627fef981c3747ea9de1))
* **repo-clone:** On GitHub group in Dispatch's Repo picker (preview) ([#2504](https://github.com/teamupstart/mission-control/issues/2504)) ([99bdee5](https://github.com/teamupstart/mission-control/commit/99bdee52aded084940ecf532c978c8f5282738ac))
* **setup:** turn Live delivery on at first setup and never undo a later choice ([#2457](https://github.com/teamupstart/mission-control/issues/2457)) ([2ca2359](https://github.com/teamupstart/mission-control/commit/2ca2359de4a18cc48133a3295e5439b6884cb0ae))
* **shaping:** sign in from Settings &gt; Setup and tell people when a sign-in ends ([#2506](https://github.com/teamupstart/mission-control/issues/2506)) ([e41e9f3](https://github.com/teamupstart/mission-control/commit/e41e9f307089c17ae72e0f9acb7da023beff3227))
* **ui:** disable the Line by default with a one-time upgrade reset ([#2472](https://github.com/teamupstart/mission-control/issues/2472)) ([9aa1ac3](https://github.com/teamupstart/mission-control/commit/9aa1ac37b2f4cc707ba3005ff324e4b03a28dbe6))
* **ui:** redesign What's New cards as centered tactile deck modal ([#2392](https://github.com/teamupstart/mission-control/issues/2392)) ([eea583f](https://github.com/teamupstart/mission-control/commit/eea583f950acf92923ad452118ed79c2545042da))
* **voice:** add Option B screen-zone map placement settings UI ([#2474](https://github.com/teamupstart/mission-control/issues/2474)) ([cd7fcff](https://github.com/teamupstart/mission-control/commit/cd7fcffd28ea0d64276445f6ead8f9d90fda4f90))
* **voice:** add Phase 1 independent voice surface placement contracts, persistence, and API ([#2407](https://github.com/teamupstart/mission-control/issues/2407)) ([b449ecc](https://github.com/teamupstart/mission-control/commit/b449eccfe8d01d7c56efb6ac3f7668606897e767))
* **voice:** update on-screen defaults and migrate existing configs ([#2423](https://github.com/teamupstart/mission-control/issues/2423)) ([5bd1846](https://github.com/teamupstart/mission-control/commit/5bd18462da20b3a38945ad4ee517b37a7519d0bd))
* **voice:** wire independent voice surface placement runtime, collisions, and Electron shell ([#2485](https://github.com/teamupstart/mission-control/issues/2485)) ([167c9c5](https://github.com/teamupstart/mission-control/commit/167c9c5aeed81725f573b4709ce1e11d7037bf30))
* **workflows:** per-workflow default repair rounds and always-on per-judge limits ([#2471](https://github.com/teamupstart/mission-control/issues/2471)) ([14ba70e](https://github.com/teamupstart/mission-control/commit/14ba70e2c95cd5463749dfd3f93dcc5cbd546f99))
* **workflows:** read the workflow library through one MCP tool (preview) ([#2486](https://github.com/teamupstart/mission-control/issues/2486)) ([85a5a18](https://github.com/teamupstart/mission-control/commit/85a5a183ac24af60d704ecb41faddc3ac118990e))
* **workflows:** share the builder and MCP authoring core (preview) ([#2488](https://github.com/teamupstart/mission-control/issues/2488)) ([95dea6f](https://github.com/teamupstart/mission-control/commit/95dea6f8123f0f5c43cea965d11404f87ba2c2fd))
* **workflows:** verify attributable post-review CI and Inspector repairs ([#2414](https://github.com/teamupstart/mission-control/issues/2414)) ([9909d37](https://github.com/teamupstart/mission-control/commit/9909d3773193a29b4aff55bd4b54bde2ec3848a2))
* **workflows:** write workflow drafts, Personas and Session Actions through the workflow_library MCP tool ([#2516](https://github.com/teamupstart/mission-control/issues/2516)) ([ec86100](https://github.com/teamupstart/mission-control/commit/ec861008886d45056dc4dcfb3527f1f76469e77c))
* **worktrees:** structured live attention state for automatic worktree cleanup ([#2503](https://github.com/teamupstart/mission-control/issues/2503)) ([741a27e](https://github.com/teamupstart/mission-control/commit/741a27edc73fde3a7042ba176ae4e271ca177ab6))


### Bug Fixes

* add explicit hint on how to dismiss the launcher ([#2387](https://github.com/teamupstart/mission-control/issues/2387)) ([9dfc3d8](https://github.com/teamupstart/mission-control/commit/9dfc3d8a1b74ab9c465fad71f7e5042ac1839cab))
* **bugfix:** require deep investigation and removal options in the bugfix prompt ([#2470](https://github.com/teamupstart/mission-control/issues/2470)) ([b0f0438](https://github.com/teamupstart/mission-control/commit/b0f0438aa76d411ed7c49314b787d5c93aed2918))
* **copilot:** close managed episodes on upgrade restart and improve crash recovery ([#2422](https://github.com/teamupstart/mission-control/issues/2422)) ([a9708ee](https://github.com/teamupstart/mission-control/commit/a9708eecc4fbcce79ae7dc2f4faeb593ef218615))
* **copilot:** close the previous session on restart or upgrade ([#2399](https://github.com/teamupstart/mission-control/issues/2399)) ([dc66580](https://github.com/teamupstart/mission-control/commit/dc665805ea2f7fa9f8027e40eb8a2e62d9088069))
* deduplicate Gemini models and separate effort selection ([#2428](https://github.com/teamupstart/mission-control/issues/2428)) ([ece3173](https://github.com/teamupstart/mission-control/commit/ece3173f3b5dbf98a102501ece680ba432d310c5))
* **dispatch:** keep focus in the field the operator chose during a guided pass; fix two flaky e2e specs ([#2509](https://github.com/teamupstart/mission-control/issues/2509)) ([03989c5](https://github.com/teamupstart/mission-control/commit/03989c5112f116023a051854cf82ba87918be70d))
* **dispatch:** tell a new install with no repositories where to go ([#2384](https://github.com/teamupstart/mission-control/issues/2384)) ([6ddd5c6](https://github.com/teamupstart/mission-control/commit/6ddd5c609b1b1ffc2ca0db96cc0a57f61be1e400))
* **e2e:** wait for the resolved intent before filing a mismatch card ([#2508](https://github.com/teamupstart/mission-control/issues/2508)) ([8beeb16](https://github.com/teamupstart/mission-control/commit/8beeb16afa2b332a32943219fe05b001f612921d))
* **factory:** harden the Droid compatibility probe and session bounds ([#2402](https://github.com/teamupstart/mission-control/issues/2402)) ([a377ae6](https://github.com/teamupstart/mission-control/commit/a377ae6dc6fd5cd73584d0d20276cf5b2c3e3e84))
* **files:** ask for a Claude artifact without naming a tool ([#2505](https://github.com/teamupstart/mission-control/issues/2505)) ([9fc7578](https://github.com/teamupstart/mission-control/commit/9fc75783377999858e03315fab83a405d71bf677))
* **fleet:** keep only selected 2.6.0 What's new cards for 2.6.1 upgrades ([#2415](https://github.com/teamupstart/mission-control/issues/2415)) ([8afe86d](https://github.com/teamupstart/mission-control/commit/8afe86dee89ca041513e31e37a078684e1bb84d3))
* **foreman:** start bound workflows for chip-bound chats and hook-quiet sessions ([#2479](https://github.com/teamupstart/mission-control/issues/2479)) ([f1798e1](https://github.com/teamupstart/mission-control/commit/f1798e1c8b4c615f4c8e03b2ecfebf4d798a0286))
* **gemini:** count quota-only turns as $0 resident spend and reconcile agy token usage ([#2452](https://github.com/teamupstart/mission-control/issues/2452)) ([c31834b](https://github.com/teamupstart/mission-control/commit/c31834b7758c58e2ccf9fd814ccf1a2c28c953be))
* **gemini:** read agy's full transcript so injected launch prompts show only the operator's request ([#2473](https://github.com/teamupstart/mission-control/issues/2473)) ([d01f3e2](https://github.com/teamupstart/mission-control/commit/d01f3e23c5b4ac4aa14f97c3369687e1becc5286))
* **headless:** let a registered home session file a run without a liveness check ([#2437](https://github.com/teamupstart/mission-control/issues/2437)) ([dd97e38](https://github.com/teamupstart/mission-control/commit/dd97e38de14162bbf4dd55af691eec801f30457b))
* **hooks:** bind terminal hook events to their session by agent PID ([#2436](https://github.com/teamupstart/mission-control/issues/2436)) ([2fa07fa](https://github.com/teamupstart/mission-control/commit/2fa07fa2599dcfa0a2d782567beb3df31730be34))
* **inbox:** read Stuck snoozes only after the daemon's flag snapshot ([#2517](https://github.com/teamupstart/mission-control/issues/2517)) ([a89e3dc](https://github.com/teamupstart/mission-control/commit/a89e3dc8963f68fa04767fff95af5c855c1667e3))
* **inbox:** withdraw nudges immediately when a session enters working ([#2445](https://github.com/teamupstart/mission-control/issues/2445)) ([23d7d12](https://github.com/teamupstart/mission-control/commit/23d7d1209508670884653a3acc968d4e262e42a0))
* **inspector:** prevent Local Inspector unsplittable and quota stalls ([#2495](https://github.com/teamupstart/mission-control/issues/2495)) ([f91aa28](https://github.com/teamupstart/mission-control/commit/f91aa282975065133781061de96faa34b0b48ad5))
* **intent:** return AI intent summaries consistently in English ([#2390](https://github.com/teamupstart/mission-control/issues/2390)) ([96424c7](https://github.com/teamupstart/mission-control/commit/96424c7555f413600fc26426f7012586497eaed3))
* **intent:** stop asking about intent proposals that change no wording ([#2451](https://github.com/teamupstart/mission-control/issues/2451)) ([63d4c8e](https://github.com/teamupstart/mission-control/commit/63d4c8e8999e224070b87f3109cd2128d02f2fcf))
* **registry:** record hooks that match no session once per agent session id ([#2448](https://github.com/teamupstart/mission-control/issues/2448)) ([b5f8832](https://github.com/teamupstart/mission-control/commit/b5f88327f04033774dab54fb9a323590eb180db3))
* **residents:** accept empty Gemini mcp_config.json ([#2417](https://github.com/teamupstart/mission-control/issues/2417)) ([5cc4952](https://github.com/teamupstart/mission-control/commit/5cc4952304e1a99da89b4894b3a4e9d003bd2c09))
* **residents:** show the blocked-fallback cause on expanded drawer cards ([#2460](https://github.com/teamupstart/mission-control/issues/2460)) ([52f3462](https://github.com/teamupstart/mission-control/commit/52f3462c1add2b95e1f4f06e209a400618e2a5f1))
* **residents:** trust each harness native sandbox on model failover ([#2427](https://github.com/teamupstart/mission-control/issues/2427)) ([0710eac](https://github.com/teamupstart/mission-control/commit/0710eac56b1df0e608312c7f4b2821ecaea37a81))
* resolve six flaky CI failures in voice, dispatch, workflow and storage ([#2469](https://github.com/teamupstart/mission-control/issues/2469)) ([ab12a88](https://github.com/teamupstart/mission-control/commit/ab12a88c4eb6784e50cc91f70e06418241905c34))
* **tasks:** auto-complete tasks when their merged pull requests land ([#2456](https://github.com/teamupstart/mission-control/issues/2456)) ([af12604](https://github.com/teamupstart/mission-control/commit/af12604600bfc9e7e1f64917cf1edd24f848ef28))
* **tasks:** surface and delete sessionless failures ([#2001](https://github.com/teamupstart/mission-control/issues/2001)) ([0ba9373](https://github.com/teamupstart/mission-control/commit/0ba9373a59756b53e72fe1758968ee10c8dc89c2))
* **topbar:** open Inbox when clicking the Need You indicator ([#2420](https://github.com/teamupstart/mission-control/issues/2420)) ([06f2a58](https://github.com/teamupstart/mission-control/commit/06f2a58c00a45bd42be90e73f903d0c39b492a4e))
* **tours:** re-show a stop whose target mounts after the tour stopped waiting ([#2467](https://github.com/teamupstart/mission-control/issues/2467)) ([a61024c](https://github.com/teamupstart/mission-control/commit/a61024ce1bca546f1d52bcc6df2bb30edf4f3e52))
* **voice-listener:** catch installTap format mismatch exceptions ([#2408](https://github.com/teamupstart/mission-control/issues/2408)) ([98e37b2](https://github.com/teamupstart/mission-control/commit/98e37b2deebcf3275a6b59eb9aa8abeb1b64d897))
* **voice:** drop a stream clock sample read across a page clock step ([#2511](https://github.com/teamupstart/mission-control/issues/2511)) ([d5befac](https://github.com/teamupstart/mission-control/commit/d5befac93e1948e1242f3e3c5bfcc29685d34772))
* **voice:** keep push-to-talk holds through roster changes and keep words on unavoidable changes ([#2401](https://github.com/teamupstart/mission-control/issues/2401)) ([529afb5](https://github.com/teamupstart/mission-control/commit/529afb5f7ebc0d7548e2bde878d15741c9ee4598))
* **voice:** keep the capped holder list stable and log each reply part start ([#2429](https://github.com/teamupstart/mission-control/issues/2429)) ([bfc8e43](https://github.com/teamupstart/mission-control/commit/bfc8e4346ea4143fc60b645a55810f62e7f7016c))
* **voice:** land the push-to-talk hold follow-ups that missed [#2401](https://github.com/teamupstart/mission-control/issues/2401) ([#2418](https://github.com/teamupstart/mission-control/issues/2418)) ([957c169](https://github.com/teamupstart/mission-control/commit/957c16993aa275074b22e4c5b2363afe096554c5))
* **voice:** log call holds, microphone holders and speech outcomes ([#2405](https://github.com/teamupstart/mission-control/issues/2405)) ([9444a0f](https://github.com/teamupstart/mission-control/commit/9444a0f023878692db37776a787f503c0866d5c3))
* **voice:** prevent mid-reply cutoffs from synthesis timeouts and long sentences ([#2481](https://github.com/teamupstart/mission-control/issues/2481)) ([2aa9e9a](https://github.com/teamupstart/mission-control/commit/2aa9e9aed710fb588e8ca44f3495c5b9d1a6265e))
* **voice:** retain rolling direct push-to-talk grants across draining rotations ([#2480](https://github.com/teamupstart/mission-control/issues/2480)) ([2567e26](https://github.com/teamupstart/mission-control/commit/2567e2656dfa7ab34193666b4a0d09e6ec6265f0))
* **voice:** skip contended caption alignment and recover partial dictation holds ([#2442](https://github.com/teamupstart/mission-control/issues/2442)) ([ca5d8ab](https://github.com/teamupstart/mission-control/commit/ca5d8ab6888bc34565f933d88daa1067968cd64a))
* **voice:** time-stretch neural speech instead of truncating duration at faster speeds ([#2412](https://github.com/teamupstart/mission-control/issues/2412)) ([5bace4d](https://github.com/teamupstart/mission-control/commit/5bace4d988a4ac5269e9191b9349a083a0d870d0))
* **workflows:** auto-repair unstaged PR draft capture failures ([#2410](https://github.com/teamupstart/mission-control/issues/2410)) ([01fca9e](https://github.com/teamupstart/mission-control/commit/01fca9e4f912560810a613b3f2cb59fda34faba4))
* **workflows:** bound transcript capture windows and add Gemini delivery provenance ([#2411](https://github.com/teamupstart/mission-control/issues/2411)) ([005fa3d](https://github.com/teamupstart/mission-control/commit/005fa3da6b852cd7d182a54a8925c8122534f2eb))
* **workflows:** eliminate daemon event-loop stalls on large SQLite databases ([#2434](https://github.com/teamupstart/mission-control/issues/2434)) ([6dfba09](https://github.com/teamupstart/mission-control/commit/6dfba09942aba8c68ae5739c6d46850188119075))
* **workflows:** let verified findings decide a CodeRabbit review that reports unverified findings ([#2425](https://github.com/teamupstart/mission-control/issues/2425)) ([752942f](https://github.com/teamupstart/mission-control/commit/752942f4256e2588d16fd39dd5ae3ee12556da49))
* **workflows:** name Preflight failures and send schemas to headless Gemini ([#2458](https://github.com/teamupstart/mission-control/issues/2458)) ([dc691b5](https://github.com/teamupstart/mission-control/commit/dc691b53ad5ffcc871ab696d89294c09a16ddc70))
* **workflows:** record durable delivery turn provenance for Pi SDK sessions ([#2453](https://github.com/teamupstart/mission-control/issues/2453)) ([49a53dc](https://github.com/teamupstart/mission-control/commit/49a53dcdb656b8b68cc2a7e3b102bde373d28213))
* **workflows:** serve a session's retained output from one no-follow open ([#2431](https://github.com/teamupstart/mission-control/issues/2431)) ([b13717a](https://github.com/teamupstart/mission-control/commit/b13717a5cdba9ee164f914696775a7471e0e2fdc))

## [2.6.0](https://github.com/teamupstart/mission-control/compare/v2.5.0...v2.6.0) (2026-12-16)


### Features

* **achievements:** add level 5, Maestro, above Orchestrator ([#2193](https://github.com/teamupstart/mission-control/issues/2193)) ([40bfccb](https://github.com/teamupstart/mission-control/commit/40bfccbfc337fd8c4d157bdfd33e758d2d65c22c))
* **achievements:** add the Career track page, title-bar glyph, settings and palette entry ([#2032](https://github.com/teamupstart/mission-control/issues/2032)) ([8a6f8fe](https://github.com/teamupstart/mission-control/commit/8a6f8fe3439a6f55a6f1752e134a57bfce77489d))
* **achievements:** celebrate unlocks with a ribbon, level-up and summary dialogs, and Away digest lines ([#2035](https://github.com/teamupstart/mission-control/issues/2035)) ([355402a](https://github.com/teamupstart/mission-control/commit/355402a6b118997abb9bfd51ff2a41e9c253f523))
* **achievements:** core tracker, catalogue and read API behind a preview flag ([#2030](https://github.com/teamupstart/mission-control/issues/2030)) ([40eb79f](https://github.com/teamupstart/mission-control/commit/40eb79f5196500b6f9eaa24a752904861ace0c87))
* **achievements:** unlock record-backed discovery and craft achievements ([#2031](https://github.com/teamupstart/mission-control/issues/2031)) ([d3769b9](https://github.com/teamupstart/mission-control/commit/d3769b91c0fd5b3f4c4c113a5fad641ebecea689))
* **achievements:** unlock the live-only achievements from live signals ([#2033](https://github.com/teamupstart/mission-control/issues/2033)) ([81797bf](https://github.com/teamupstart/mission-control/commit/81797bf61c8398552a4519a26f5201eb05c6cba1))
* **board:** draw Session history cards as Board tiles ([#2019](https://github.com/teamupstart/mission-control/issues/2019)) ([52fc5a4](https://github.com/teamupstart/mission-control/commit/52fc5a4bdfb9b72832c471091d4c865562ae4067))
* **copilot:** act when asked, fall back to a sandboxed GPT Terra, and gate answer quality (phase 5) ([#2201](https://github.com/teamupstart/mission-control/issues/2201)) ([b30de50](https://github.com/teamupstart/mission-control/commit/b30de5027228c266f718a5f2fdff1740b32d37b4))
* **copilot:** generate the knowledge pack and docs lookup tools (phase 1) ([#2171](https://github.com/teamupstart/mission-control/issues/2171)) ([7415ba4](https://github.com/teamupstart/mission-control/commit/7415ba4f68732b0c1853aef555f14abcf62199ca))
* **copilot:** remember what you learned and suggest the next thing (phase 4) ([#2194](https://github.com/teamupstart/mission-control/issues/2194)) ([ec0df8b](https://github.com/teamupstart/mission-control/commit/ec0df8b6730efb0d0355e95af1b9f6d3e0c9da8c))
* **copilot:** run Copilot as a supervised system resident (phase 2) ([#2180](https://github.com/teamupstart/mission-control/issues/2180)) ([21719bd](https://github.com/teamupstart/mission-control/commit/21719bd16b88155bf073a4e9e60a98dc9979151b))
* **dev:** npm run dev:headless-mode for running the headless mod locally (PR 8 of 9) ([#2108](https://github.com/teamupstart/mission-control/issues/2108)) ([e757dc8](https://github.com/teamupstart/mission-control/commit/e757dc838991f606aa7d970cf07ba40c2f16aad1))
* **ensembles:** start pinned Live review when the operator confirms a winner ([#2221](https://github.com/teamupstart/mission-control/issues/2221)) ([b0f3298](https://github.com/teamupstart/mission-control/commit/b0f32985b69c309f21eeb56cb5c9f9c50c5492f1))
* **factory:** validate Droid model and reasoning selections ([#2197](https://github.com/teamupstart/mission-control/issues/2197)) ([899e743](https://github.com/teamupstart/mission-control/commit/899e743741bb4b264a31ced6a4cf8971c18f88e6))
* **flags:** turn Copilot, Achievements and Guided tours in Setup on by default ([#2285](https://github.com/teamupstart/mission-control/issues/2285)) ([8490409](https://github.com/teamupstart/mission-control/commit/84904098991e60182d36819514e27985999583cf))
* **flags:** turn on managed session completion, worktree cleanup and resident previews by default ([#2305](https://github.com/teamupstart/mission-control/issues/2305)) ([8a19bda](https://github.com/teamupstart/mission-control/commit/8a19bda464ec58454c62d778b7aba50a98b31ef6))
* **flags:** turn the inbox and workflow previews on by default ([#2293](https://github.com/teamupstart/mission-control/issues/2293)) ([72de022](https://github.com/teamupstart/mission-control/commit/72de022bb28610cd07468bbc5d79295aef97f355))
* **fleet:** show one-time What's new cards after upgrades ([#2235](https://github.com/teamupstart/mission-control/issues/2235)) ([69e15fb](https://github.com/teamupstart/mission-control/commit/69e15fb336c217fe8485621ba00bb29627b10e62))
* **gemini:** add terminal harness, preview feature flag, and model catalog ([#2040](https://github.com/teamupstart/mission-control/issues/2040)) ([8be216f](https://github.com/teamupstart/mission-control/commit/8be216fd72516fa1fc343d0589995bc1c82c7790))
* **gemini:** Mission tools, managed skills, usage, Residents and Ensembles for Gemini ([#2058](https://github.com/teamupstart/mission-control/issues/2058)) ([a6de6ad](https://github.com/teamupstart/mission-control/commit/a6de6adf578f0d110aee45f297e2dc9334751122))
* **gemini:** run dispatched Gemini sessions on the embedded ACP runtime ([#2055](https://github.com/teamupstart/mission-control/issues/2055)) ([13b72d9](https://github.com/teamupstart/mission-control/commit/13b72d99cfb3766af2d2310b406c648e4ff2fdcc))
* **gemini:** run managed Gemini sessions on the Antigravity CLI ([#2210](https://github.com/teamupstart/mission-control/issues/2210)) ([6b361e3](https://github.com/teamupstart/mission-control/commit/6b361e3800bc6d15952bb956423913be02f3eb2d))
* **gemini:** run offline background LLM jobs on Gemini ([#2053](https://github.com/teamupstart/mission-control/issues/2053)) ([b91ab16](https://github.com/teamupstart/mission-control/commit/b91ab16d5a7ef920447b808613bdb707f8fea231))
* **gemini:** run offline Gemini jobs on the Antigravity CLI (phase 6) ([#2196](https://github.com/teamupstart/mission-control/issues/2196)) ([3779519](https://github.com/teamupstart/mission-control/commit/37795191f520f8f902d6cdc49329582c7bd0a2cb))
* **gemini:** show Antigravity quota, price paid turns and apply session effort ([#2222](https://github.com/teamupstart/mission-control/issues/2222)) ([9f8eb75](https://github.com/teamupstart/mission-control/commit/9f8eb755e46b5be7c645d92d8ca6321f9827bd5b))
* **github:** never let gh choose the repository, so forks of SAML SSO orgs work ([#2189](https://github.com/teamupstart/mission-control/issues/2189)) ([6d1dda8](https://github.com/teamupstart/mission-control/commit/6d1dda8345462fecf93e48fb80c48b4d30d7f691))
* **harness:** stream serial Factory text turns ([#1975](https://github.com/teamupstart/mission-control/issues/1975)) ([a32551d](https://github.com/teamupstart/mission-control/commit/a32551d8c775277041e36fc902d8f002618d2ab3))
* **headless:** add /mission-control-dispatch to open the task launcher ([#2202](https://github.com/teamupstart/mission-control/issues/2202)) ([a392e65](https://github.com/teamupstart/mission-control/commit/a392e65a8dbf6f547dba217e5b03a025092a7d3f))
* **headless:** animate running stage glyphs and document the stage block ([#2379](https://github.com/teamupstart/mission-control/issues/2379)) ([afc5009](https://github.com/teamupstart/mission-control/commit/afc5009d0cdcc1af17cde41ccff4441a9fc8353e))
* **headless:** answer a retro's memory review in the pane, one memory at a time ([#2290](https://github.com/teamupstart/mission-control/issues/2290)) ([74bf1fa](https://github.com/teamupstart/mission-control/commit/74bf1faa53d15a0af13cbf7489fff4009e7c3f10))
* **headless:** attribute mctl run tasks to the calling home session ([#2356](https://github.com/teamupstart/mission-control/issues/2356)) ([512cdaa](https://github.com/teamupstart/mission-control/commit/512cdaa886f083f062dbea20ffc19ddfa69b67f1))
* **headless:** carry each stage's members and a skipped tone on inbox runs ([#2363](https://github.com/teamupstart/mission-control/issues/2363)) ([a31c84f](https://github.com/teamupstart/mission-control/commit/a31c84f5f628ec051859f4c64505d6f4fe2ac3c7))
* **headless:** check trust, ask about Live delivery once and report the launch ([#2376](https://github.com/teamupstart/mission-control/issues/2376)) ([032b17b](https://github.com/teamupstart/mission-control/commit/032b17bbbf3339b1121bd3f0333468363956f62f))
* **headless:** confirm workflow fixes from the Claude Code conversation ([#2326](https://github.com/teamupstart/mission-control/issues/2326)) ([b7c8def](https://github.com/teamupstart/mission-control/commit/b7c8def9dbc2bc7910ab64b4f6f732c61c2ff5b2))
* **headless:** describe the bound workflow on the inbox card after a rebind ([#2327](https://github.com/teamupstart/mission-control/issues/2327)) ([b21f568](https://github.com/teamupstart/mission-control/commit/b21f568ebc3b0810198af820f9dfdf43606e8ba0))
* **headless:** draw inbox workflow runs as a named stage block ([#2371](https://github.com/teamupstart/mission-control/issues/2371)) ([61ed563](https://github.com/teamupstart/mission-control/commit/61ed5637c9f072ca8a6fdf98b22f29e5fd12514a))
* **headless:** offer a task's retro in the inbox and let headless start one ([#2289](https://github.com/teamupstart/mission-control/issues/2289)) ([ee49b6b](https://github.com/teamupstart/mission-control/commit/ee49b6bae01d4014d294a09f0a949f07e54b3ab8))
* **headless:** offer and run workflow recovery fixes from the headless inbox ([#2296](https://github.com/teamupstart/mission-control/issues/2296)) ([d4bdac2](https://github.com/teamupstart/mission-control/commit/d4bdac27436f84a4300740a6c3108454174c134b))
* **headless:** pick agent, model and After work on the launcher chip ([#2205](https://github.com/teamupstart/mission-control/issues/2205)) ([b5eaffa](https://github.com/teamupstart/mission-control/commit/b5eaffa75dbbeb263e9cd77b5377099167b7809c))
* **headless:** put the launcher and shortcuts behind the single headless-mode flag ([#2231](https://github.com/teamupstart/mission-control/issues/2231)) ([59b6f45](https://github.com/teamupstart/mission-control/commit/59b6f45c674dda18f48bfcde2758c74272ce0c91))
* **headless:** read a dispatched worker's launch context by session id ([#2281](https://github.com/teamupstart/mission-control/issues/2281)) ([4fe35d1](https://github.com/teamupstart/mission-control/commit/4fe35d10e52dd18fb5c7aca0d27686372b3d9f48))
* **headless:** replace the task chip with a step launcher that files through /dispatch/run ([#2373](https://github.com/teamupstart/mission-control/issues/2373)) ([8340c55](https://github.com/teamupstart/mission-control/commit/8340c55bfeea6bba70daf62005d0de0748631e42))
* **headless:** run workflow recovery fixes from the inbox pane ([#2310](https://github.com/teamupstart/mission-control/issues/2310)) ([2a3acf5](https://github.com/teamupstart/mission-control/commit/2a3acf5a0f502ab802dc04a0c4021bc094b45617))
* **headless:** serve step launcher repos, choices and trust facts ([#2352](https://github.com/teamupstart/mission-control/issues/2352)) ([3bdb145](https://github.com/teamupstart/mission-control/commit/3bdb145cea027bde5ed7dcbd94cf42bd5c1e9601))
* **headless:** show what Mission Control added to a dispatched worker under its task row ([#2282](https://github.com/teamupstart/mission-control/issues/2282)) ([a42994d](https://github.com/teamupstart/mission-control/commit/a42994dba8750e3f639dad7abda454666256e1c3))
* **headless:** turn on the retro skill in mctl setup and check it in mctl doctor ([#2308](https://github.com/teamupstart/mission-control/issues/2308)) ([dc6ef63](https://github.com/teamupstart/mission-control/commit/dc6ef633ff861292b158d12eac5d9830304cfc24))
* **home-dispatch:** daemon support for the v2 mod (PR 2 of 9) ([#2090](https://github.com/teamupstart/mission-control/issues/2090)) ([00e62ac](https://github.com/teamupstart/mission-control/commit/00e62acad074b4d0883b272c2ee82e3ab9c3ce39))
* **hooks:** keep a shared ~/.claude/settings.json valid on every machine ([#1669](https://github.com/teamupstart/mission-control/issues/1669)) ([14e97de](https://github.com/teamupstart/mission-control/commit/14e97defedb8c1eba65a667ded7da7eb558800d5))
* **inbox:** allow direct multiline answers and keep live voice visible ([#2369](https://github.com/teamupstart/mission-control/issues/2369)) ([9dce4a0](https://github.com/teamupstart/mission-control/commit/9dce4a074bc551dd4332deebf86409bc63fbd1ee))
* **inbox:** make external Markdown links clickable across Inbox views ([#2375](https://github.com/teamupstart/mission-control/issues/2375)) ([a3bff30](https://github.com/teamupstart/mission-control/commit/a3bff30a706cc81f040ab651a1431f24c39100a9))
* **inbox:** name the session beside the call sign on every inbox row ([#2178](https://github.com/teamupstart/mission-control/issues/2178)) ([a69a601](https://github.com/teamupstart/mission-control/commit/a69a60161b004b5dd066d62ed7ad10e08ae1c81d))
* **inbox:** offer Remind me later on filed plan decisions forms ([#2294](https://github.com/teamupstart/mission-control/issues/2294)) ([31186e1](https://github.com/teamupstart/mission-control/commit/31186e19ed0ab5c8ce025f63b2625c57ce03342e))
* **inbox:** preview checkout files without losing draft answers ([#2218](https://github.com/teamupstart/mission-control/issues/2218)) ([c76a67c](https://github.com/teamupstart/mission-control/commit/c76a67cd2d1349605cb689e3916f56e778a95b30))
* **inbox:** show fixed voice commands below question and plan actions ([#2314](https://github.com/teamupstart/mission-control/issues/2314)) ([129ff65](https://github.com/teamupstart/mission-control/commit/129ff654518375c4aa048bc68379729f252e5522))
* **intent:** a run in progress reviews the intent the operator approved ([#2148](https://github.com/teamupstart/mission-control/issues/2148)) ([73ac960](https://github.com/teamupstart/mission-control/commit/73ac9607aa56fcd7327422c3098505c716bdb02b))
* **intent:** ask the operator before a judged session's intent changes (phase 2) ([#2138](https://github.com/teamupstart/mission-control/issues/2138)) ([b322fe1](https://github.com/teamupstart/mission-control/commit/b322fe17a5ca61f5c9fd563ef16b7dcbef6de73a))
* **intent:** ask the operator when Foreman finds the work and the intent do not match (phase 4) ([#2147](https://github.com/teamupstart/mission-control/issues/2147)) ([797cfba](https://github.com/teamupstart/mission-control/commit/797cfba8744945325a6937571bcd05e8376090ac))
* **intent:** carry a task's intent into its next conversation and list unclicked changes ([#2136](https://github.com/teamupstart/mission-control/issues/2136)) ([d783074](https://github.com/teamupstart/mission-control/commit/d783074021c918d912cf3b842486b4ec3570fe44))
* **intent:** editable session intent with a change log and an Intent tab (phase 1) ([#2123](https://github.com/teamupstart/mission-control/issues/2123)) ([a65149e](https://github.com/teamupstart/mission-control/commit/a65149e9b7ec80032d9af54fdc7ec2b2f906bb17))
* **intent:** enable Editable intent by default ([#2336](https://github.com/teamupstart/mission-control/issues/2336)) ([ed1bb7c](https://github.com/teamupstart/mission-control/commit/ed1bb7ccc0443133ef8bb6dd9d80a384a4e79f1c))
* **mctl:** add mctl complete and mctl kill ([#2261](https://github.com/teamupstart/mission-control/issues/2261)) ([dfacf67](https://github.com/teamupstart/mission-control/commit/dfacf67d780c7de6c55d2fb9f7583de2f3956102))
* **mctl:** add mctl completion for zsh, bash and fish ([#2271](https://github.com/teamupstart/mission-control/issues/2271)) ([889e1ca](https://github.com/teamupstart/mission-control/commit/889e1caa91c2cd862a066c2379665f4b580513aa))
* **mctl:** add mctl ls --watch ([#2255](https://github.com/teamupstart/mission-control/issues/2255)) ([427b2c4](https://github.com/teamupstart/mission-control/commit/427b2c4d1a19c60ba0d218c73957655870cdedaf))
* **mctl:** add mctl ls and the shared presentation layer ([#2252](https://github.com/teamupstart/mission-control/issues/2252)) ([37e5823](https://github.com/teamupstart/mission-control/commit/37e5823e84d1100c4ac6c14ce642e7287ea5c9d5))
* **mctl:** add mctl open to hand off to the dashboard ([#2258](https://github.com/teamupstart/mission-control/issues/2258)) ([57e4b04](https://github.com/teamupstart/mission-control/commit/57e4b0457690e7eb0e5eab8b14f386fd475fe40f))
* **mctl:** add mctl resident create ([#2259](https://github.com/teamupstart/mission-control/issues/2259)) ([88bd702](https://github.com/teamupstart/mission-control/commit/88bd702c87bb4d327e9ce01c980b657a622bd184))
* **mctl:** add mctl resident start and resident ls ([#2270](https://github.com/teamupstart/mission-control/issues/2270)) ([e0d466d](https://github.com/teamupstart/mission-control/commit/e0d466dbefd411ef3249d0f83178e321f941882c))
* **mctl:** add mctl run --watch to follow a task to its ending ([#2262](https://github.com/teamupstart/mission-control/issues/2262)) ([e23d09b](https://github.com/teamupstart/mission-control/commit/e23d09b4e3bc60832b4ae8f6d89f245b52ec340d))
* **mctl:** add mctl run to create and start a task ([#2260](https://github.com/teamupstart/mission-control/issues/2260)) ([d30d12b](https://github.com/teamupstart/mission-control/commit/d30d12b0a413aa2379b836291acbeaf3f6ce1286))
* **mctl:** add prompt sources, shelve, dependencies and the rest of the dispatch form to mctl run ([#2263](https://github.com/teamupstart/mission-control/issues/2263)) ([db4c798](https://github.com/teamupstart/mission-control/commit/db4c79856cf2bd2e9900d733840e022c798637f0))
* **mctl:** one resolver for named options and targets ([#2256](https://github.com/teamupstart/mission-control/issues/2256)) ([92bd531](https://github.com/teamupstart/mission-control/commit/92bd531fd8b905339300679860025b24dd727d1a))
* **mctl:** trust command, doctor token check, status failure reasons (PR 3 of 9) ([#2097](https://github.com/teamupstart/mission-control/issues/2097)) ([9ca8f26](https://github.com/teamupstart/mission-control/commit/9ca8f26cd22d55349a90a349375b4b6d672c7b58))
* **missions:** delete, unarchive and a discoverable archive for recurring missions ([#2099](https://github.com/teamupstart/mission-control/issues/2099)) ([ce033b8](https://github.com/teamupstart/mission-control/commit/ce033b83cde5514d468f1d8f79e298dae23c2c13))
* **modv2:** ctrl+x keyboard shortcuts for the pane, launcher and sessions (PR 7 of 9) ([#2139](https://github.com/teamupstart/mission-control/issues/2139)) ([9ff6ffc](https://github.com/teamupstart/mission-control/commit/9ff6ffc7841a434743f6a43e193dacfc82de63b1))
* **modv2:** draw start_dispatch calls as a task card ([#2253](https://github.com/teamupstart/mission-control/issues/2253)) ([dc3d8c4](https://github.com/teamupstart/mission-control/commit/dc3d8c498cda4babec6723938f142a85a88010c4))
* **modv2:** install the v2 mod by default and uninstall v1 (PR 9 of 9) ([#2154](https://github.com/teamupstart/mission-control/issues/2154)) ([97de065](https://github.com/teamupstart/mission-control/commit/97de065a53f19ddde290f2c7a75e96be0b364b5e))
* **modv2:** v2 mod foundation, built and tested but not installed (PR 4 of 9) ([#2096](https://github.com/teamupstart/mission-control/issues/2096)) ([2c9d387](https://github.com/teamupstart/mission-control/commit/2c9d387b204309c5079d2f768dcf14e08655299e))
* **modv2:** v2 mod inbox pane with answer, approve and resident controls (PR 5 of 9) ([#2125](https://github.com/teamupstart/mission-control/issues/2125)) ([a7b1bfc](https://github.com/teamupstart/mission-control/commit/a7b1bfcdc65ef8f62731e47ce8477d2a89b8e497))
* **modv2:** v2 mod launcher, first menu, task chip and start_dispatch (PR 6 of 9) ([#2117](https://github.com/teamupstart/mission-control/issues/2117)) ([d33c968](https://github.com/teamupstart/mission-control/commit/d33c9684a3b302c6ecd3c5c0c07fc257eeb06db9))
* **observability:** count installations that launched a task per UTC day ([#2063](https://github.com/teamupstart/mission-control/issues/2063)) ([ba7a677](https://github.com/teamupstart/mission-control/commit/ba7a6778c819a7444a20c8717ddfd1e6f271aff8))
* **outcome-ledger:** lesson approval receipt and publication at merge (FR-06 phase 3 of 3) ([#2106](https://github.com/teamupstart/mission-control/issues/2106)) ([25f926e](https://github.com/teamupstart/mission-control/commit/25f926ef3d02d4b63c39d510017d42c2bd439d2a))
* **outcome-ledger:** let a retro report its outcome so the ledger settles each task's row ([#2089](https://github.com/teamupstart/mission-control/issues/2089)) ([b38f46c](https://github.com/teamupstart/mission-control/commit/b38f46c2c3c739fff5689bf1cbf59af5c0d92506))
* **outcome-ledger:** record one learning outcome per task completion behind a preview flag ([#2081](https://github.com/teamupstart/mission-control/issues/2081)) ([5e7162a](https://github.com/teamupstart/mission-control/commit/5e7162a55cb9eb8fdfac5954e063fa3ccfa8dd4b))
* **residents:** expose loop schedules through mission_settings ([dc02965](https://github.com/teamupstart/mission-control/commit/dc029659d02a44aab8e8c892541ef792204e1171))
* **residents:** fall back to a second harness, model and effort (preview) ([#2177](https://github.com/teamupstart/mission-control/issues/2177)) ([cbed5f8](https://github.com/teamupstart/mission-control/commit/cbed5f80f29fdbd329e7bc2ea433bbb2f428930b))
* **residents:** give Agent Shepherd the reference name Shepherd ([#2052](https://github.com/teamupstart/mission-control/issues/2052)) ([2f03c07](https://github.com/teamupstart/mission-control/commit/2f03c07c280609c955f3038bf3ccbf0da5c35f64))
* **residents:** link the selected Persona to its Library page ([#2027](https://github.com/teamupstart/mission-control/issues/2027)) ([4ef7f27](https://github.com/teamupstart/mission-control/commit/4ef7f274e5a45530c6ed4507cba04bac8f2d0618))
* **residents:** make the resident loop optional with an on-call mode ([#2145](https://github.com/teamupstart/mission-control/issues/2145)) ([8258eef](https://github.com/teamupstart/mission-control/commit/8258eefe3611bfc7eb4b491004eb7fac5d1a6f36))
* **residents:** ship Codex fallbacks for built-in residents ([#2219](https://github.com/teamupstart/mission-control/issues/2219)) ([fa33a4f](https://github.com/teamupstart/mission-control/commit/fa33a4fa6f8ceaccb83b3f27bac833605ae9c5bd))
* **service:** run the daemon and Foreman as opt-in per-user background services ([#2240](https://github.com/teamupstart/mission-control/issues/2240)) ([db8d2d8](https://github.com/teamupstart/mission-control/commit/db8d2d84b264c8caf92854c36746dc18b0d3bb51))
* **settings:** add a guided tours gallery to Setup ([#2223](https://github.com/teamupstart/mission-control/issues/2223)) ([bc3177d](https://github.com/teamupstart/mission-control/commit/bc3177da44b9e83ec9f8b76bfd3a3c0e51b9f088))
* **settings:** organize Display settings into overview hub and sub-panels ([#2381](https://github.com/teamupstart/mission-control/issues/2381)) ([d7a38ad](https://github.com/teamupstart/mission-control/commit/d7a38ad5746c0eceddd6e0ddbabe708f7da6677d))
* **setup:** ask pattern decisions one at a time and record them in AGENTS.md ([#2287](https://github.com/teamupstart/mission-control/issues/2287)) ([d06abdd](https://github.com/teamupstart/mission-control/commit/d06abdd394c9c840f00da47ab1d2fa9daac128b9))
* **setup:** cover every code package, one set a run ([#2299](https://github.com/teamupstart/mission-control/issues/2299)) ([d38b282](https://github.com/teamupstart/mission-control/commit/d38b282acbce26647cc3efd41f529411c440d603))
* **setup:** discover every package set with read-only subagents ([#2311](https://github.com/teamupstart/mission-control/issues/2311)) ([03e182c](https://github.com/teamupstart/mission-control/commit/03e182c08519f6497539b4bb9fd85f6b833fcf84))
* **setup:** trust Mission Control MCP tools in Gemini (Antigravity) sessions ([#2298](https://github.com/teamupstart/mission-control/issues/2298)) ([20873a5](https://github.com/teamupstart/mission-control/commit/20873a57a90e49595976917765ec7ce6efb16c4b))
* **skills:** add the setup skill for AGENTS.md, repo facts and the memory layout (FR-03 phase 1) ([#2170](https://github.com/teamupstart/mission-control/issues/2170)) ([6b1bfdd](https://github.com/teamupstart/mission-control/commit/6b1bfdd5a9f3adee20d17840ced4a1e121d3d5b8))
* **skills:** default to session-scoped delivery ([#2203](https://github.com/teamupstart/mission-control/issues/2203)) ([1ab0e2d](https://github.com/teamupstart/mission-control/commit/1ab0e2d122a7ac0fd9728606c8cb1f3d3fa74962))
* **skills:** give each Claude session its own skill folder behind the session-scoped-skills preview ([#2118](https://github.com/teamupstart/mission-control/issues/2118)) ([52b5436](https://github.com/teamupstart/mission-control/commit/52b54369292985b9e8371beac6cf441f35309f94))
* **skills:** give each Codex session its own skill folder behind the session-scoped-skills preview ([#2164](https://github.com/teamupstart/mission-control/issues/2164)) ([e497b82](https://github.com/teamupstart/mission-control/commit/e497b827cb91ce52d6f667790afc0c475b3a4750))
* **skills:** give Pi and Gemini CLI sessions their own skill folder behind the session-scoped-skills preview ([#2144](https://github.com/teamupstart/mission-control/issues/2144)) ([cbf26c5](https://github.com/teamupstart/mission-control/commit/cbf26c509e6c3cb981b24a145ea576fdb9ec3d74))
* **skills:** preserve reviewed pull request writing instructions ([#2226](https://github.com/teamupstart/mission-control/issues/2226)) ([fded21c](https://github.com/teamupstart/mission-control/commit/fded21ca936db3b6cbdc7e9090d69c16b507b1ad))
* **skills:** stop installing skills globally behind the session-scoped-skills preview ([#2195](https://github.com/teamupstart/mission-control/issues/2195)) ([3d1edd2](https://github.com/teamupstart/mission-control/commit/3d1edd268b564b26c47b81e85ff6acdffbfaf977))
* **tasks:** offer optional source closure when deleting backlog tasks ([#2350](https://github.com/teamupstart/mission-control/issues/2350)) ([8e16423](https://github.com/teamupstart/mission-control/commit/8e164237b11cb81c6cf52381cab4576632c40930))
* **trust:** fix missing trust in place from the dispatch form ([#2241](https://github.com/teamupstart/mission-control/issues/2241)) ([23c2366](https://github.com/teamupstart/mission-control/commit/23c2366ef87e77e16b1f882baa8e08227557ede5))
* **trust:** make trusted folders the default for new installs and offer them once on upgrade ([#2324](https://github.com/teamupstart/mission-control/issues/2324)) ([36823f2](https://github.com/teamupstart/mission-control/commit/36823f25452f819a5af27ef6b2ec35138674470a))
* **trust:** tag repositories that arrive in a trusted folder as new, behind the trusted-folders preview ([#2284](https://github.com/teamupstart/mission-control/issues/2284)) ([074b5db](https://github.com/teamupstart/mission-control/commit/074b5db053df2b744fca32c65b20b3756f9e1c2c))
* **trust:** trust a whole folder from Settings &gt; Trust behind the trusted-folders preview ([#2249](https://github.com/teamupstart/mission-control/issues/2249)) ([882adde](https://github.com/teamupstart/mission-control/commit/882adde045f76db44c1563f9a3483bba8e2b6986))
* **trust:** trust and stop trusting a whole folder behind the trusted-folders preview ([#2236](https://github.com/teamupstart/mission-control/issues/2236)) ([dcb27d1](https://github.com/teamupstart/mission-control/commit/dcb27d12b0d527955b59b77a906cea5fb9a60c0f))
* **voice:** accept switch to and swap to as focus command verbs ([#2059](https://github.com/teamupstart/mission-control/issues/2059)) ([a328b88](https://github.com/teamupstart/mission-control/commit/a328b88ad24801f0dae00e64e1b1498b4dec9e61))
* **voice:** add 0.5-second and 1-second cancel window choices ([#2333](https://github.com/teamupstart/mission-control/issues/2333)) ([981d830](https://github.com/teamupstart/mission-control/commit/981d830dcc5cfb3123639b9aa7283b217332725a))
* **voice:** add a spoken reply speed slider ([#2229](https://github.com/teamupstart/mission-control/issues/2229)) ([6e4c03e](https://github.com/teamupstart/mission-control/commit/6e4c03ed52478aff594df0b4a5f21f572d9a8fe4))
* **voice:** add private form conversations and provider fallback ([#2242](https://github.com/teamupstart/mission-control/issues/2242)) ([ea25746](https://github.com/teamupstart/mission-control/commit/ea257467fac20d6b526389dd5e0da511f3ab9f66))
* **voice:** add private speech activity for form capture ([#2243](https://github.com/teamupstart/mission-control/issues/2243)) ([186c4b1](https://github.com/teamupstart/mission-control/commit/186c4b1f87e2689295da763c39ee605632dfd673))
* **voice:** add push-to-talk conversations with running sessions ([#2328](https://github.com/teamupstart/mission-control/issues/2328)) ([3b1bb0c](https://github.com/teamupstart/mission-control/commit/3b1bb0cd5b94774a223471e513f3b1edfcbbee3e))
* **voice:** answer a Reply with a reply or a follow-up task, as a report is (Phase 4) ([#2152](https://github.com/teamupstart/mission-control/issues/2152)) ([130f97e](https://github.com/teamupstart/mission-control/commit/130f97ebef74b678596ad56e8a1426711c492350))
* **voice:** custom words that voice writes correctly (preview) ([#2185](https://github.com/teamupstart/mission-control/issues/2185)) ([25287c9](https://github.com/teamupstart/mission-control/commit/25287c968f5e8cc3147c7468c53280681a54448b))
* **voice:** default the inbox Replies scope to spoken requests where none is stored ([#2272](https://github.com/teamupstart/mission-control/issues/2272)) ([ea5b149](https://github.com/teamupstart/mission-control/commit/ea5b1492ff3ca0b046b8eb5eef1f984f6d42ef0f))
* **voice:** file unspoken voice replies in an inbox Replies section (Phase 2) ([#2135](https://github.com/teamupstart/mission-control/issues/2135)) ([68a0286](https://github.com/teamupstart/mission-control/commit/68a0286b4c2b527100e33ccde2550f2479a1b013))
* **voice:** fill and submit selected Inbox reviews by voice ([#2291](https://github.com/teamupstart/mission-control/issues/2291)) ([541853c](https://github.com/teamupstart/mission-control/commit/541853cbc80dee62137c9c9c999cea09b5901eef))
* **voice:** fill the focused inbox card without a call sign (voice-card-fill preview) ([#2129](https://github.com/teamupstart/mission-control/issues/2129)) ([5fca7db](https://github.com/teamupstart/mission-control/commit/5fca7dbb5afa2ca77b2418713a5cc394472e167b))
* **voice:** fill the single-task Dispatch draft by voice ([#2265](https://github.com/teamupstart/mission-control/issues/2265)) ([fcf80c5](https://github.com/teamupstart/mission-control/commit/fcf80c543708549f4964f34a132ad1c01e8673df))
* **voice:** focus a session by voice (phase 1) ([#2050](https://github.com/teamupstart/mission-control/issues/2050)) ([94d3428](https://github.com/teamupstart/mission-control/commit/94d3428f284ea1a2455d91f6d4dc2110c8db9d90))
* **voice:** focus a session by voice (phase 2) ([#2057](https://github.com/teamupstart/mission-control/issues/2057)) ([3b4f046](https://github.com/teamupstart/mission-control/commit/3b4f04663bbb000463f8665bd0a366a9b2cc9dd9))
* **voice:** hands-on voice practice tour with a scripted practice agent ([#2103](https://github.com/teamupstart/mission-control/issues/2103)) ([8f04794](https://github.com/teamupstart/mission-control/commit/8f047942caf77fd0e40183db80a39de37020cd3b))
* **voice:** hold spoken replies during a call and play them from the tray ([#2127](https://github.com/teamupstart/mission-control/issues/2127)) ([b70c2ae](https://github.com/teamupstart/mission-control/commit/b70c2ae450f4db500ac55f39f11aaa8bdad709f5))
* **voice:** jump to visible settings and open Achievements by voice ([#2304](https://github.com/teamupstart/mission-control/issues/2304)) ([6b2d431](https://github.com/teamupstart/mission-control/commit/6b2d431632da5cc26692fe89a4b8bd94ea74339e))
* **voice:** keep a local text log of what voice heard ([#2021](https://github.com/teamupstart/mission-control/issues/2021)) ([8e2c1a7](https://github.com/teamupstart/mission-control/commit/8e2c1a71e3b6adb07fb247e193159d27b620e11c))
* **voice:** keep opening speech when qualified Always-on listeners interrupt replies ([#2368](https://github.com/teamupstart/mission-control/issues/2368)) ([0152857](https://github.com/teamupstart/mission-control/commit/015285762d5409da74c7c01ad533c3340ce8ce98))
* **voice:** let users choose how sessions address them ([#2233](https://github.com/teamupstart/mission-control/issues/2233)) ([bfa62c0](https://github.com/teamupstart/mission-control/commit/bfa62c0b529f27e35f27cfa2328a9ca0beb8f2e8))
* **voice:** open the Inbox by voice ([#2225](https://github.com/teamupstart/mission-control/issues/2225)) ([55ddaa3](https://github.com/teamupstart/mission-control/commit/55ddaa3b0535a7bbb7b4aeed51d2e12916d77cab))
* **voice:** organize Names & routing settings into section pills ([#2360](https://github.com/teamupstart/mission-control/issues/2360)) ([4c0e3d3](https://github.com/teamupstart/mission-control/commit/4c0e3d34def40e5c1c1bc5f4d9bdcf6ee0a36252))
* **voice:** resend a lost voice message by saying "send that to Luna" ([#2048](https://github.com/teamupstart/mission-control/issues/2048)) ([513a353](https://github.com/teamupstart/mission-control/commit/513a353aa96b35567282eba5c8fba152e85631d2))
* **voice:** say the agent's call sign before every spoken reply ([#2078](https://github.com/teamupstart/mission-control/issues/2078)) ([adbd982](https://github.com/teamupstart/mission-control/commit/adbd982a026a8ed6993d7496209a3719a8990547))
* **voice:** select Dispatch model and effort from speech ([#2292](https://github.com/teamupstart/mission-control/issues/2292)) ([3b6af06](https://github.com/teamupstart/mission-control/commit/3b6af06e804fa4a7d712345762e6b679cf4d583c))
* **voice:** show the active speaker and optional live captions ([#2246](https://github.com/teamupstart/mission-control/issues/2246)) ([1117c88](https://github.com/teamupstart/mission-control/commit/1117c88b7296e09680f8137308c2b33ebf14cc48))
* **voice:** split Spoken replies settings into section tabs ([#2340](https://github.com/teamupstart/mission-control/issues/2340)) ([544a65c](https://github.com/teamupstart/mission-control/commit/544a65c9d221c2c21b259044c51384ed8bac2c0c))
* **voice:** spoken answer length with sentence-by-sentence playback (Phase 3) ([#2151](https://github.com/teamupstart/mission-control/issues/2151)) ([dd2f8e3](https://github.com/teamupstart/mission-control/commit/dd2f8e30f9fa6d09feb7f77883990008d9b57947))
* **voice:** start or switch push-to-talk conversations with “Sidekick, let’s talk” ([#2343](https://github.com/teamupstart/mission-control/issues/2343)) ([5a4c407](https://github.com/teamupstart/mission-control/commit/5a4c4076e699c051d16e31951e4076c56705c242))
* **voice:** steer busy conversation turns and announce work outcomes ([#2365](https://github.com/teamupstart/mission-control/issues/2365)) ([f79c5e7](https://github.com/teamupstart/mission-control/commit/f79c5e7fbee22692eaae7708d0408535e38d95cf))
* **voice:** submit Dispatch drafts by command or countdown ([#2277](https://github.com/teamupstart/mission-control/issues/2277)) ([217951c](https://github.com/teamupstart/mission-control/commit/217951c48b3d9e3958048c6ebdac4c6096ec4bcf))
* **voice:** turn nine voice previews on by default ([#2303](https://github.com/teamupstart/mission-control/issues/2303)) ([8edf464](https://github.com/teamupstart/mission-control/commit/8edf46415f3ea4f5d2c271a78f8522bed58707bc))
* **workflows:** add opt-in automatic recovery for Local Inspector ([#2366](https://github.com/teamupstart/mission-control/issues/2366)) ([a1688a9](https://github.com/teamupstart/mission-control/commit/a1688a94d34dd86f0b83fcdbae66f79ea4e9dd29))
* **workflows:** add per-judge repair limits ([#2250](https://github.com/teamupstart/mission-control/issues/2250)) ([82eddfa](https://github.com/teamupstart/mission-control/commit/82eddfac2205b4edebc3f20ce0be4176172f5eaa))
* **workflows:** let the owning session recover a blocked run ([#2254](https://github.com/teamupstart/mission-control/issues/2254)) ([89756e6](https://github.com/teamupstart/mission-control/commit/89756e6454314266b8bdfc18e4ef61ce3c08cb18))
* **workflows:** make repair round grants operator-only for agents in headless mode ([#2309](https://github.com/teamupstart/mission-control/issues/2309)) ([68b9e16](https://github.com/teamupstart/mission-control/commit/68b9e160bafada24653fe724726fed6708b7866a))
* **workflows:** plan bounded Local Inspector reviews from sealed Git objects ([#2339](https://github.com/teamupstart/mission-control/issues/2339)) ([7d4adc3](https://github.com/teamupstart/mission-control/commit/7d4adc39a99fea5e4cc6a8ef5f21f781d1486a0f))
* **workflows:** run bounded Local Inspector calls with one aggregate verdict ([#2358](https://github.com/teamupstart/mission-control/issues/2358)) ([8bf2b1d](https://github.com/teamupstart/mission-control/commit/8bf2b1d6d9abf78723472738ea28209f48f46b4f))
* **worktrees:** automatic env files for each lease, lease-owned slot state phase 3 ([#2088](https://github.com/teamupstart/mission-control/issues/2088)) ([#2150](https://github.com/teamupstart/mission-control/issues/2150)) ([31c2013](https://github.com/teamupstart/mission-control/commit/31c2013d98e7f8a99606a245f3949641ee5dc942))
* **worktrees:** clean up worktrees automatically as tasks ship ([#2312](https://github.com/teamupstart/mission-control/issues/2312)) ([6860712](https://github.com/teamupstart/mission-control/commit/6860712c29257bc7b764b02cd0fd8b88fcc114a4))
* **worktrees:** default to lease-owned slot state ([#2301](https://github.com/teamupstart/mission-control/issues/2301)) ([b5a55f8](https://github.com/teamupstart/mission-control/commit/b5a55f8bc0964c2bf66f9f50db28b9ee60046156))
* **worktrees:** lead Worktrees settings with tunable policy and drop the Treehouse section ([#2071](https://github.com/teamupstart/mission-control/issues/2071)) ([4446984](https://github.com/teamupstart/mission-control/commit/44469842986c5f2b10178871fb6e59e690e126cc))
* **worktrees:** lease-owned slot state preview, phase 1 ([#2088](https://github.com/teamupstart/mission-control/issues/2088)) ([#2121](https://github.com/teamupstart/mission-control/issues/2121)) ([5fcb661](https://github.com/teamupstart/mission-control/commit/5fcb6612d58f6fc7ee5ad55c28a9040a61c5f28d))
* **worktrees:** lease-owned slot state preview, phase 2: self-healing slots and proved check results ([#2088](https://github.com/teamupstart/mission-control/issues/2088)) ([#2153](https://github.com/teamupstart/mission-control/issues/2153)) ([898ae40](https://github.com/teamupstart/mission-control/commit/898ae401cd14cd0e0ed7c2757ebd16225e01f668))
* **worktrees:** review and remove leftover checkouts from Settings ([#2068](https://github.com/teamupstart/mission-control/issues/2068)) ([4d4bbb1](https://github.com/teamupstart/mission-control/commit/4d4bbb1477fbd97f459df3eb6082fca93d3af4bf))


### Bug Fixes

* **actions:** refuse a menu walk for copy-mode before reading the screen ([#2146](https://github.com/teamupstart/mission-control/issues/2146)) ([5f2bf5f](https://github.com/teamupstart/mission-control/commit/5f2bf5f3a8a1f1379efbc1ecf3685a425854cf9d))
* **backlog:** filter hibernated tasks when searching in backlog ([#2378](https://github.com/teamupstart/mission-control/issues/2378)) ([a1f8a46](https://github.com/teamupstart/mission-control/commit/a1f8a46fcd5221bc1a5cb79093e4b5ab7f53bc96))
* **backlog:** show the matched task text on cards the search keeps for it ([#2098](https://github.com/teamupstart/mission-control/issues/2098)) ([f57288d](https://github.com/teamupstart/mission-control/commit/f57288dd1ecba9a84337780526bf5b3410013782))
* **checks:** serialize Git fallback worktree registrations per repository ([#2116](https://github.com/teamupstart/mission-control/issues/2116)) ([c9f608d](https://github.com/teamupstart/mission-control/commit/c9f608d7ebace38b6ede4ff73b711ba9a65bb39d))
* **checks:** stop a reused inode number passing for a file Git checked out ([#2161](https://github.com/teamupstart/mission-control/issues/2161)) ([606487e](https://github.com/teamupstart/mission-control/commit/606487e9731631b76777e68ff269ff372f4952cb))
* **ci:** run the pull request title check on pull_request ([#2276](https://github.com/teamupstart/mission-control/issues/2276)) ([437ce77](https://github.com/teamupstart/mission-control/commit/437ce7744f871fd3c524ea475f5085a1467fb026))
* **cli:** correct mctl refusal messages ([#2346](https://github.com/teamupstart/mission-control/issues/2346)) ([6299e1a](https://github.com/teamupstart/mission-control/commit/6299e1a1b5899060a00f957d5545c440c4b2ac4f))
* **cli:** report already-ended tasks in kill and complete ([#2353](https://github.com/teamupstart/mission-control/issues/2353)) ([83ee2ee](https://github.com/teamupstart/mission-control/commit/83ee2ee886141af58f618af0750b7fcf469bf714))
* **cli:** show launch effort in mctl ls ([#2348](https://github.com/teamupstart/mission-control/issues/2348)) ([dd425e4](https://github.com/teamupstart/mission-control/commit/dd425e43614d26a897892478941fa8cc604a1fbb))
* **cli:** show the real task title in mctl run previews ([#2347](https://github.com/teamupstart/mission-control/issues/2347)) ([1b663c1](https://github.com/teamupstart/mission-control/commit/1b663c12883f61fe8b5bb11b7d306b96a5bfd7ff))
* **cli:** use catalog model labels across mctl ([#2349](https://github.com/teamupstart/mission-control/issues/2349)) ([f270370](https://github.com/teamupstart/mission-control/commit/f2703708ad4297653b591ea21ba58672d443abe6))
* **copilot:** allow daily wakes outside active hours by default ([#2248](https://github.com/teamupstart/mission-control/issues/2248)) ([282e50f](https://github.com/teamupstart/mission-control/commit/282e50ff83c044ae7a044702256afdd29f3f57b3))
* **copilot:** keep tool search so native connectors load on demand ([#2325](https://github.com/teamupstart/mission-control/issues/2325)) ([52c7ac1](https://github.com/teamupstart/mission-control/commit/52c7ac1cc90947f63201389a76ab39a661809ee0))
* **daemon:** checkpoint and sync the SQLite log off the event loop ([#2183](https://github.com/teamupstart/mission-control/issues/2183)) ([3c09bc1](https://github.com/teamupstart/mission-control/commit/3c09bc1116c4cc1030dbe822260a76fee164a877))
* **daemon:** stop check lease recovery from holding back the listener ([#1644](https://github.com/teamupstart/mission-control/issues/1644)) ([31051f6](https://github.com/teamupstart/mission-control/commit/31051f634b4dfe651313edb3861f3076f442f5bd))
* **dashboard:** drop the files-in-place sentence from the Complete dialog ([#2023](https://github.com/teamupstart/mission-control/issues/2023)) ([c577157](https://github.com/teamupstart/mission-control/commit/c577157b3326c16287e51a864bb7fe9cbb12bd13))
* **deps:** update the agent SDKs and keep Claude MCP delivery on the command line ([#2075](https://github.com/teamupstart/mission-control/issues/2075)) ([660b716](https://github.com/teamupstart/mission-control/commit/660b716eb50aace49d60967a945a41a5c46bb6cd))
* **discovery:** keep SDK checkout reads off the daemon main loop ([#2062](https://github.com/teamupstart/mission-control/issues/2062)) ([8657c61](https://github.com/teamupstart/mission-control/commit/8657c61d27a432d0b4b7f032eda2b6af3dc60e7f))
* **distribution:** skip an older main commit's alpha instead of failing the signing guard ([#2155](https://github.com/teamupstart/mission-control/issues/2155)) ([e37d835](https://github.com/teamupstart/mission-control/commit/e37d835d65c3f18ddfb9371d8e191de1c5594613))
* **e2e:** keep fixture daemons off the disk on Linux, and fix the loop-watchdog stall-profile flake ([#2214](https://github.com/teamupstart/mission-control/issues/2214)) ([e19d9a3](https://github.com/teamupstart/mission-control/commit/e19d9a3c9cd4aff04c37bc01b17f63fa78644262))
* **foreman:** judge ship, bugfix and workflow chat completions by their diff ([#2028](https://github.com/teamupstart/mission-control/issues/2028)) ([ab29309](https://github.com/teamupstart/mission-control/commit/ab293096bca94e0f1a889831ef7d0379e05f3117))
* **gemini:** confirm live permission mode changes ([#2264](https://github.com/teamupstart/mission-control/issues/2264)) ([374913e](https://github.com/teamupstart/mission-control/commit/374913ec22267340eb1343f32b52b4511291cc10))
* **gemini:** start dispatched sessions in native Auto mode ([#2245](https://github.com/teamupstart/mission-control/issues/2245)) ([de8656e](https://github.com/teamupstart/mission-control/commit/de8656e1f9b91273e54d61db7c24eee50f226532))
* **headless:** let a home session follow and message any task in the inbox ([#2354](https://github.com/teamupstart/mission-control/issues/2354)) ([bf3b3d2](https://github.com/teamupstart/mission-control/commit/bf3b3d289c41eb8e0e531881f70bfdafb5cd37a3))
* **headless:** list only what a person owes in Needs you, using the dashboard's rule ([#2206](https://github.com/teamupstart/mission-control/issues/2206)) ([b53e772](https://github.com/teamupstart/mission-control/commit/b53e7723bf2d65c5393d8c5864b60355c36659f0))
* **headless:** make start_dispatch's brief the work to do, not the go-ahead ([#2204](https://github.com/teamupstart/mission-control/issues/2204)) ([c352994](https://github.com/teamupstart/mission-control/commit/c35299475af964b8a72ef3202f43809721d0e21a))
* **inbox:** close on the last answer and account for released cards in CI ([#2315](https://github.com/teamupstart/mission-control/issues/2315)) ([57a347b](https://github.com/teamupstart/mission-control/commit/57a347bf768d3c422383954a2ba6d8b79b8a5dd4))
* **inbox:** fix two flaky e2e specs at their cause ([#2049](https://github.com/teamupstart/mission-control/issues/2049)) ([d2c3658](https://github.com/teamupstart/mission-control/commit/d2c3658a27452973afa379fafd83860ab534910a))
* **inbox:** make Mark read a report's default and move on with Cmd+Enter ([#2111](https://github.com/teamupstart/mission-control/issues/2111)) ([8f4b832](https://github.com/teamupstart/mission-control/commit/8f4b832e5bcdd7cd2c37e4b0f0d1f8668c1f5505))
* **inbox:** open mock-up links in plan and decisions forms in Files ([#2142](https://github.com/teamupstart/mission-control/issues/2142)) ([53e6c09](https://github.com/teamupstart/mission-control/commit/53e6c092764ac8567e2669b4e21c88c0d22433a5))
* **inbox:** restore replies to running Copilot ([#2351](https://github.com/teamupstart/mission-control/issues/2351)) ([48b4982](https://github.com/teamupstart/mission-control/commit/48b4982f03cffca6f90d4f3778c777ad53fa8382))
* **inbox:** send report replies with Command+Enter ([#2039](https://github.com/teamupstart/mission-control/issues/2039)) ([a8f7ebf](https://github.com/teamupstart/mission-control/commit/a8f7ebfa527c3691d4d9ef2ae3d1fdd833b874e2))
* **inbox:** show Copilot's filed questions ([#2307](https://github.com/teamupstart/mission-control/issues/2307)) ([102adf8](https://github.com/teamupstart/mission-control/commit/102adf87ee5aa324d3a255d7014d59ca30b8fa33))
* **inbox:** step the inbox list with the up and down arrows from anywhere in it ([#2182](https://github.com/teamupstart/mission-control/issues/2182)) ([38418da](https://github.com/teamupstart/mission-control/commit/38418da9697ca25482ea11e4d0e18b18679068b3))
* **inbox:** summarize intent changes before approval ([#2220](https://github.com/teamupstart/mission-control/issues/2220)) ([05066fc](https://github.com/teamupstart/mission-control/commit/05066fca5e683dd04a6281767f7de4212366e069))
* **inspector:** read a window of a repository file over 1 MiB ([#2156](https://github.com/teamupstart/mission-control/issues/2156)) ([f8da411](https://github.com/teamupstart/mission-control/commit/f8da411d51b79fd9e52046b6af9a357c73baa20d))
* **inspector:** recognize long-context model families when sizing diffs ([#2295](https://github.com/teamupstart/mission-control/issues/2295)) ([8c3f68b](https://github.com/teamupstart/mission-control/commit/8c3f68b6b8903527d0b6a44daae4df745dd534e0))
* **inspector:** restore repository-confined startup on current Codex ([#2227](https://github.com/teamupstart/mission-control/issues/2227)) ([42e0bcc](https://github.com/teamupstart/mission-control/commit/42e0bccf6517e65ed4898144b29df82779828f55))
* **inspector:** retry a Local Inspector review once when its copied login is revoked ([#2128](https://github.com/teamupstart/mission-control/issues/2128)) ([502ee75](https://github.com/teamupstart/mission-control/commit/502ee759b5d636f927e54a01606ed8472872a367))
* **intent:** render intent card text as Markdown and keep subagent hand-backs off it ([#2173](https://github.com/teamupstart/mission-control/issues/2173)) ([8e74412](https://github.com/teamupstart/mission-control/commit/8e744120d8ebc35d91bd8f0149847924af2ae46f))
* **launcher:** look the task up when the confirm reply is lost instead of reporting the daemon down ([#2216](https://github.com/teamupstart/mission-control/issues/2216)) ([53b2a61](https://github.com/teamupstart/mission-control/commit/53b2a6195ae909a85a6ddc273cc75c825ac91de9))
* **llm:** shut claude.ai connectors and MCP out of SDK one-shots ([#1650](https://github.com/teamupstart/mission-control/issues/1650)) ([d87797d](https://github.com/teamupstart/mission-control/commit/d87797dc481c703a731b2f152994359ae8ec498f))
* **managed-episodes:** release a resume receipt whose terminal guard exited ([#2070](https://github.com/teamupstart/mission-control/issues/2070)) ([#2100](https://github.com/teamupstart/mission-control/issues/2100)) ([49991ef](https://github.com/teamupstart/mission-control/commit/49991ef62a20c87b4f872db0a0c2f4a13ff8e114))
* **mctl:** list only implemented commands in help ([#2251](https://github.com/teamupstart/mission-control/issues/2251)) ([6d7141a](https://github.com/teamupstart/mission-control/commit/6d7141a2df4489213b8bf0f19c43eff4909aa509))
* **models:** resolve Codex Sol defaults from the live catalog ([#2067](https://github.com/teamupstart/mission-control/issues/2067)) ([4aeeab5](https://github.com/teamupstart/mission-control/commit/4aeeab5de6854423f85b3ce8f90a9ed6d2b69d20))
* **mod:** stop the start_dispatch nudge firing on prompts about Mission Control itself ([#2279](https://github.com/teamupstart/mission-control/issues/2279)) ([da6cff7](https://github.com/teamupstart/mission-control/commit/da6cff7663fff9d6c39352f525774463b7d8634e))
* **registry:** keep notification-only prompts from abandoning a merge ([#1647](https://github.com/teamupstart/mission-control/issues/1647)) ([8e62431](https://github.com/teamupstart/mission-control/commit/8e624317a1723560781a869d02bfe1f3116f26cb))
* **residents:** allow fallback with native MCP sources ([#2244](https://github.com/teamupstart/mission-control/issues/2244)) ([535f745](https://github.com/teamupstart/mission-control/commit/535f7459b4fa95e4a1e87042b3504e99ea766c85))
* **residents:** default to native MCP sources and restore Copilot tools on Codex fallback ([#2268](https://github.com/teamupstart/mission-control/issues/2268)) ([3f985bc](https://github.com/teamupstart/mission-control/commit/3f985bcee8bfd6835e5743177ff659ffb909b855))
* **residents:** draw the Resident name with call sign preview only while voice listens ([#2076](https://github.com/teamupstart/mission-control/issues/2076)) ([ed8a8f7](https://github.com/teamupstart/mission-control/commit/ed8a8f70ba3daa89574446b95b064224e48a6b37))
* **residents:** drop the mode chip from the Profiles list so Launch stays on the row ([#2169](https://github.com/teamupstart/mission-control/issues/2169)) ([cbf43c4](https://github.com/teamupstart/mission-control/commit/cbf43c482dadbb2663427c0eddd0480d32e80f6d))
* **residents:** explain blocked fallbacks and accept reordered Claude write roots ([#2238](https://github.com/teamupstart/mission-control/issues/2238)) ([8ac8a35](https://github.com/teamupstart/mission-control/commit/8ac8a352f9fda8d54200528c46daad543c3b35e9))
* **residents:** keep an unknown fixed-part baseline unknown until a turn is answered ([#2370](https://github.com/teamupstart/mission-control/issues/2370)) ([f2a29be](https://github.com/teamupstart/mission-control/commit/f2a29be23ad2211946a67fc3df218f8e66f47f10))
* **residents:** measure the request before a resident starts and explain every refused turn ([#2364](https://github.com/teamupstart/mission-control/issues/2364)) ([e280fe9](https://github.com/teamupstart/mission-control/commit/e280fe970b3b839e7280dabb95d13b2f6c2e54ee))
* **residents:** preserve authorized access and close replaced sessions on fallback and return ([#2224](https://github.com/teamupstart/mission-control/issues/2224)) ([2bcc2b2](https://github.com/teamupstart/mission-control/commit/2bcc2b28035db9dfea51b21ff0eec2a413cc0e7f))
* **residents:** reopen or relaunch residents after an unexpected exit ([#2167](https://github.com/teamupstart/mission-control/issues/2167)) ([e5ad70e](https://github.com/teamupstart/mission-control/commit/e5ad70e9edbee6c404fac060e457f98ecee96933))
* **residents:** save when switching to the fallback harness ([#2209](https://github.com/teamupstart/mission-control/issues/2209)) ([5797e23](https://github.com/teamupstart/mission-control/commit/5797e23f8509bbb28be7d93b6c7c5a5864172013))
* **residents:** trigger Codex fallback on Claude weekly limits ([#2208](https://github.com/teamupstart/mission-control/issues/2208)) ([6ae24f4](https://github.com/teamupstart/mission-control/commit/6ae24f4fbe58c38b96421666e0d447f97e58ab0e))
* **sdk:** publish a session's binding before its process scan ([#1645](https://github.com/teamupstart/mission-control/issues/1645)) ([b282bc5](https://github.com/teamupstart/mission-control/commit/b282bc5b51ae8fbbff44a4305c799308059820c3))
* **security:** remediate 1 vulnerability ([#2056](https://github.com/teamupstart/mission-control/issues/2056)) ([c1f16a3](https://github.com/teamupstart/mission-control/commit/c1f16a30f70fc4d2433f5409bc5b3e8827906e37))
* **security:** remediate 3 vulnerabilities ([#2037](https://github.com/teamupstart/mission-control/issues/2037)) ([75eb907](https://github.com/teamupstart/mission-control/commit/75eb9070334fb0c3c521269013be12c24181a74c))
* **server:** encode Claude project dirs exactly, settle cancelled ensemble members, and report a stopped rev-parse as unanswered ([#1648](https://github.com/teamupstart/mission-control/issues/1648)) ([45bde3c](https://github.com/teamupstart/mission-control/commit/45bde3c47342b436c896745fe2d356e0346c820b))
* **server:** hold idle keep-alive sockets, share one setup round, and quiet the listener warning ([#1649](https://github.com/teamupstart/mission-control/issues/1649)) ([578e917](https://github.com/teamupstart/mission-control/commit/578e91758eb389bc40473dd73ac0824e3c9dc647))
* **sessions:** tell every session to declare background waits with report_awaiting ([#2122](https://github.com/teamupstart/mission-control/issues/2122)) ([a477c83](https://github.com/teamupstart/mission-control/commit/a477c8324deb77cf67ee3eb99545dd071611c60d))
* **settings:** keep name prompt acknowledgement out of preference writes ([#2237](https://github.com/teamupstart/mission-control/issues/2237)) ([783c319](https://github.com/teamupstart/mission-control/commit/783c3192f0278fa6703f0eb0be3a483502aa3ddf))
* **shaping:** render the Task context card on Claude sessions ([#2054](https://github.com/teamupstart/mission-control/issues/2054)) ([b0a4f82](https://github.com/teamupstart/mission-control/commit/b0a4f82d8dc301bd0e86eccecf545cda99721004))
* **skills:** reconcile the real skills folders when MISSION_HOME is the default state dir ([#2188](https://github.com/teamupstart/mission-control/issues/2188)) ([0e556d1](https://github.com/teamupstart/mission-control/commit/0e556d15d1f4d613433d09c4930d1c4d6666f376))
* stabilize WAL assertions and artifact rollback ([#2297](https://github.com/teamupstart/mission-control/issues/2297)) ([eeb5361](https://github.com/teamupstart/mission-control/commit/eeb5361cc9258712824c65d31d6a56ef78619594))
* **storage:** keep root-files-first walks that overlap a database write ([#2149](https://github.com/teamupstart/mission-control/issues/2149)) ([07dcf71](https://github.com/teamupstart/mission-control/commit/07dcf71baa040822ad556da344c6e6defefb43d4))
* sync inbox question dismissals with session attention indicators ([#2288](https://github.com/teamupstart/mission-control/issues/2288)) ([2ab9fcb](https://github.com/teamupstart/mission-control/commit/2ab9fcbc72b0cb6228a24317278522af786ac0f7))
* **telemetry:** bound scheduled retention work under load ([#2024](https://github.com/teamupstart/mission-control/issues/2024)) ([f342f1b](https://github.com/teamupstart/mission-control/commit/f342f1ba225f0a80a185d19bfe6a097e8de7b99e))
* **test:** mock Keychain for packaged Electron launches ([#2357](https://github.com/teamupstart/mission-control/issues/2357)) ([fa73acb](https://github.com/teamupstart/mission-control/commit/fa73acb43d9e90a271015c13fc9fc188edfaba5d))
* **tours:** tell the truth about on-call residents in Meet your residents ([#2160](https://github.com/teamupstart/mission-control/issues/2160)) ([25432f6](https://github.com/teamupstart/mission-control/commit/25432f6245f83bff44fad0aca7fdb45aad7db3a5))
* **trust:** confirm a folder's scope against a fresh scan before trusting it ([#2273](https://github.com/teamupstart/mission-control/issues/2273)) ([e3c82b9](https://github.com/teamupstart/mission-control/commit/e3c82b9dbdf7bcf8212e64811b01c564ee5c054f))
* **trust:** refresh Add repositories when the window regains focus ([#2232](https://github.com/teamupstart/mission-control/issues/2232)) ([f1dc043](https://github.com/teamupstart/mission-control/commit/f1dc0438ed09016dcbfec8a9c818c65816e78fbb))
* **ui:** keep conversation action row clear of messages ([#2168](https://github.com/teamupstart/mission-control/issues/2168)) ([f3d39db](https://github.com/teamupstart/mission-control/commit/f3d39db59a35829a856c616c644c645aaa853db7))
* **ui:** keep Request Plan Decisions footer buttons on one row ([#2317](https://github.com/teamupstart/mission-control/issues/2317)) ([5ef2b29](https://github.com/teamupstart/mission-control/commit/5ef2b29d0a11489f4cdc2abec76f4be5f23037d0))
* **updates:** stop and restart the background service around the install transaction ([#2278](https://github.com/teamupstart/mission-control/issues/2278)) ([d087d07](https://github.com/teamupstart/mission-control/commit/d087d07b16371da12527865549bd7da96aea5b49))
* **voice:** cap the Who is this for? candidate list at about five rows and scroll the rest ([#2175](https://github.com/teamupstart/mission-control/issues/2175)) ([ec2a036](https://github.com/teamupstart/mission-control/commit/ec2a03619813f8c12fd4f3859ea9970a808870ac))
* **voice:** confirm staged spoken replies through Claude's branching parent chain (Phase 1) ([#2107](https://github.com/teamupstart/mission-control/issues/2107)) ([844c03a](https://github.com/teamupstart/mission-control/commit/844c03a1b4bfa797627327ec87d08e2cf6775123))
* **voice:** decouple microphone mute from spoken playback ([#2302](https://github.com/teamupstart/mission-control/issues/2302)) ([5a3c020](https://github.com/teamupstart/mission-control/commit/5a3c0206aca2dfd62090deacd6e3a82b4df72a9c))
* **voice:** dismiss Cancelled voice cards on click, and keep the inbox open on submit while items remain ([#2064](https://github.com/teamupstart/mission-control/issues/2064)) ([96621b6](https://github.com/teamupstart/mission-control/commit/96621b6b2beee5466f2476b62d630d9d652ce678))
* **voice:** find a call sign within the first five words ([#2022](https://github.com/teamupstart/mission-control/issues/2022)) ([e900ad8](https://github.com/teamupstart/mission-control/commit/e900ad862704d888834d002ce103cf892b11c722))
* **voice:** guide practice through setup and resume the saved step ([#2359](https://github.com/teamupstart/mission-control/issues/2359)) ([4bb620e](https://github.com/teamupstart/mission-control/commit/4bb620e3c87e3c43c4f121db75f9798d1e8cebe0))
* **voice:** hide a finished or stopped recipient's voice card on a click, and close it once its action is accepted ([#2179](https://github.com/teamupstart/mission-control/issues/2179)) ([ec3f0b7](https://github.com/teamupstart/mission-control/commit/ec3f0b7cefad7bc41ac52dfac53cd8c60db28db5))
* **voice:** hide every status-only voice notice on a click, Not sent included ([#2158](https://github.com/teamupstart/mission-control/issues/2158)) ([eeef2ed](https://github.com/teamupstart/mission-control/commit/eeef2ed18bacbc0b09a1d51ff816d65f3cc90b19))
* **voice:** ignore a push-to-talk hold of only one or two fillers ([#2061](https://github.com/teamupstart/mission-control/issues/2061)) ([8017f30](https://github.com/teamupstart/mission-control/commit/8017f30a9d96c9a49b78be20105ab01051c6ed68))
* **voice:** keep a recalled spoken message a voice request when it is resent ([#2086](https://github.com/teamupstart/mission-control/issues/2086)) ([5a56f30](https://github.com/teamupstart/mission-control/commit/5a56f308ed3ee16ea06ecf4bbbe96ff51f9b35ae))
* **voice:** keep call auto-mute editable in Push-to-talk ([#2329](https://github.com/teamupstart/mission-control/issues/2329)) ([ecd532f](https://github.com/teamupstart/mission-control/commit/ecd532f214c33fb8a13a9c69afd2b98b127fdcba))
* **voice:** keep Echo and Nova for the voice practice agents ([#2143](https://github.com/teamupstart/mission-control/issues/2143)) ([cdfa34d](https://github.com/teamupstart/mission-control/commit/cdfa34db0da82397111ff5d998fb9e535a3fc064))
* **voice:** keep editing a custom word changed while its save is pending ([#2191](https://github.com/teamupstart/mission-control/issues/2191)) ([2c8b8b8](https://github.com/teamupstart/mission-control/commit/2c8b8b8077b05321aa98be4eb059a5f9ed435af5))
* **voice:** keep long spoken answers during calls and restore tray controls ([#2355](https://github.com/teamupstart/mission-control/issues/2355)) ([c48af0c](https://github.com/teamupstart/mission-control/commit/c48af0c34e450e9a3acdf904f990b54cf5cbcf6c))
* **voice:** keep queued turns with their original work and refresh speaker mutes ([#2338](https://github.com/teamupstart/mission-control/issues/2338)) ([02107b1](https://github.com/teamupstart/mission-control/commit/02107b1fb31dd7181da2a03ec767deafbc97f40b))
* **voice:** never claim Listening while held when a push-to-talk hold is not captured ([#2124](https://github.com/teamupstart/mission-control/issues/2124)) ([aebc7fb](https://github.com/teamupstart/mission-control/commit/aebc7fbd61800f6c34621e0ba2eff2f3040bb036))
* **voice:** never lose a push-to-talk message to a spoken reply ([#2084](https://github.com/teamupstart/mission-control/issues/2084)) ([0e57473](https://github.com/teamupstart/mission-control/commit/0e57473f6cb6f2db5e34274e5ac27080a2458468))
* **voice:** practice page shows the listening mode first, spells out push-to-talk steps, and never strands the question step ([#2184](https://github.com/teamupstart/mission-control/issues/2184)) ([d90232e](https://github.com/teamupstart/mission-control/commit/d90232e18b56df5c24b448341c619c8e372eb2fb))
* **voice:** resend the words of a message counting down to a stopped agent ([#2176](https://github.com/teamupstart/mission-control/issues/2176)) ([d7d36ab](https://github.com/teamupstart/mission-control/commit/d7d36ab02903ecbc4807d159cb07b3e5c3bae873))
* **voice:** route a call sign the recognizer splits into two words ([#2083](https://github.com/teamupstart/mission-control/issues/2083)) ([7f054eb](https://github.com/teamupstart/mission-control/commit/7f054eb47a4a8ea46ff8e23204e48e79826c1eb8))
* **voice:** route to the one agent that can take a message instead of asking ([#2060](https://github.com/teamupstart/mission-control/issues/2060)) ([a30fb1e](https://github.com/teamupstart/mission-control/commit/a30fb1e9ae0064d7e1b28943843e682a0e0c186d))
* **voice:** select multiple checkbox options by letter ([#2306](https://github.com/teamupstart/mission-control/issues/2306)) ([d90e2b5](https://github.com/teamupstart/mission-control/commit/d90e2b5d215973de6325839966d611796204559d))
* **voice:** speak the practice agent's answer aloud ([#2174](https://github.com/teamupstart/mission-control/issues/2174)) ([5f16120](https://github.com/teamupstart/mission-control/commit/5f16120705e6457df8194c47cc065873414607ce))
* **watchdog:** bound a stall's profile on a Mac that has slept since boot ([#2166](https://github.com/teamupstart/mission-control/issues/2166)) ([56d7794](https://github.com/teamupstart/mission-control/commit/56d77942cf1eac28cf82c9f3b1455c4626b621b2))
* **workflows:** allow embedded SDK harnesses to detect Foreman Complete ([#2247](https://github.com/teamupstart/mission-control/issues/2247)) ([ca6fc66](https://github.com/teamupstart/mission-control/commit/ca6fc66163fe28e76212addf1db6fcefc2824d1a))
* **workflows:** automatically repair PR draft preflight findings ([#2300](https://github.com/teamupstart/mission-control/issues/2300)) ([f796703](https://github.com/teamupstart/mission-control/commit/f796703c57f52d8f17f98bc0bd7d510d5b8cf431))
* **workflows:** bind Local Inspector findings to individual edits ([#2362](https://github.com/teamupstart/mission-control/issues/2362)) ([d35731b](https://github.com/teamupstart/mission-control/commit/d35731b4be3cadc5375b29f67801e7ee7eef67f5))
* **workflows:** handle persona review turn limits ([#2026](https://github.com/teamupstart/mission-control/issues/2026)) ([3caaa06](https://github.com/teamupstart/mission-control/commit/3caaa060d7266e024ca0fb559b54ec4f8bd60a57))
* **workflows:** recover evidence capture without losing reserved proof ([#2320](https://github.com/teamupstart/mission-control/issues/2320)) ([aa5fd40](https://github.com/teamupstart/mission-control/commit/aa5fd400bad828a4eba49838e5e4aaece9a3f6d1))
* **workflows:** recover pull request actions after external publication ([#2344](https://github.com/teamupstart/mission-control/issues/2344)) ([b243245](https://github.com/teamupstart/mission-control/commit/b2432457513b207fc79bca497f90c7e5963c6ea6))
* **workflows:** refuse a grant whose restore the lifecycle rejects instead of returning 500 ([#2091](https://github.com/teamupstart/mission-control/issues/2091)) ([7395d67](https://github.com/teamupstart/mission-control/commit/7395d6754fff7aaacebfee93e63cd5647b84decd))
* **workflows:** resume a session action interrupted by a daemon restart ([#2066](https://github.com/teamupstart/mission-control/issues/2066)) ([48dbd89](https://github.com/teamupstart/mission-control/commit/48dbd89aab0b8d6c5a9aa5a93834dacc46fa9904))
* **workflows:** resume quota-limited Claude Persona reviews on Codex ([#2212](https://github.com/teamupstart/mission-control/issues/2212)) ([ccb3524](https://github.com/teamupstart/mission-control/commit/ccb352418f646f628346eb4fb8ed9404da9952b8))
* **workflows:** reuse an accepted publication across steering-only prompts ([#2094](https://github.com/teamupstart/mission-control/issues/2094)) ([ebbeeac](https://github.com/teamupstart/mission-control/commit/ebbeeac1825b5d43e137ae902f444c787da621b9))
* **workflows:** run the repository reviewer on Mission Control's own runtime ([#2074](https://github.com/teamupstart/mission-control/issues/2074)) ([f5aa44b](https://github.com/teamupstart/mission-control/commit/f5aa44b0d0937ef3ebc9d2859f15dc2f679237bc))
* **workflows:** save and publish Evidence preflight changes on custom drafts ([#2313](https://github.com/teamupstart/mission-control/issues/2313)) ([7ba82ae](https://github.com/teamupstart/mission-control/commit/7ba82ae1bff4ef15f189b33e40dee5ef4c0935da))
* **workflows:** stop a briefly held cleanup lock stranding a disposed generation's charge ([#2137](https://github.com/teamupstart/mission-control/issues/2137)) ([b64ce21](https://github.com/teamupstart/mission-control/commit/b64ce215d974fdc830b35d5a84400583a3389160))
* **workflows:** stop recycled inode numbers and teardown races failing repository artifact tests ([#2051](https://github.com/teamupstart/mission-control/issues/2051)) ([b9ba087](https://github.com/teamupstart/mission-control/commit/b9ba0875c0fa2b492b163f36e6f7fd8e9c04b40b))
* **worktrees:** allow task worktree retention from 1 to 90 days ([#2101](https://github.com/teamupstart/mission-control/issues/2101)) ([d843259](https://github.com/teamupstart/mission-control/commit/d84325964e0aed8e3b5984f4c6df2cce4efe1deb))
* **worktrees:** bound pooled hand-back inventory by install directories, not files ([#2085](https://github.com/teamupstart/mission-control/issues/2085)) ([ffc98d7](https://github.com/teamupstart/mission-control/commit/ffc98d7c328d905e13b81152bc82ed5546ad7f30))
* **worktrees:** pools never wait on a manual review ([#2044](https://github.com/teamupstart/mission-control/issues/2044)) ([1f59541](https://github.com/teamupstart/mission-control/commit/1f59541dfd1195b97951bb2bfd2f448d3ae50268))
* **worktrees:** preserve ignored files during task retention ([#2065](https://github.com/teamupstart/mission-control/issues/2065)) ([f486081](https://github.com/teamupstart/mission-control/commit/f486081d51e1c85cc54328aaf71b5ab3c5ac7e75))
* **worktrees:** protect saved dependencies and env copies during task retention ([#2321](https://github.com/teamupstart/mission-control/issues/2321)) ([2655b9f](https://github.com/teamupstart/mission-control/commit/2655b9fc0688a3dde37e423faebb75b77243a20b))
* **worktrees:** stop duplicating task worktree retention section on re-render ([#2316](https://github.com/teamupstart/mission-control/issues/2316)) ([7e129e1](https://github.com/teamupstart/mission-control/commit/7e129e183d2bfc65ba8b9c8aaa86cbe29d068377))

## [2.5.0](https://github.com/teamupstart/mission-control/compare/v2.4.0...v2.5.0) (2026-12-05)


### Features

* **headless-mode:** make the pane global, grouped by repository ([#1911](https://github.com/teamupstart/mission-control/issues/1911)) ([e42cb39](https://github.com/teamupstart/mission-control/commit/e42cb39c2b15405782bdab4891ea970e4cc5277a))
* **setup:** add an opt-in Factory Droid readiness preview ([#1983](https://github.com/teamupstart/mission-control/issues/1983)) ([b840d14](https://github.com/teamupstart/mission-control/commit/b840d14cf42dc54be172d2a127b83c4acabba71d))


### Bug Fixes

* **shaping:** recover unbound after-work prompts after restart ([#1980](https://github.com/teamupstart/mission-control/issues/1980)) ([44dfa5f](https://github.com/teamupstart/mission-control/commit/44dfa5f29a9fbcf99e8f82f53fcee6bc1b8a962d))
* **stacking:** complete children carried by a parent merge ([#2017](https://github.com/teamupstart/mission-control/issues/2017)) ([3cfb12b](https://github.com/teamupstart/mission-control/commit/3cfb12b84f9297daa8635e163a3c74d556c66f83))
* **workflows:** recover Inspector PR from completed action ([#1997](https://github.com/teamupstart/mission-control/issues/1997)) ([bf3a8a0](https://github.com/teamupstart/mission-control/commit/bf3a8a06c7592724240047b119e3eb6354414ac4))

## [2.4.0](https://github.com/teamupstart/mission-control/compare/v2.3.0...v2.4.0) (2026-12-05)


### Features

* add a flag for seven-day worktree cleanup ([#1798](https://github.com/teamupstart/mission-control/issues/1798)) ([2ebc841](https://github.com/teamupstart/mission-control/commit/2ebc8411a38ed32fd050c404e6d931a3348a3dbb))
* add seven-day background worktree cleanup ([#1778](https://github.com/teamupstart/mission-control/issues/1778)) ([df9d246](https://github.com/teamupstart/mission-control/commit/df9d24636142239ee1b60354deecb7205b775017))
* **board:** move idle stalls into a Stalled section of the Idle column ([#1702](https://github.com/teamupstart/mission-control/issues/1702)) ([07e2b62](https://github.com/teamupstart/mission-control/commit/07e2b62e1077f917f2a984355e4de743ec71d09d))
* **daemon:** add an event-loop stall watchdog that captures the blocked main thread's JS stack ([#1862](https://github.com/teamupstart/mission-control/issues/1862)) ([34199a1](https://github.com/teamupstart/mission-control/commit/34199a1c021015ce9fd215c079231f556aedb384))
* **feature-flags:** make Local Inspector opt-in and reset it for everyone ([#1860](https://github.com/teamupstart/mission-control/issues/1860)) ([b5594dd](https://github.com/teamupstart/mission-control/commit/b5594dd1d65d12b4bc1f45819d7f3c59e7737619))
* **feature-flags:** retire 23 preview flags so their features are always on ([#1927](https://github.com/teamupstart/mission-control/issues/1927)) ([7707bc3](https://github.com/teamupstart/mission-control/commit/7707bc32f2a7beabe8c145358608d0eaefb59945))
* **filed-plan-decisions:** file request_plan_decisions forms as a gate (Phase 1) ([#1635](https://github.com/teamupstart/mission-control/issues/1635)) ([ef2ff32](https://github.com/teamupstart/mission-control/commit/ef2ff32163062e2b2432e5ab07d446c8fd4696bf))
* **filed-plan-decisions:** revise a filed plan form with revises (Phase 2) ([#1655](https://github.com/teamupstart/mission-control/issues/1655)) ([443ad6d](https://github.com/teamupstart/mission-control/commit/443ad6daea4464e1c772715732dcbf11b7ed6467))
* **harness:** probe Factory Droid SDK connections ([#1970](https://github.com/teamupstart/mission-control/issues/1970)) ([e716d8c](https://github.com/teamupstart/mission-control/commit/e716d8c0358f3b3d914382d1ed4d12d34bfa33a1))
* **headless-mode:** always-on Mission Control band with global counts ([#1903](https://github.com/teamupstart/mission-control/issues/1903)) ([c33c705](https://github.com/teamupstart/mission-control/commit/c33c705070befa5590fd42174fb57e634dd2075b))
* **headless-mode:** first screen asks Dispatch a Mission Control task or Just chat ([#1899](https://github.com/teamupstart/mission-control/issues/1899)) ([888bd77](https://github.com/teamupstart/mission-control/commit/888bd7735988ad27fcc61853f9f928f0df1a228f))
* **headless-mode:** give the dispatch flow a Back option ([#1894](https://github.com/teamupstart/mission-control/issues/1894)) ([0525a98](https://github.com/teamupstart/mission-control/commit/0525a98aaeb62ee37f90682ff16b02d65233601b))
* **headless-mode:** global status block and mctl status ([#1900](https://github.com/teamupstart/mission-control/issues/1900)) ([d7bf45a](https://github.com/teamupstart/mission-control/commit/d7bf45a4ac737345ed74e951cfd2e0e47b61332a))
* **headless-mode:** make the home-dispatch inbox global with repository identity ([#1902](https://github.com/teamupstart/mission-control/issues/1902)) ([46f03d6](https://github.com/teamupstart/mission-control/commit/46f03d6d80a464cbb02288c88bb38f47cbf6606c))
* **headless-mode:** mctl setup and doctor install the mod, plus the Claude-session loop proof (P14) ([#1723](https://github.com/teamupstart/mission-control/issues/1723)) ([e51bf19](https://github.com/teamupstart/mission-control/commit/e51bf19aa460773625ed7beaa9a77c59b9192711))
* **headless-mode:** mctl setup sub-menu under the Headless mode flag row ([#1920](https://github.com/teamupstart/mission-control/issues/1920)) ([7e27798](https://github.com/teamupstart/mission-control/commit/7e27798ec94fe3b10b48a9097435c07aa313a9b4))
* **headless-mode:** mod core and glance layer (P8) ([#1626](https://github.com/teamupstart/mission-control/issues/1626)) ([ff492f9](https://github.com/teamupstart/mission-control/commit/ff492f9afc27d8711e3185c7e78b92bae537062c))
* **headless-mode:** mod dispatch flows and start_dispatch tool (P11) ([#1643](https://github.com/teamupstart/mission-control/issues/1643)) ([a2a3a6f](https://github.com/teamupstart/mission-control/commit/a2a3a6f81bded3c3f5aec9a100a89b3d023aeedd))
* **headless-mode:** one-line start-up banner and a pane toggle key ([#1906](https://github.com/teamupstart/mission-control/issues/1906)) ([4e04a57](https://github.com/teamupstart/mission-control/commit/4e04a57fe45b08888030ee9ac897f88d8b889e47))
* **headless-mode:** repository task skills in a worker's first prompt (P6) ([#1565](https://github.com/teamupstart/mission-control/issues/1565)) ([975f7ae](https://github.com/teamupstart/mission-control/commit/975f7aef1916b92c83dbd61e4b9341fa5ac6daa3))
* **headless-mode:** retire headless-pane-extras so headless-mode is the only headless flag ([#1901](https://github.com/teamupstart/mission-control/issues/1901)) ([f3d36f8](https://github.com/teamupstart/mission-control/commit/f3d36f8df104f6d2a7a3825abe6d7b12c049b116))
* **headless-mode:** round 2 Mission Control pane, extras preview and spec v22/v23 ([#1867](https://github.com/teamupstart/mission-control/issues/1867)) ([2fe50e8](https://github.com/teamupstart/mission-control/commit/2fe50e859cdfa31d846a911e0fd03ed6d8b91b2f))
* **headless-mode:** show why the mod cannot do its job above the prompt ([#1863](https://github.com/teamupstart/mission-control/issues/1863)) ([515c68d](https://github.com/teamupstart/mission-control/commit/515c68d4fa5efa0a39a39600ffde24d8b2b7fa1c))
* **headless-mode:** stage the mod at app start, install the mctl command and serve setup readiness (P16) ([#1878](https://github.com/teamupstart/mission-control/issues/1878)) ([b2345b8](https://github.com/teamupstart/mission-control/commit/b2345b89688357d307f44402bba5cf03dd94d1b2))
* **headless-mode:** the Mission Control pane with Needs you and Tasks (P12) ([#1662](https://github.com/teamupstart/mission-control/issues/1662)) ([9ad2df7](https://github.com/teamupstart/mission-control/commit/9ad2df7da91381d081869af3d9e85238672e10c2))
* **headless-mode:** turn on the launcher at session start ([#1848](https://github.com/teamupstart/mission-control/issues/1848)) ([45f6630](https://github.com/teamupstart/mission-control/commit/45f6630a7b8f62abc15a3adb8d4fb020f4eed8d7))
* **inbox:** add the inbox preview flag, one agent name and card seams ([#1633](https://github.com/teamupstart/mission-control/issues/1633)) ([78039bb](https://github.com/teamupstart/mission-control/commit/78039bb0582f72ec7a73fc4bf44c2f1537590fb4))
* **inbox:** agent reports with post_report, a Reports inbox section and a to read figure ([#1638](https://github.com/teamupstart/mission-control/issues/1638)) ([2a7f88e](https://github.com/teamupstart/mission-control/commit/2a7f88e57930d3f32c81f299531ac72f498e1342))
* **inbox:** choose what notifies you, notify reports by agent and state, and summarise them on return ([#1667](https://github.com/teamupstart/mission-control/issues/1667)) ([37b756a](https://github.com/teamupstart/mission-control/commit/37b756a2139cc3815f774766f04e7f7eda70fbdd))
* **inbox:** compute the Inbox figure in the daemon for the tray and dock behind a preview ([#2009](https://github.com/teamupstart/mission-control/issues/2009)) ([1aa0ec8](https://github.com/teamupstart/mission-control/commit/1aa0ec81b12363fa4214eca1aaee16d52940849c))
* **inbox:** open a report's stored document, and publish it as a scout on the operator's press ([#1659](https://github.com/teamupstart/mission-control/issues/1659)) ([0288914](https://github.com/teamupstart/mission-control/commit/0288914ec686664e77d3bb174abb022c30524327))
* **inbox:** Phase 2 inbox categories, Stuck remind-later and rule dismissals (preview) ([#2006](https://github.com/teamupstart/mission-control/issues/2006)) ([6377a57](https://github.com/teamupstart/mission-control/commit/6377a5700df536b660cd79e132c9f40e975b1d5f))
* **inbox:** reply to agent reports, follow up ended sessions, and show reports in the conversation ([#1658](https://github.com/teamupstart/mission-control/issues/1658)) ([f829c38](https://github.com/teamupstart/mission-control/commit/f829c38943738543e8cf80d6fe60a93116d4593e))
* **inbox:** report guidance, per-agent mute and Mark all read for chatty agent reports ([#1684](https://github.com/teamupstart/mission-control/issues/1684)) ([bea8f18](https://github.com/teamupstart/mission-control/commit/bea8f189d55dc93c0e63724f809c83ebf1cda58b))
* **inbox:** show the title with the quoted call sign beside it ([#1838](https://github.com/teamupstart/mission-control/issues/1838)) ([f06a679](https://github.com/teamupstart/mission-control/commit/f06a679dc9836b3f1fec361f352efc44d5f90bb0))
* **inbox:** Stuck rows with in-place fixes for stalled sessions ([#1656](https://github.com/teamupstart/mission-control/issues/1656)) ([8d2e7c6](https://github.com/teamupstart/mission-control/commit/8d2e7c6ae33f842d2ae38bb66b5ca0dc39a27180))
* **inbox:** turn the title-bar Inbox on with Enable all, so Alpha updates enables it ([#2011](https://github.com/teamupstart/mission-control/issues/2011)) ([b6f419a](https://github.com/teamupstart/mission-control/commit/b6f419a408f8f499c80ac3e6d00da6de659be748))
* **inbox:** unified split inbox behind the inbox-split preview ([#1826](https://github.com/teamupstart/mission-control/issues/1826)) ([87503a5](https://github.com/teamupstart/mission-control/commit/87503a564afe3c89d446f3e3a3450c383bb52582))
* **inspector:** raise the review bar for remote cases and later rounds ([#1711](https://github.com/teamupstart/mission-control/issues/1711)) ([0487194](https://github.com/teamupstart/mission-control/commit/0487194b7f46e9bb1d43106f294865162667599b))
* **inspector:** size the diff cap from the review model's context window ([#1846](https://github.com/teamupstart/mission-control/issues/1846)) ([1c11c96](https://github.com/teamupstart/mission-control/commit/1c11c966104fada0264076c5853caa3a2e35c3ff))
* **mcp:** create recurring missions from sessions ([#1675](https://github.com/teamupstart/mission-control/issues/1675)) ([ce4b09c](https://github.com/teamupstart/mission-control/commit/ce4b09cfe9e146c5d3632084c94218587afa9a21))
* **models:** configure background reasoning effort ([#1707](https://github.com/teamupstart/mission-control/issues/1707)) ([7a23c60](https://github.com/teamupstart/mission-control/commit/7a23c6084344075f096401085abb240fd3706eaf))
* pass named login-shell variables to agent sessions ([#1703](https://github.com/teamupstart/mission-control/issues/1703)) ([8fdf73b](https://github.com/teamupstart/mission-control/commit/8fdf73b6865c0aff241231ad8f6a01a53ffe7902))
* **residents:** give the built-in Sidekick its role through a built-in Sidekick Persona ([#2012](https://github.com/teamupstart/mission-control/issues/2012)) ([e118385](https://github.com/teamupstart/mission-control/commit/e1183850236ba546c31fff66e91cc104351f960b))
* **residents:** ship an optional Bug Fix Inspector ([#1741](https://github.com/teamupstart/mission-control/issues/1741)) ([c683881](https://github.com/teamupstart/mission-control/commit/c683881ac0f9ea88dbf6490f933a86bcd496615c))
* **residents:** ship Sidekick, a built-in project manager resident ([#2005](https://github.com/teamupstart/mission-control/issues/2005)) ([0bf0c2b](https://github.com/teamupstart/mission-control/commit/0bf0c2bc28405ade14cdf4c195caf7dca3a863c1))
* **residents:** show a resident's profile name beside its call sign on Board cards ([#1779](https://github.com/teamupstart/mission-control/issues/1779)) ([4cdaeb7](https://github.com/teamupstart/mission-control/commit/4cdaeb7dc17a702c7b23b2a1270586df6d58c819))
* **residents:** show quoted reference names while listening ([#1757](https://github.com/teamupstart/mission-control/issues/1757)) ([f7aa20e](https://github.com/teamupstart/mission-control/commit/f7aa20eb3d942de83ea474ba14bf5843ba3d0b98))
* **review:** add isolated repository access for Codex and Claude ([#1688](https://github.com/teamupstart/mission-control/issues/1688)) ([6014706](https://github.com/teamupstart/mission-control/commit/6014706b3a6672c55f6dd824aa5047d8f7b79459))
* **reviews:** draw delivered async-input answers as answer cards ([#1622](https://github.com/teamupstart/mission-control/issues/1622)) ([517c412](https://github.com/teamupstart/mission-control/commit/517c412c3712322c0f262e0f99f57a931965d021))
* **reviews:** render request_input question bodies as Markdown ([#1714](https://github.com/teamupstart/mission-control/issues/1714)) ([bc68b5f](https://github.com/teamupstart/mission-control/commit/bc68b5ff809b0bd635bbced1f4cfe6cc15d82b4f))
* **session-control:** let controller sessions complete other sessions ([#1665](https://github.com/teamupstart/mission-control/issues/1665)) ([408d1d9](https://github.com/teamupstart/mission-control/commit/408d1d9e9c1221909d436adb5c38a050adfa8216))
* **sessions:** complete and recover managed work episodes ([#1944](https://github.com/teamupstart/mission-control/issues/1944)) ([d19b617](https://github.com/teamupstart/mission-control/commit/d19b617232e13d5a3e8e1e2af25fc38050e65094))
* **sessions:** let a session declare it is idle while a background process finishes ([#1617](https://github.com/teamupstart/mission-control/issues/1617)) ([4b2bf4b](https://github.com/teamupstart/mission-control/commit/4b2bf4b91e34ce66c79c868caf8725cc61d39d41))
* **sessions:** preserve unfinished checkout work as expiring recovery diffs ([#1986](https://github.com/teamupstart/mission-control/issues/1986)) ([4fb2a54](https://github.com/teamupstart/mission-control/commit/4fb2a54366a863263b3e60ff07034b6f84f9c017))
* **settings:** complete session settings coverage ([#1781](https://github.com/teamupstart/mission-control/issues/1781)) ([0db6033](https://github.com/teamupstart/mission-control/commit/0db6033aba10d808ee4eb4bfe49f53b3cbee1c2c))
* **settings:** expose typed preferences through their owners ([#1765](https://github.com/teamupstart/mission-control/issues/1765)) ([0bfac38](https://github.com/teamupstart/mission-control/commit/0bfac38198007277fa52d4b2e311325d524fb2e9))
* **settings:** let registered sessions read and change the theme ([#1758](https://github.com/teamupstart/mission-control/issues/1758)) ([710ef11](https://github.com/teamupstart/mission-control/commit/710ef11c8eca8e0ff4b6edb8a900a81968aa31f8))
* **setup:** enterprise package recommendations per harness ([#1241](https://github.com/teamupstart/mission-control/issues/1241)) ([db1fe4b](https://github.com/teamupstart/mission-control/commit/db1fe4b6fd5354c7ff130876650a4a9a843d6c64))
* **shaping:** add the shaper sign-in service with background refresh ([#1783](https://github.com/teamupstart/mission-control/issues/1783)) ([6a5650d](https://github.com/teamupstart/mission-control/commit/6a5650ddacd533ec03f99b1e9b4c8131928be31c))
* **shaping:** add the shaper-sign-in flag and the auth marker for remote shapers ([#1767](https://github.com/teamupstart/mission-control/issues/1767)) ([1648898](https://github.com/teamupstart/mission-control/commit/164889865877a6f34f83b90bf68779394c697fce))
* **shaping:** expose shaper sign-in over the daemon's HTTP surface ([#1790](https://github.com/teamupstart/mission-control/issues/1790)) ([f12c4fd](https://github.com/teamupstart/mission-control/commit/f12c4fd70aa01dc071a28676cf0fccc80be827b9))
* **shaping:** keep shaper sign-ins in the Keychain or in memory ([#1769](https://github.com/teamupstart/mission-control/issues/1769)) ([f438772](https://github.com/teamupstart/mission-control/commit/f43877230304552c6c52c52798c9689c341cd993))
* **shaping:** prove shaper sign-in's OAuth flow against a loopback mock ([#1768](https://github.com/teamupstart/mission-control/issues/1768)) ([aeac704](https://github.com/teamupstart/mission-control/commit/aeac704493b466cea6d140e8ecac9002607b004e))
* **shaping:** route stage, skills for this task, and the after-work prompt ([#1634](https://github.com/teamupstart/mission-control/issues/1634)) ([fe31644](https://github.com/teamupstart/mission-control/commit/fe316445d2b0c59a945a25c6a679d713f73f6679))
* **shaping:** send a signed-in shaper's token on its calls and handle a 401 ([#1789](https://github.com/teamupstart/mission-control/issues/1789)) ([707c576](https://github.com/teamupstart/mission-control/commit/707c576ff1cf8c97f1ccc9d9f45b6c7daff6a960))
* **shaping:** shape dispatched and handed-over tasks, and show what each session received ([#1586](https://github.com/teamupstart/mission-control/issues/1586)) ([fac9f21](https://github.com/teamupstart/mission-control/commit/fac9f21b2136f87439de4f7d2b3bdf9c9d1c28a5))
* **shaping:** show task context as a collapsed card on the turn that carried it ([#1993](https://github.com/teamupstart/mission-control/issues/1993)) ([650abd3](https://github.com/teamupstart/mission-control/commit/650abd32763133910868d8b3adb745643f5005ad))
* **shaping:** sign a shaper in and out from Settings &gt; Task shaping ([#1796](https://github.com/teamupstart/mission-control/issues/1796)) ([46cfd31](https://github.com/teamupstart/mission-control/commit/46cfd317cf7c0c25389480ce5f0e9a282fdf16b1))
* **shipping:** accept a matching Local Inspector review as merge provenance ([#1828](https://github.com/teamupstart/mission-control/issues/1828)) ([22e91ae](https://github.com/teamupstart/mission-control/commit/22e91aee6ecb51cc1ad64b729d7dd99bedbf6c09))
* **storage:** keep checkout and backup usage current between full checks ([#2007](https://github.com/teamupstart/mission-control/issues/2007)) ([bd35491](https://github.com/teamupstart/mission-control/commit/bd35491a4a55d2789bd1cef3f11071b37adce647))
* **storage:** persist usage and full-walk history behind the ledger preview ([#1985](https://github.com/teamupstart/mission-control/issues/1985)) ([8a67d56](https://github.com/teamupstart/mission-control/commit/8a67d56e1b928cbf576d8cc0145e6a164c032230))
* **telemetry:** export the work unit id unhashed on session spans ([#1661](https://github.com/teamupstart/mission-control/issues/1661)) ([755ff0c](https://github.com/teamupstart/mission-control/commit/755ff0c10545417ea4a3ac9cd6fbe7d41a1550fe))
* **terminal:** add macOS Terminal preview ([#1625](https://github.com/teamupstart/mission-control/issues/1625)) ([6993216](https://github.com/teamupstart/mission-control/commit/69932160c7442110ce860ff2220398c691ef3b05))
* **voice:** add a portable sherpa-onnx recording listener ([#1721](https://github.com/teamupstart/mission-control/issues/1721)) ([603a2b6](https://github.com/teamupstart/mission-control/commit/603a2b6674f868e7431d784b629bd80fd41661a9))
* **voice:** add a standalone local Parakeet listener for macOS ([#1706](https://github.com/teamupstart/mission-control/issues/1706)) ([3203ca8](https://github.com/teamupstart/mission-control/commit/3203ca8d043aaecd83934eca69363d1c3fb0f6da))
* **voice:** add macOS mute hotkey and call auto-mute ([#1742](https://github.com/teamupstart/mission-control/issues/1742)) ([4750e88](https://github.com/teamupstart/mission-control/commit/4750e88df1c761ea2a639a3098f2716b4187a37e))
* **voice:** add opt-in push-to-talk listening mode ([#1766](https://github.com/teamupstart/mission-control/issues/1766)) ([5b44a86](https://github.com/teamupstart/mission-control/commit/5b44a86bf0e41bda1e06d8f62b38f1390be7d757))
* **voice:** announce inbox questions and reports in each speaker's own voice ([#1907](https://github.com/teamupstart/mission-control/issues/1907)) ([8fe3cab](https://github.com/teamupstart/mission-control/commit/8fe3cab5235c27c0bc3bd01127cadaa0b3ff94e4))
* **voice:** announce when work starts and its written reply arrives ([#1948](https://github.com/teamupstart/mission-control/issues/1948)) ([669c7a2](https://github.com/teamupstart/mission-control/commit/669c7a2f12f6006ae0d562b03e2371b0f5cbb303))
* **voice:** answer agent question cards by voice ([#1729](https://github.com/teamupstart/mission-control/issues/1729)) ([8d0240f](https://github.com/teamupstart/mission-control/commit/8d0240f51287d1cfcf63b5ade2e5a976307d0233))
* **voice:** ask aloud when routing is unsure and hold capture through playback ([#1728](https://github.com/teamupstart/mission-control/issues/1728)) ([a92c12e](https://github.com/teamupstart/mission-control/commit/a92c12e720f5e8e882ba57137df55de390588138))
* **voice:** assign call signs automatically and show them beside Always-on titles ([#1816](https://github.com/teamupstart/mission-control/issues/1816)) ([8d68a5c](https://github.com/teamupstart/mission-control/commit/8d68a5ce1ba6043403d10729f3944984340ff01b))
* **voice:** call signs, reference names, name checks and the Voice roster (Phase 2) ([#1689](https://github.com/teamupstart/mission-control/issues/1689)) ([6ebaf9f](https://github.com/teamupstart/mission-control/commit/6ebaf9f6f24a4fbc443b8ca4765ded4976e22418))
* **voice:** deliver spoken messages across agent states ([#1715](https://github.com/teamupstart/mission-control/issues/1715)) ([fa3606d](https://github.com/teamupstart/mission-control/commit/fa3606d8b8e0313e0e9233ce01f95cd18b188cb3))
* **voice:** deliver spoken messages through compatible blocking questions ([#1717](https://github.com/teamupstart/mission-control/issues/1717)) ([1afecf1](https://github.com/teamupstart/mission-control/commit/1afecf17bb8f5539aa3a11a5288bee581567c2ea))
* **voice:** dictate into the focused dashboard editor ([#1784](https://github.com/teamupstart/mission-control/issues/1784)) ([61ae874](https://github.com/teamupstart/mission-control/commit/61ae874babf93d4eb5f44d63acd787725d3dd62e))
* **voice:** dismiss a Sent receipt with a click or the keyboard ([#1817](https://github.com/teamupstart/mission-control/issues/1817)) ([9fbec03](https://github.com/teamupstart/mission-control/commit/9fbec0379762dea6b74c3eb42e44ab26ed5e560e))
* **voice:** fill plan decisions and act on inbox cards by voice ([#1750](https://github.com/teamupstart/mission-control/issues/1750)) ([eb80427](https://github.com/teamupstart/mission-control/commit/eb804272285fa926624cbf8f9d6cd25cafbf92ef))
* **voice:** hold the first live preview until 300 ms of voiced audio behind a preview flag ([#1824](https://github.com/teamupstart/mission-control/issues/1824)) ([1819ca0](https://github.com/teamupstart/mission-control/commit/1819ca0264a35b4cfa3c10aff5a9a835301cbf75))
* **voice:** let operators choose and sample a spoken reply voice ([#1785](https://github.com/teamupstart/mission-control/issues/1785)) ([85537ea](https://github.com/teamupstart/mission-control/commit/85537ead26a2a515099e2daea8341b0e6d19bc11))
* **voice:** make the end-of-speech delay configurable ([#1759](https://github.com/teamupstart/mission-control/issues/1759)) ([5ffab40](https://github.com/teamupstart/mission-control/commit/5ffab40d64c33687734d3f02d198a7e14ff05645))
* **voice:** organize Voice settings into tabs by job ([#1793](https://github.com/teamupstart/mission-control/issues/1793)) ([db81349](https://github.com/teamupstart/mission-control/commit/db8134924df3f26a2fdab7a3da63bd9369cee8dd))
* **voice:** play verified direct answers from sessions and residents ([#1931](https://github.com/teamupstart/mission-control/issues/1931)) ([acc34c8](https://github.com/teamupstart/mission-control/commit/acc34c8919a93358fcfae82b96bfaeaae81e9ca9))
* **voice:** recover a call sign after a stray leading word behind the voice-prefix-recovery preview ([#1835](https://github.com/teamupstart/mission-control/issues/1835)) ([248401e](https://github.com/teamupstart/mission-control/commit/248401e8143b3fa1d824b06cff5dfef20480fc22))
* **voice:** resolve ambiguous speech with decision models and Luna ([#1705](https://github.com/teamupstart/mission-control/issues/1705)) ([d34a98b](https://github.com/teamupstart/mission-control/commit/d34a98b30d6697992f7398915eec97cec532b5e5))
* **voice:** route addressed utterances through the operator queue ([#1698](https://github.com/teamupstart/mission-control/issues/1698)) ([6bf64d2](https://github.com/teamupstart/mission-control/commit/6bf64d237eade457208e45262292a9c19c18f90e))
* **voice:** show confirmation and delivery outcome cards ([#1725](https://github.com/teamupstart/mission-control/issues/1725)) ([15f1019](https://github.com/teamupstart/mission-control/commit/15f10192b02d7f436b3d7617f337f4309e8b3e27))
* **voice:** show confirmations over other apps and history from the tray ([#1749](https://github.com/teamupstart/mission-control/issues/1749)) ([1b323f9](https://github.com/teamupstart/mission-control/commit/1b323f9d60bbca3b464b1efe719d024be3eab042))
* **voice:** show dashboard indicators and recently heard diagnostics ([#1704](https://github.com/teamupstart/mission-control/issues/1704)) ([8ed5d60](https://github.com/teamupstart/mission-control/commit/8ed5d60e9bd91e4a9a17bc40912fc68cfd697bc5))
* **voice:** show live transcripts during capture ([#1776](https://github.com/teamupstart/mission-control/issues/1776)) ([7c6f560](https://github.com/teamupstart/mission-control/commit/7c6f56064dbacd3366fc4900f8e3a6c5f55636a5))
* **voice:** speech model download, microphone row and input device (Phase 8) ([#1686](https://github.com/teamupstart/mission-control/issues/1686)) ([915f67a](https://github.com/teamupstart/mission-control/commit/915f67aadc45ea27c774e7f807e6bdd72e4450d1))
* **voice:** split Always-on speech at a configurable separator word ([#1791](https://github.com/teamupstart/mission-control/issues/1791)) ([49b463b](https://github.com/teamupstart/mission-control/commit/49b463bd9632d29ccb6c6b769f1bd3f12fd52968))
* **voice:** supervise macOS Ask aloud playback and stop confirmation ([#1773](https://github.com/teamupstart/mission-control/issues/1773)) ([1dd94e8](https://github.com/teamupstart/mission-control/commit/1dd94e842189aec7a6af246db9c032ebd8dd81e9))
* **voice:** supervise the desktop listener and show voice mode in the tray ([#1718](https://github.com/teamupstart/mission-control/issues/1718)) ([22382df](https://github.com/teamupstart/mission-control/commit/22382df20ab41b63a969b47d3c8c78c2e64cb77a))
* **voice:** synthesize local speech with Supertonic 3 ([#1746](https://github.com/teamupstart/mission-control/issues/1746)) ([c18b53a](https://github.com/teamupstart/mission-control/commit/c18b53a5d68a10b8cbfef65a9c295f2e42420c7c))
* **voice:** turn Mac spoken replies back on behind a Speak replies aloud switch ([#1829](https://github.com/teamupstart/mission-control/issues/1829)) ([13e7aeb](https://github.com/teamupstart/mission-control/commit/13e7aebd6d6a91b109d8af99e4487a4a2aba6256))
* **voice:** voice preview flag, voice state, Voice settings and Setup family (Phase 1) ([#1671](https://github.com/teamupstart/mission-control/issues/1671)) ([2321fec](https://github.com/teamupstart/mission-control/commit/2321fecfc1e2fcf187071095cfc46fbfd9ddb588))
* **work-units:** carry WORK_UNIT_ID on agent launches behind a preview ([#1620](https://github.com/teamupstart/mission-control/issues/1620)) ([e40ad1b](https://github.com/teamupstart/mission-control/commit/e40ad1b1b1ff7743cfb3357f41a5cc41de8645bf))
* **workflows:** add the Local Inspector command ([#1777](https://github.com/teamupstart/mission-control/issues/1777)) ([d104958](https://github.com/teamupstart/mission-control/commit/d104958b8d88fae7ee9efdb6a78920bd925cf4ad))
* **workflows:** complete locally reviewed heads without a GitHub Inspector round ([#1822](https://github.com/teamupstart/mission-control/issues/1822)) ([9efa54b](https://github.com/teamupstart/mission-control/commit/9efa54b58958c1f3c06b2424e8beab2519f54231))
* **workflows:** configure daily workflow history retention ([#1946](https://github.com/teamupstart/mission-control/issues/1946)) ([45570f9](https://github.com/teamupstart/mission-control/commit/45570f9b265188cce02ae1945bca52828dcbb721))
* **workflows:** default CodeRabbit reviews to deep mode ([#1677](https://github.com/teamupstart/mission-control/issues/1677)) ([6e0081e](https://github.com/teamupstart/mission-control/commit/6e0081e514182541fd7ba525be6edfda2e66bf80))
* **workflows:** lead each workflow run row with the task name ([#1852](https://github.com/teamupstart/mission-control/issues/1852)) ([8665b61](https://github.com/teamupstart/mission-control/commit/8665b61fbe0dff617b85b98bf30c369f02c9a70f))
* **workflows:** let Persona reviewers read the submitted checkout ([#1716](https://github.com/teamupstart/mission-control/issues/1716)) ([dfb6e81](https://github.com/teamupstart/mission-control/commit/dfb6e81e1411c65653c5d0850b9c95833a63ec02))
* **workflows:** raise maximum repair rounds ceiling to 40 ([#1861](https://github.com/teamupstart/mission-control/issues/1861)) ([d106b64](https://github.com/teamupstart/mission-control/commit/d106b644d3fe0785c9d36cdf5f4f60621d566cce))
* **workflows:** seal portable repository snapshots for review ([#1700](https://github.com/teamupstart/mission-control/issues/1700)) ([094301f](https://github.com/teamupstart/mission-control/commit/094301f6f796325a5be42e718524bdbcbcec22e0))
* **worktrees:** enable ignored-file sweep by default ([#1984](https://github.com/teamupstart/mission-control/issues/1984)) ([84180d3](https://github.com/teamupstart/mission-control/commit/84180d3c2de27dd229f772d7b5f3ecd085b87427))
* **worktrees:** free quarantined slots after verified task departure ([#1926](https://github.com/teamupstart/mission-control/issues/1926)) ([4f2af64](https://github.com/teamupstart/mission-control/commit/4f2af644e11f349826a1d86346cf2e268b2ed4ee))
* **worktrees:** guarded return of ended managed checkouts ([#2002](https://github.com/teamupstart/mission-control/issues/2002)) ([60c718a](https://github.com/teamupstart/mission-control/commit/60c718a458f45f98f021bd6b50140881ef8fd4d3))
* **worktrees:** preview language-agnostic cleanup of pooled check slots ([#1950](https://github.com/teamupstart/mission-control/issues/1950)) ([d5fc15c](https://github.com/teamupstart/mission-control/commit/d5fc15c1698696d6d5adf32d2f29a701fa81e65e))
* **worktrees:** reclaim orphaned task checkouts and absent terminal homes ([#1813](https://github.com/teamupstart/mission-control/issues/1813)) ([82871a3](https://github.com/teamupstart/mission-control/commit/82871a35789d3c695c24f1e2f345c909569b7052))


### Bug Fixes

* **agent-environment:** retry failed login-shell reads ([#1874](https://github.com/teamupstart/mission-control/issues/1874)) ([effd137](https://github.com/teamupstart/mission-control/commit/effd137f3a94340f815818cca240a118affbea36))
* avoid loading workflow payloads in AfterWork recovery ([#1888](https://github.com/teamupstart/mission-control/issues/1888)) ([b1b783a](https://github.com/teamupstart/mission-control/commit/b1b783a81dcae02fd3f4a573345a0a16e574b23f))
* **away:** coalesce registry changes for stall detection ([#1939](https://github.com/teamupstart/mission-control/issues/1939)) ([d64faf2](https://github.com/teamupstart/mission-control/commit/d64faf2424e254d293e55a0b1a69082d9e9bf8d4))
* **backlog:** enable dispatch for stack-ready tasks in the editor ([#1696](https://github.com/teamupstart/mission-control/issues/1696)) ([a8aae24](https://github.com/teamupstart/mission-control/commit/a8aae2470c9ba29caa41d46a276e68c91138bdf1))
* **backups:** bound database backup publication and disk use ([#1806](https://github.com/teamupstart/mission-control/issues/1806)) ([8f07122](https://github.com/teamupstart/mission-control/commit/8f07122bdf0f25c0ff58416a5c5379413e9e3cfb))
* **board:** hide settled episodes from session history ([#2013](https://github.com/teamupstart/mission-control/issues/2013)) ([25f4027](https://github.com/teamupstart/mission-control/commit/25f4027ff51041b1d249a545a7fb39eae7f6f961))
* **board:** keep task titles readable beside PR status ([#1995](https://github.com/teamupstart/mission-control/issues/1995)) ([06000bb](https://github.com/teamupstart/mission-control/commit/06000bb645836896da8080d68848d9f6f877a5b1))
* **board:** move Idle rail counts to section headings ([#1720](https://github.com/teamupstart/mission-control/issues/1720)) ([8ddb9d9](https://github.com/teamupstart/mission-control/commit/8ddb9d92d65ec53882ebf976324edeaf1703f18d))
* **board:** open a card's asks from its review and question flags ([#2014](https://github.com/teamupstart/mission-control/issues/2014)) ([47ce98d](https://github.com/teamupstart/mission-control/commit/47ce98d5c898eb23232faf88200065dcd66c959f))
* **board:** remove duplicate Idle count pills ([#1771](https://github.com/teamupstart/mission-control/issues/1771)) ([568c6ff](https://github.com/teamupstart/mission-control/commit/568c6ffdf7b99d6c5e8a3dd4129a626c5a2c9e93))
* **codex:** read a resident's context from beyond the rollout's 128 KiB tail ([#1850](https://github.com/teamupstart/mission-control/issues/1850)) ([2215eb4](https://github.com/teamupstart/mission-control/commit/2215eb4a747b7a213bae1e83794569900e017b34))
* **codex:** read oversized app-server frames in linear time ([#1845](https://github.com/teamupstart/mission-control/issues/1845)) ([f91c5c1](https://github.com/teamupstart/mission-control/commit/f91c5c1ccd480d8c94fccb4f274c78faca39f555))
* **daemon:** keep dashboards responsive under retained history load ([#1936](https://github.com/teamupstart/mission-control/issues/1936)) ([9886319](https://github.com/teamupstart/mission-control/commit/988631960bd43605ee6310b3bfd8f24f530f07a4))
* **daemon:** stop internal callers rebuilding the full snapshot and cache its ledger figures ([#1917](https://github.com/teamupstart/mission-control/issues/1917)) ([4145ace](https://github.com/teamupstart/mission-control/commit/4145ace693fd5d9d967f03d4cb3db8296564c5e6))
* default Claude workflow Personas to Sonnet 5.5 ([#1990](https://github.com/teamupstart/mission-control/issues/1990)) ([75dcd23](https://github.com/teamupstart/mission-control/commit/75dcd23d8c6c8ea6280024b1382c34b99976870c))
* **dispatch:** bind only the worker a launch's own spawn started ([#1680](https://github.com/teamupstart/mission-control/issues/1680)) ([8d5f9f6](https://github.com/teamupstart/mission-control/commit/8d5f9f6da0cbe68f96d14608f74593a1167709f6))
* **dispatch:** route operator input through Mission Control ([#1924](https://github.com/teamupstart/mission-control/issues/1924)) ([76fd7ec](https://github.com/teamupstart/mission-control/commit/76fd7ec314b2ac1bff9f86fdb744a4a03d9ae58b))
* **e2e:** keep the host lease owner alive after probe resets ([#1818](https://github.com/teamupstart/mission-control/issues/1818)) ([50ff603](https://github.com/teamupstart/mission-control/commit/50ff603a42eacb44d96048abbe512fd21dc3f015))
* **e2e:** stabilize main browser checks ([#1882](https://github.com/teamupstart/mission-control/issues/1882)) ([ffb1ce1](https://github.com/teamupstart/mission-control/commit/ffb1ce15449959de4d87ede09fd5395533f226e1))
* **e2e:** wait for restored Bug Fix Inspector review ([#1886](https://github.com/teamupstart/mission-control/issues/1886)) ([e525708](https://github.com/teamupstart/mission-control/commit/e5257080daad930c38b1a1562dc56e2a44351b39))
* filter resident cards by search text ([#1679](https://github.com/teamupstart/mission-control/issues/1679)) ([82c5f51](https://github.com/teamupstart/mission-control/commit/82c5f519b5ca4b7a4a5bdbf6531310bc2bdff084))
* **fleet:** explain workflow hold reasons and next actors ([#1610](https://github.com/teamupstart/mission-control/issues/1610)) ([9b99029](https://github.com/teamupstart/mission-control/commit/9b990293827c6c22921d4d4a753b05d0467d3cb7))
* **fleet:** keep workflow-held tasks out of stalled counts ([#1772](https://github.com/teamupstart/mission-control/issues/1772)) ([ee66600](https://github.com/teamupstart/mission-control/commit/ee666005f6c5843e75f344253f04fd70cdf2fc6f))
* **foreman:** honor selected-design implementation handoffs ([#1762](https://github.com/teamupstart/mission-control/issues/1762)) ([176c29d](https://github.com/teamupstart/mission-control/commit/176c29d6e414c5802035d4ae207cb49d830633c4))
* **foreman:** keep claude.ai connectors out of headless Claude calls ([#1836](https://github.com/teamupstart/mission-control/issues/1836)) ([ec3dd82](https://github.com/teamupstart/mission-control/commit/ec3dd82dbf19d849077931040122b72c0eb2dcbb))
* **foreman:** preserve registered evidence after a continuation ([#1805](https://github.com/teamupstart/mission-control/issues/1805)) ([0562e3d](https://github.com/teamupstart/mission-control/commit/0562e3d215dbd1f6eb8db92703a24e9ccf7652b8))
* **foreman:** reject continuation claims when evidence or checkout changes ([#1811](https://github.com/teamupstart/mission-control/issues/1811)) ([81e5d85](https://github.com/teamupstart/mission-control/commit/81e5d85f33c8d4e50d8a4955b1154e16c8f3bfc5))
* **foreman:** relay held plan completions and record completion decisions ([#1631](https://github.com/teamupstart/mission-control/issues/1631)) ([7cb9aed](https://github.com/teamupstart/mission-control/commit/7cb9aedfb3cc105b6285632d6a66d7e5972385f2))
* **foreman:** retain current-head evidence in long completion transcripts ([#1991](https://github.com/teamupstart/mission-control/issues/1991)) ([4a3cefe](https://github.com/teamupstart/mission-control/commit/4a3cefe428f02b37c1a44d1f1cb99f4b433f9545))
* **foreman:** retire held review-artifact completions so recurring missions conclude ([#1815](https://github.com/teamupstart/mission-control/issues/1815)) ([1f39623](https://github.com/teamupstart/mission-control/commit/1f39623398c88eb96191bfeea8be6ebd3271f8b5))
* **foreman:** stream oversized checkout diffs during verification ([#1977](https://github.com/teamupstart/mission-control/issues/1977)) ([2f81f56](https://github.com/teamupstart/mission-control/commit/2f81f5632df8ecce08b6de16bf3dc355f252180f))
* **goal:** give approvals of a recommendation the reply they answer ([#1855](https://github.com/teamupstart/mission-control/issues/1855)) ([17a9345](https://github.com/teamupstart/mission-control/commit/17a934595e2fdff848ab082b252d006ca7410c74))
* **goals:** let operators confirm relayed Goal amendments ([#1988](https://github.com/teamupstart/mission-control/issues/1988)) ([c29a123](https://github.com/teamupstart/mission-control/commit/c29a1235c8cf6ee51f9dbf16829a703ae5629f11))
* **goals:** settle confirmed amendments when a session listener throws ([#1992](https://github.com/teamupstart/mission-control/issues/1992)) ([7fe5513](https://github.com/teamupstart/mission-control/commit/7fe5513559a50355eeb9ba1aadbc700cae5343f7))
* **headless-mode:** answer a resident request in place in the pane ([#1896](https://github.com/teamupstart/mission-control/issues/1896)) ([d9836b6](https://github.com/teamupstart/mission-control/commit/d9836b661b26ceb99ead6a04826ed25d9f7d6a34))
* **headless-mode:** Esc at any launcher dialog before a task exists is silent ([#1893](https://github.com/teamupstart/mission-control/issues/1893)) ([8662a0f](https://github.com/teamupstart/mission-control/commit/8662a0f73503995d5831e31c765e42c3808d5fe9))
* **headless-mode:** make mods-can-load verify the installed mod ([#1895](https://github.com/teamupstart/mission-control/issues/1895)) ([1d92b36](https://github.com/teamupstart/mission-control/commit/1d92b361f9fe9a5396db385c8e9a893184068964))
* **idle:** collapse the Stalled band like the blocker band ([#1752](https://github.com/teamupstart/mission-control/issues/1752)) ([5537159](https://github.com/teamupstart/mission-control/commit/5537159fcb3498c159874a4df9f20eb35d6dc983))
* **inbox:** fix scout report publish error in inbox ([#1819](https://github.com/teamupstart/mission-control/issues/1819)) ([32f3bcc](https://github.com/teamupstart/mission-control/commit/32f3bcc84b2d6fee5f9adaeb7f3269d775fe8467))
* **inbox:** link checkout paths in questions answered from the inbox ([#1814](https://github.com/teamupstart/mission-control/issues/1814)) ([98e0470](https://github.com/teamupstart/mission-control/commit/98e04703aa86e1ca2cb02cd9284ab765991d838d))
* **inbox:** open the Attention inbox with the review shortcut ([#1678](https://github.com/teamupstart/mission-control/issues/1678)) ([7e2ea52](https://github.com/teamupstart/mission-control/commit/7e2ea52b3b412dde5ca32ef6281aeb6175184593))
* **inbox:** route session control requests to the attention inbox ([#1690](https://github.com/teamupstart/mission-control/issues/1690)) ([92841a4](https://github.com/teamupstart/mission-control/commit/92841a41ca8ab9ab79593b61e9def05345ce7700))
* **inspector:** allow bounded recovery for exhausted PR reviews ([#1866](https://github.com/teamupstart/mission-control/issues/1866)) ([b11af5f](https://github.com/teamupstart/mission-control/commit/b11af5f3543b86b0bf4385d9c89ab38b7bb4c09a))
* **inspector:** recover from a cancelled repository query ([#1967](https://github.com/teamupstart/mission-control/issues/1967)) ([609b771](https://github.com/teamupstart/mission-control/commit/609b7717f9c05242f581271821d29f9dd5f3d73c))
* **inspector:** yield after reply-batch failures ([#1751](https://github.com/teamupstart/mission-control/issues/1751)) ([d3cc2a0](https://github.com/teamupstart/mission-control/commit/d3cc2a08aad157268e251d4b3ddacc922be403b0))
* keep the edge microphone clickable in the desktop title bar ([#1763](https://github.com/teamupstart/mission-control/issues/1763)) ([119a1b9](https://github.com/teamupstart/mission-control/commit/119a1b986ebf49cbfc4b9333696e7c868dbc2348))
* **keep-awake:** persist the Keep awake choice across restarts and upgrades ([#1713](https://github.com/teamupstart/mission-control/issues/1713)) ([34a1699](https://github.com/teamupstart/mission-control/commit/34a16999064321d40a082be7c9bf7f2289d168f5))
* **launch:** reclaim an orphaned turn-one outcome that is a directory ([#1809](https://github.com/teamupstart/mission-control/issues/1809)) ([414d2a8](https://github.com/teamupstart/mission-control/commit/414d2a879aa2240dcb953365766a0f7d7db54827))
* **lint:** fail on correctness defects ([#1687](https://github.com/teamupstart/mission-control/issues/1687)) ([dc13057](https://github.com/teamupstart/mission-control/commit/dc13057a957b59f7bd013f4d8ab07b56b88652b5))
* **mcp:** return a readable error when workflow run detail exceeds the stdio buffer ([#1999](https://github.com/teamupstart/mission-control/issues/1999)) ([e8acde6](https://github.com/teamupstart/mission-control/commit/e8acde6c0110f93f13c10ef240fad095c8468582))
* **pr-checks:** draw the CI warning as an icon sized to its PR pill ([#1642](https://github.com/teamupstart/mission-control/issues/1642)) ([fcac17c](https://github.com/teamupstart/mission-control/commit/fcac17cb8fefca762ed22655e219abfdca58385c))
* quote resident reference names across the dashboard ([#1774](https://github.com/teamupstart/mission-control/issues/1774)) ([1b105e2](https://github.com/teamupstart/mission-control/commit/1b105e2774bb0cea0c9b99cbc9105d43f4aae768))
* **release:** select Xcode 26.3 for macOS packaging ([#1753](https://github.com/teamupstart/mission-control/issues/1753)) ([1de9dd1](https://github.com/teamupstart/mission-control/commit/1de9dd1d782ad8c6e2ad8ee473fb4ce420bd7e0b))
* **report:** avoid redundant task title presentation ([#1938](https://github.com/teamupstart/mission-control/issues/1938)) ([50a4f14](https://github.com/teamupstart/mission-control/commit/50a4f14e8364d43f5ce87b7ef0bc5bcd9fd7b230))
* **repository:** keep the daemon responsive during staging cleanup ([#1942](https://github.com/teamupstart/mission-control/issues/1942)) ([bc07b94](https://github.com/teamupstart/mission-control/commit/bc07b94f261609465bc64160b6cdbaeecff5c426))
* **residents:** default new Claude Code and Codex profiles to native MCP sources ([#1695](https://github.com/teamupstart/mission-control/issues/1695)) ([b072512](https://github.com/teamupstart/mission-control/commit/b0725122c7ab32046ef21d7745f5e6c520307525))
* **residents:** exclude standing tasks from idle stalls ([#1683](https://github.com/teamupstart/mission-control/issues/1683)) ([6b01ab2](https://github.com/teamupstart/mission-control/commit/6b01ab2cd12404c06e95edce4bd23020c4006ef2))
* **residents:** open a profile's durable state in a viewer ([#1833](https://github.com/teamupstart/mission-control/issues/1833)) ([34282f1](https://github.com/teamupstart/mission-control/commit/34282f1b6f47ca64e46692a6a89303311483e46b))
* **residents:** price GPT-6.2 spend estimates ([#1672](https://github.com/teamupstart/mission-control/issues/1672)) ([2a910f8](https://github.com/teamupstart/mission-control/commit/2a910f80525d83423b371eb449331b3ed336bbc8))
* **residents:** report an expired Claude login instead of a missing MCP server ([#1881](https://github.com/teamupstart/mission-control/issues/1881)) ([02d1d16](https://github.com/teamupstart/mission-control/commit/02d1d16ee4810e00bc65d218554e13909872f2e2))
* **residents:** set Bugfix Inspector reference name ([#1875](https://github.com/teamupstart/mission-control/issues/1875)) ([a30694d](https://github.com/teamupstart/mission-control/commit/a30694de39530bf46997a6632b27bdc6ff877360))
* route Mark done on a stalled session through the Complete dialog ([#1712](https://github.com/teamupstart/mission-control/issues/1712)) ([5b5030b](https://github.com/teamupstart/mission-control/commit/5b5030b044126a15e4580f87729af3f8e7f42b4b))
* **security:** remediate 1 vulnerability ([#1952](https://github.com/teamupstart/mission-control/issues/1952)) ([e3c4b64](https://github.com/teamupstart/mission-control/commit/e3c4b648944183e5da9669a3795b727f2c4b454a))
* **security:** remediate 2 vulnerabilities ([#1928](https://github.com/teamupstart/mission-control/issues/1928)) ([a4bb58c](https://github.com/teamupstart/mission-control/commit/a4bb58c1b92187ef076290cdf65d56ff29ef4b39))
* **sessions:** reduce polling for long-running local commands ([#1996](https://github.com/teamupstart/mission-control/issues/1996)) ([90124c2](https://github.com/teamupstart/mission-control/commit/90124c2fde845bd6e815eb8708ac68aaffd553d9))
* **settings:** scope Inspector wakeups to active workflow gates ([#1922](https://github.com/teamupstart/mission-control/issues/1922)) ([7f3bc91](https://github.com/teamupstart/mission-control/commit/7f3bc91d84669a532823183ea4d438e55ee89fb2))
* **setup:** explain a GitHub token only the login shell sets ([#1730](https://github.com/teamupstart/mission-control/issues/1730)) ([442f2a7](https://github.com/teamupstart/mission-control/commit/442f2a7a33a93c5927524b9159b79b019403afd3))
* **shaping:** bind sign-in begins to the activation they were requested in ([#1787](https://github.com/teamupstart/mission-control/issues/1787)) ([2b9719b](https://github.com/teamupstart/mission-control/commit/2b9719b8669f303b62c6ed3e1ef72fb7ed27c264))
* **shaping:** keep a shaper sign-out across a restart when the store refuses the removal ([#1794](https://github.com/teamupstart/mission-control/issues/1794)) ([cbf3f10](https://github.com/teamupstart/mission-control/commit/cbf3f10edebae98c6b4ebcacd9f873036591a5bf))
* **shaping:** preserve original repository skill contributors ([#1639](https://github.com/teamupstart/mission-control/issues/1639)) ([0acd296](https://github.com/teamupstart/mission-control/commit/0acd2963eceb76825196d33f6d0b8e771e84644e))
* **shaping:** recover a delivered after-work prompt whose retire fails, and a lost first prompt for a running submission ([#1641](https://github.com/teamupstart/mission-control/issues/1641)) ([4d850ae](https://github.com/teamupstart/mission-control/commit/4d850ae1c362550bd0a28677bd55163fb5f5ad0b))
* **shaping:** stop offering a sign-in link another window replaced ([#1799](https://github.com/teamupstart/mission-control/issues/1799)) ([1230876](https://github.com/teamupstart/mission-control/commit/1230876cd55d95ce837430651649cace646296d4))
* **shipping:** put auto-complete tasks above YOLO mode ([#1949](https://github.com/teamupstart/mission-control/issues/1949)) ([fa233d9](https://github.com/teamupstart/mission-control/commit/fa233d92392b453da0640abcedd5666d8ead86c6))
* simplify application updates in Setup ([#1775](https://github.com/teamupstart/mission-control/issues/1775)) ([3631365](https://github.com/teamupstart/mission-control/commit/36313655751c542ea2466c9a335fde2a439b1856))
* **storage:** acknowledge manual measurements immediately ([#2015](https://github.com/teamupstart/mission-control/issues/2015)) ([cad74eb](https://github.com/teamupstart/mission-control/commit/cad74eb06d66d2c6c6ee3b7a0b0ad1d4627f3517))
* **storage:** preserve the remaining walk interval across orderly restarts ([#2000](https://github.com/teamupstart/mission-control/issues/2000)) ([88a1d25](https://github.com/teamupstart/mission-control/commit/88a1d25c3d576b56c1553ef9fe89e1e2d6f68cb3))
* **storage:** stop early storage walks and run du at background priority ([#1870](https://github.com/teamupstart/mission-control/issues/1870)) ([f5026f0](https://github.com/teamupstart/mission-control/commit/f5026f03b134e143f50ac4d9dd0bd7924313a404))
* **task-shaping:** bind each turn-one delivery under its own id so a stale record never reads as current ([#1681](https://github.com/teamupstart/mission-control/issues/1681)) ([bd915db](https://github.com/teamupstart/mission-control/commit/bd915db81ffd30879a33b666e7e4b589a3ed1492))
* **tasks:** keep recurring chats open after pull requests ([#1849](https://github.com/teamupstart/mission-control/issues/1849)) ([ce83dc5](https://github.com/teamupstart/mission-control/commit/ce83dc5b6cf275aba027123bc6be2d3dbd0da88f))
* **tasks:** keep same-session stacked pull requests owned after the primary merges ([#2004](https://github.com/teamupstart/mission-control/issues/2004)) ([6c9bded](https://github.com/teamupstart/mission-control/commit/6c9bdedef5f481f13888f57d3c618f05c23e5051))
* **test:** contain test temp dirs in private roots and sweep crashed runs ([#1832](https://github.com/teamupstart/mission-control/issues/1832)) ([004288b](https://github.com/teamupstart/mission-control/commit/004288bd8a2f18e3b4f84f2af94d14365a9a1cdd))
* **tray:** stream report counts without full report polling ([#1940](https://github.com/teamupstart/mission-control/issues/1940)) ([9f1099a](https://github.com/teamupstart/mission-control/commit/9f1099a725c39f751ed2e8009f02b7832c404d26))
* **voice:** capture push-to-talk directly from the desktop shortcut ([#1943](https://github.com/teamupstart/mission-control/issues/1943)) ([b73eb72](https://github.com/teamupstart/mission-control/commit/b73eb7203163c04b2ebb6fc6bb2d5ec2bd4de957))
* **voice:** deliver five-minute addressed messages on macOS ([#1956](https://github.com/teamupstart/mission-control/issues/1956)) ([9f44d7a](https://github.com/teamupstart/mission-control/commit/9f44d7aa7d8559c5451c016c6a9d5a38780dd5b1))
* **voice:** deliver up to a minute of continuous speech as one message ([#1788](https://github.com/teamupstart/mission-control/issues/1788)) ([370057c](https://github.com/teamupstart/mission-control/commit/370057c2c6a51d627ff447e9e970769913d31cf4))
* **voice:** dismiss a queued voice card when it is clicked ([#1880](https://github.com/teamupstart/mission-control/issues/1880)) ([0abb41d](https://github.com/teamupstart/mission-control/commit/0abb41d82b81cb857749e90ebe617965c537dd66))
* **voice:** finish separated captures safely across clears and retries ([#1795](https://github.com/teamupstart/mission-control/issues/1795)) ([5633208](https://github.com/teamupstart/mission-control/commit/5633208f3524975560e230d7017a39e1b9535c90))
* **voice:** give long tray transcripts more room to scroll ([#1764](https://github.com/teamupstart/mission-control/issues/1764)) ([b005cdc](https://github.com/teamupstart/mission-control/commit/b005cdc8960154aab958891f24d920d89895b779))
* **voice:** hide live transcripts five seconds after the last new word ([#1786](https://github.com/teamupstart/mission-control/issues/1786)) ([582b11d](https://github.com/teamupstart/mission-control/commit/582b11d8451a141cd1d0f850a17520bea709b014))
* **voice:** honor spoken cancel that starts during the countdown ([#1760](https://github.com/teamupstart/mission-control/issues/1760)) ([890741a](https://github.com/teamupstart/mission-control/commit/890741a675b981bcf6179938404c67386a4c6703))
* **voice:** keep live words visible after a wordless final ([#1930](https://github.com/teamupstart/mission-control/issues/1930)) ([c1af26f](https://github.com/teamupstart/mission-control/commit/c1af26f9e619aca286ab1782682317a038a16ce7))
* **voice:** keep session card titles in Push-to-talk and show the call sign while held ([#1883](https://github.com/teamupstart/mission-control/issues/1883)) ([f17bb91](https://github.com/teamupstart/mission-control/commit/f17bb91b3d55eb08870951d624e9971ef67fba65))
* **voice:** keep unnamed replies live through a slow first clock sample and a suspended dashboard ([#1830](https://github.com/teamupstart/mission-control/issues/1830)) ([6c12693](https://github.com/teamupstart/mission-control/commit/6c12693c3baea7f404e689e3a92f47d7b76c03ac))
* **voice:** list residents and running sessions in Who you can address, capped at 20 rows ([#1884](https://github.com/teamupstart/mission-control/issues/1884)) ([526b1e8](https://github.com/teamupstart/mission-control/commit/526b1e8b96b464be4fc9f01bc15ab6d00d50b40a))
* **voice:** play Mission Control voice samples when the daemon runs under Electron ([#1885](https://github.com/teamupstart/mission-control/issues/1885)) ([671dc95](https://github.com/teamupstart/mission-control/commit/671dc9548d47aaa8e4066652ced8d4828c3d3193))
* **voice:** preserve spoken Cancel during roster correction ([#1770](https://github.com/teamupstart/mission-control/issues/1770)) ([ba9e872](https://github.com/teamupstart/mission-control/commit/ba9e8726d3f686fae85c8e9100fa5e4a6d63965f))
* **voice:** prevent SwiftPM binary download stalls ([#1780](https://github.com/teamupstart/mission-control/issues/1780)) ([41b8590](https://github.com/teamupstart/mission-control/commit/41b8590fa63f3daefc9982cd5ca6c52a244abf62))
* **voice:** recover missed receipts and retry unconfirmed placement saves ([#1748](https://github.com/teamupstart/mission-control/issues/1748)) ([3319498](https://github.com/teamupstart/mission-control/commit/331949813d519f0559940ad37a61f1038becabd6))
* **voice:** recover refused spoken claims before runtime handoff ([#1722](https://github.com/teamupstart/mission-control/issues/1722)) ([4eda49a](https://github.com/teamupstart/mission-control/commit/4eda49a0a6c42428dba724eb3277f59480bd3081))
* **voice:** remove Answer aloud from the conversation composer ([#1969](https://github.com/teamupstart/mission-control/issues/1969)) ([a373dd9](https://github.com/teamupstart/mission-control/commit/a373dd9fa94831bde0e43c1fe75810102aea8064))
* **voice:** restore push-to-talk delivery through the desktop endpoint ([#1987](https://github.com/teamupstart/mission-control/issues/1987)) ([cb88e27](https://github.com/teamupstart/mission-control/commit/cb88e27ae126910ba64675a324bdd575ddcf5db6))
* **voice:** route a shared spoken name to its sole running agent ([#2016](https://github.com/teamupstart/mission-control/issues/2016)) ([8388b20](https://github.com/teamupstart/mission-control/commit/8388b207b9aeab836d6d286fb888355cd4cb1009))
* **voice:** send a push-to-talk hold as one message on release ([#1803](https://github.com/teamupstart/mission-control/issues/1803)) ([870197c](https://github.com/teamupstart/mission-control/commit/870197c873bf35615cf46ed52ab07d9ff421abe6))
* **voice:** show call signs and reference names on cards in Push-to-talk ([#1802](https://github.com/teamupstart/mission-control/issues/1802)) ([89d9b11](https://github.com/teamupstart/mission-control/commit/89d9b1146b9ea7e455adfc750ce05d9d4ceae061))
* **voice:** stack pending floating pills and keep the live transcript clear of toasts ([#1801](https://github.com/teamupstart/mission-control/issues/1801)) ([e071f57](https://github.com/teamupstart/mission-control/commit/e071f57ce00b5da75b4ae45974e67bd0483ad240))
* **voice:** stop appending report requests to spoken messages ([#1756](https://github.com/teamupstart/mission-control/issues/1756)) ([f4c7eda](https://github.com/teamupstart/mission-control/commit/f4c7edafa8bea64eddcc58436018fcebf4cdaa6b))
* **voice:** trust the system certificate store for daemon downloads ([#1754](https://github.com/teamupstart/mission-control/issues/1754)) ([9c8508e](https://github.com/teamupstart/mission-control/commit/9c8508e46af5620b2d2550cd78e3a83b4bcaddfa))
* **web:** clear React hooks and accessibility lint and make it an error ([#1831](https://github.com/teamupstart/mission-control/issues/1831)) ([c3cb972](https://github.com/teamupstart/mission-control/commit/c3cb9722242eb4463e2fdac2954e8022a46e478f))
* **web:** say when Keep awake is off in the live indicator ([#1998](https://github.com/teamupstart/mission-control/issues/1998)) ([9a647ce](https://github.com/teamupstart/mission-control/commit/9a647ce559300f5f68bd4757eef1214b9a597d10))
* **work-unit:** stop displaying the work unit id in the dashboard ([#1664](https://github.com/teamupstart/mission-control/issues/1664)) ([20a9b1c](https://github.com/teamupstart/mission-control/commit/20a9b1c1cafe4335c855939a52c3f8e932796ca5))
* **workflows:** accept null optional fields in model replies and name the real parse miss ([#1652](https://github.com/teamupstart/mission-control/issues/1652)) ([17e0c74](https://github.com/teamupstart/mission-control/commit/17e0c7409131a3ab485667dfd00f510861298e01))
* **workflows:** accept repository review CLI builds at or above a verified minimum ([#1839](https://github.com/teamupstart/mission-control/issues/1839)) ([4ee6c10](https://github.com/teamupstart/mission-control/commit/4ee6c103a85265436d19dee989f07fb8920616ee))
* **workflows:** allow repair grants after snapshot capture fails ([#1962](https://github.com/teamupstart/mission-control/issues/1962)) ([b079e99](https://github.com/teamupstart/mission-control/commit/b079e99331fbd31ad5d57c0a6ab45977a4e75715))
* **workflows:** authenticate read-only repository reviews ([#1856](https://github.com/teamupstart/mission-control/issues/1856)) ([044ca6f](https://github.com/teamupstart/mission-control/commit/044ca6f399a73f3f20f84369d2a5354696822813))
* **workflows:** double the Local Inspector review timeout ([#1877](https://github.com/teamupstart/mission-control/issues/1877)) ([b5a335b](https://github.com/teamupstart/mission-control/commit/b5a335bbcd5d17493f8db7fa0a81bde45661baad))
* **workflows:** explain low-space snapshot failures and retry capture safely ([#1965](https://github.com/teamupstart/mission-control/issues/1965)) ([d8e0f31](https://github.com/teamupstart/mission-control/commit/d8e0f31d576965cfee94d58353740236b66e3b8a))
* **workflows:** finish half-removed check worktrees and resubmit cleanup-blocked runs ([#1954](https://github.com/teamupstart/mission-control/issues/1954)) ([dd7dae3](https://github.com/teamupstart/mission-control/commit/dd7dae39019e8b25c1746a25067e11dbe12095ed))
* **workflows:** finish PR actions for unchanged repositories ([#1673](https://github.com/teamupstart/mission-control/issues/1673)) ([f34b140](https://github.com/teamupstart/mission-control/commit/f34b1404375209b40e34d6777afc9bd242766334))
* **workflows:** hold Inspector gates whose pull request finished before entry ([#1812](https://github.com/teamupstart/mission-control/issues/1812)) ([7f9a248](https://github.com/teamupstart/mission-control/commit/7f9a2481ed5aa37c786eeb4abc10ab02fb503d63))
* **workflows:** honor operator decisions recorded during a run ([#1971](https://github.com/teamupstart/mission-control/issues/1971)) ([004695d](https://github.com/teamupstart/mission-control/commit/004695d8c329f9b7dfbf6fec438ec627a24e2bea))
* **workflows:** honor the Inspector Command deadline for repository reviews ([#1964](https://github.com/teamupstart/mission-control/issues/1964)) ([9bcc878](https://github.com/teamupstart/mission-control/commit/9bcc878310a6e13a2ce9c1e755c44a226a958396))
* **workflows:** index coverage by staging id and sweep orphaned staging once per retention pass ([#1916](https://github.com/teamupstart/mission-control/issues/1916)) ([1f5af63](https://github.com/teamupstart/mission-control/commit/1f5af638a91c2254a11d8d5887f496b128eb0a89))
* **workflows:** inherit review evidence across PR publication ([#1909](https://github.com/teamupstart/mission-control/issues/1909)) ([fdd08bb](https://github.com/teamupstart/mission-control/commit/fdd08bbe355f7d3fad1a8ee3a87efd490cb160ba))
* **workflows:** keep a host sleep from spending Persona and check retry budgets ([#1820](https://github.com/teamupstart/mission-control/issues/1820)) ([044b634](https://github.com/teamupstart/mission-control/commit/044b63452187e7cccce0131e8769c85ba262a941))
* **workflows:** keep a returned Local Inspector review charged when its result is rejected ([#1810](https://github.com/teamupstart/mission-control/issues/1810)) ([145c7bc](https://github.com/teamupstart/mission-control/commit/145c7bc8e403fc0c6ffaba3f741244f859d8a5ac))
* **workflows:** keep follow-through after a clean Inspector-only repair ([#1792](https://github.com/teamupstart/mission-control/issues/1792)) ([77c9651](https://github.com/teamupstart/mission-control/commit/77c96511b91f3e056c8c71911d4279a06dcb16c7))
* **workflows:** omit historical payloads from repository snapshots ([#1925](https://github.com/teamupstart/mission-control/issues/1925)) ([5e2f9f9](https://github.com/teamupstart/mission-control/commit/5e2f9f993e244edc65d32e1a2f45f4d5d8d5f194))
* **workflows:** preserve accepted review across CI follow-through ([#1827](https://github.com/teamupstart/mission-control/issues/1827)) ([7c902e1](https://github.com/teamupstart/mission-control/commit/7c902e1ee5060bdbd7022dcf1643002c5987d1bb))
* **workflows:** preserve CodeRabbit allowance on infrastructure failures ([#1745](https://github.com/teamupstart/mission-control/issues/1745)) ([82730e7](https://github.com/teamupstart/mission-control/commit/82730e7ca95136fee82ddd604e3937dcd911b730))
* **workflows:** preserve linked checkout capture during ref packing ([#1963](https://github.com/teamupstart/mission-control/issues/1963)) ([3cfbc3a](https://github.com/teamupstart/mission-control/commit/3cfbc3a27a4c3c77ba8d10fc1b762f34e1551982))
* **workflows:** preserve text evidence citations across repairs ([#1959](https://github.com/teamupstart/mission-control/issues/1959)) ([9849918](https://github.com/teamupstart/mission-control/commit/9849918a3592c8e3a6a5f408c647feca7bab934c))
* **workflows:** preserve the frozen capture across transcript appends ([#2003](https://github.com/teamupstart/mission-control/issues/2003)) ([c0cfd53](https://github.com/teamupstart/mission-control/commit/c0cfd53aa08541ce3a90795b9b5edb98d7c6b4e5))
* **workflows:** prevent repeat review after publication follow-through ([#1724](https://github.com/teamupstart/mission-control/issues/1724)) ([b7efea2](https://github.com/teamupstart/mission-control/commit/b7efea2c5a09d96f4fc677f884d3d277ef672e96))
* **workflows:** re-check a session action after its session returns ([#1797](https://github.com/teamupstart/mission-control/issues/1797)) ([28ccd6d](https://github.com/teamupstart/mission-control/commit/28ccd6d58cb00d0cb2b0b0522b4e0e351eeedf76))
* **workflows:** reconcile publication readback before Foreman handoff ([#1887](https://github.com/teamupstart/mission-control/issues/1887)) ([1ec5d6b](https://github.com/teamupstart/mission-control/commit/1ec5d6bb6692fdbabfce6c6d91ac43e296bd4958))
* **workflows:** record missing identity-less repository snapshots once ([#1978](https://github.com/teamupstart/mission-control/issues/1978)) ([6bb4d36](https://github.com/teamupstart/mission-control/commit/6bb4d36b2846ef8a2563f5d699f799cf67c2e2ea))
* **workflows:** record why a parked run's resumption failed and block repeated failures ([#1851](https://github.com/teamupstart/mission-control/issues/1851)) ([10a1a0f](https://github.com/teamupstart/mission-control/commit/10a1a0fda2a504a071c621e17fe2cb831f2387b9))
* **workflows:** recover CodeRabbit worktree probe timeouts ([#1821](https://github.com/teamupstart/mission-control/issues/1821)) ([5aa628d](https://github.com/teamupstart/mission-control/commit/5aa628de9b968f50b14ac2ae679305c2ab1105f2))
* **workflows:** recover only actionable submissions at daemon startup ([#1879](https://github.com/teamupstart/mission-control/issues/1879)) ([f80d00e](https://github.com/teamupstart/mission-control/commit/f80d00e5b5c16e4d619b40c97ea619198c906951))
* **workflows:** release repository snapshots after their last consumer ([#1941](https://github.com/teamupstart/mission-control/issues/1941)) ([f149922](https://github.com/teamupstart/mission-control/commit/f1499228a52a9f9c47eaef048119561603373cec))
* **workflows:** release repository snapshots when repair rounds finish ([#1951](https://github.com/teamupstart/mission-control/issues/1951)) ([91b7d26](https://github.com/teamupstart/mission-control/commit/91b7d26e7181db970f84e4112115c7ce4c6a87e4))
* **workflows:** resolve Persona citations against frozen evidence ([#1947](https://github.com/teamupstart/mission-control/issues/1947)) ([f755fab](https://github.com/teamupstart/mission-control/commit/f755fabe57f7b4ba28a694ce7fc472b0c9f44db5))
* **workflows:** resume Inspector after granting the first repair round ([#1868](https://github.com/teamupstart/mission-control/issues/1868)) ([ec0b154](https://github.com/teamupstart/mission-control/commit/ec0b15460b4e9ab60beb6db27d3f6f56c15c3ccc))
* **workflows:** reuse clean CodeRabbit reviews on unchanged repairs ([#1743](https://github.com/teamupstart/mission-control/issues/1743)) ([6815455](https://github.com/teamupstart/mission-control/commit/6815455f4a3c91a60ebe6666eb26b2c7d04ad637))
* **workflows:** route built-in reviewers through Persona defaults ([#1915](https://github.com/teamupstart/mission-control/issues/1915)) ([1fa85e2](https://github.com/teamupstart/mission-control/commit/1fa85e258962c112d77f2b1a78f20921a277ad68))
* **workflows:** select current Inspector heads after repair grants ([#1726](https://github.com/teamupstart/mission-control/issues/1726)) ([3319c65](https://github.com/teamupstart/mission-control/commit/3319c65c1cb3f45fc658844cc19f125b910d0be4))
* **workflows:** share session action captures across observers ([#1693](https://github.com/teamupstart/mission-control/issues/1693)) ([4d919f4](https://github.com/teamupstart/mission-control/commit/4d919f4d281a0be5a821cde5e3ae88e8df9a2922))
* **worktrees:** delete Electron-bearing checkout trees through rm -rf ([#1823](https://github.com/teamupstart/mission-control/issues/1823)) ([28b6ea6](https://github.com/teamupstart/mission-control/commit/28b6ea6444dfb3518c3e57b524b4f8f4a92f553a))
* **worktrees:** prevent nested Swift checkouts from draining check slots ([#1929](https://github.com/teamupstart/mission-control/issues/1929)) ([5224857](https://github.com/teamupstart/mission-control/commit/52248572a5536c297a2354744619baa98b876abd))
* **worktrees:** return finished tasks' pool slots instead of holding them for the window ([#1864](https://github.com/teamupstart/mission-control/issues/1864)) ([e08a3da](https://github.com/teamupstart/mission-control/commit/e08a3daa460be9b167be8eca17e6076f66bfd3cb))
* **worktrees:** stop quarantining check slots for Go shipped in Node packages ([#1847](https://github.com/teamupstart/mission-control/issues/1847)) ([2227500](https://github.com/teamupstart/mission-control/commit/2227500daec77157a3f5ede6fc97a9dd5dcf92cb))


### Performance Improvements

* **db:** create a fresh database's schema in one transaction ([#1651](https://github.com/teamupstart/mission-control/issues/1651)) ([0d6bcb6](https://github.com/teamupstart/mission-control/commit/0d6bcb631f1f9799a6426a82415cb256a6e28633))


### Reverts

* **fleet:** explain workflow hold reasons and next actors ([#1610](https://github.com/teamupstart/mission-control/issues/1610)) ([#1628](https://github.com/teamupstart/mission-control/issues/1628)) ([1f99669](https://github.com/teamupstart/mission-control/commit/1f9966900a89f9b91ee00eadea927ebcbd5d503a))

## [2.3.0](https://github.com/teamupstart/mission-control/compare/v2.2.0...v2.3.0) (2026-11-21)


### Features

* **async-input:** show whether a question's agent is working or stopped on every dashboard surface ([#1616](https://github.com/teamupstart/mission-control/issues/1616)) ([2147ff3](https://github.com/teamupstart/mission-control/commit/2147ff336c03a8af9512aca369d7affd313bb49c))
* **backlog:** change pinned revisions and origin dependencies together ([#1611](https://github.com/teamupstart/mission-control/issues/1611)) ([af3836f](https://github.com/teamupstart/mission-control/commit/af3836fc7cd014a11f75944bf9362ed5adbbfa7c))
* **feature-flags:** add phase 1 flag core ([#1534](https://github.com/teamupstart/mission-control/issues/1534)) ([5e414b9](https://github.com/teamupstart/mission-control/commit/5e414b9cd44a9981e8e6698eaa96c0452d9438a8))
* **github:** automatically update required PR branches ([#1553](https://github.com/teamupstart/mission-control/issues/1553)) ([27161d5](https://github.com/teamupstart/mission-control/commit/27161d52c30bcc5ad1082d06f946f79787f5aead))
* **headless-mode:** dispatch options, drafts and banner (P5) ([#1582](https://github.com/teamupstart/mission-control/issues/1582)) ([19b13df](https://github.com/teamupstart/mission-control/commit/19b13dfd10250d97645cdb175aeac86f51a9f6fc))
* **headless-mode:** home sessions, launcher decision and dispatch-intent rules ([#1564](https://github.com/teamupstart/mission-control/issues/1564)) ([891fd24](https://github.com/teamupstart/mission-control/commit/891fd246eb6f2cf160b4a554d76dee46ab3613c1))
* **headless-mode:** mctl registry, mod and pane skeleton, and shared fakes (P2) ([#1563](https://github.com/teamupstart/mission-control/issues/1563)) ([2d62860](https://github.com/teamupstart/mission-control/commit/2d628607335f15cf276124307fd1fff0407925c8))
* **headless-mode:** read-only inbox, receipted answers and revision-checked approval (P4) ([#1580](https://github.com/teamupstart/mission-control/issues/1580)) ([f1dde76](https://github.com/teamupstart/mission-control/commit/f1dde76fb41a53c0595668a5033d9cbf3d0a6291))
* **line:** reach the Line's drawers from the Console when the Line is off ([#1520](https://github.com/teamupstart/mission-control/issues/1520)) ([3f64484](https://github.com/teamupstart/mission-control/commit/3f64484cdb9dcb4368bf729094ffd807a95cc708))
* **residents:** attach multiple repositories to residents ([#1535](https://github.com/teamupstart/mission-control/issues/1535)) ([36204c8](https://github.com/teamupstart/mission-control/commit/36204c805a3dc7b06b575c462c72a21529465274))
* **residents:** fold the Residents drawer's Profiles launch list behind a preview ([#1600](https://github.com/teamupstart/mission-control/issues/1600)) ([e894ec0](https://github.com/teamupstart/mission-control/commit/e894ec0e21b7be65c0757be2b4802628ab3191a4))
* **residents:** let a resident sleep outside weekly active hours ([#1550](https://github.com/teamupstart/mission-control/issues/1550)) ([926ab4c](https://github.com/teamupstart/mission-control/commit/926ab4c9b573f8793adcd997158b46216b8d3972))
* **reviews:** deliver async answers and manage open questions ([#1614](https://github.com/teamupstart/mission-control/issues/1614)) ([07af177](https://github.com/teamupstart/mission-control/commit/07af17780b65996e23e66f5162b184e3365f8377))
* **reviews:** file request_input questions without stopping behind async-input ([#1607](https://github.com/teamupstart/mission-control/issues/1607)) ([97b76fb](https://github.com/teamupstart/mission-control/commit/97b76fb8278d882e06f84b9a20fc9190236bca94))
* **reviews:** let the operator snooze request_input questions with Remind me later ([#1510](https://github.com/teamupstart/mission-control/issues/1510)) ([9df8e81](https://github.com/teamupstart/mission-control/commit/9df8e81ab0bc17cc9a30d3acdea43c98eebbf551))
* **schedules:** let a recurring mission file a chat ([#1533](https://github.com/teamupstart/mission-control/issues/1533)) ([6045ad4](https://github.com/teamupstart/mission-control/commit/6045ad41eb9844b31ec10b9b43cf969bd19e403d))
* **session-control:** let a session ask the operator for control of other sessions ([#1604](https://github.com/teamupstart/mission-control/issues/1604)) ([219f98b](https://github.com/teamupstart/mission-control/commit/219f98b9582e187d75fe59545769ad022f2a4aa6))
* **sessions:** hide sessions started outside Mission Control by default ([#1500](https://github.com/teamupstart/mission-control/issues/1500)) ([ddf36e8](https://github.com/teamupstart/mission-control/commit/ddf36e811d804aaeada5c17f4c2e059782808572))
* **settings:** add feature flags panel ([#1537](https://github.com/teamupstart/mission-control/issues/1537)) ([9706d8e](https://github.com/teamupstart/mission-control/commit/9706d8ec1e967af4655bfd30283a0749f3876719))
* **settings:** enable all feature flags when opting in to alpha ([#1578](https://github.com/teamupstart/mission-control/issues/1578)) ([45f5915](https://github.com/teamupstart/mission-control/commit/45f59154715bde8c249a55ba23584110bcc90fde))
* **setup:** hide the ai-conductor integration behind one switch ([#1523](https://github.com/teamupstart/mission-control/issues/1523)) ([8f5acf9](https://github.com/teamupstart/mission-control/commit/8f5acf9d26eb2898ca6d7838076b5cb8ee448cfe))
* **shaping:** add the repository-files built-in gatherer (Phase 6) ([#1598](https://github.com/teamupstart/mission-control/issues/1598)) ([cc3eacd](https://github.com/teamupstart/mission-control/commit/cc3eacd587e2a0f1e512a31b250f0c8a3ff0de47))
* **shaping:** add the task shaping core behind the task-shaping preview ([#1558](https://github.com/teamupstart/mission-control/issues/1558)) ([f949c1f](https://github.com/teamupstart/mission-control/commit/f949c1fa20be39605682040a640fa111632d92b0))
* **shaping:** mcp and http transports, call-time references and scrubbing ([#1592](https://github.com/teamupstart/mission-control/issues/1592)) ([3c8e960](https://github.com/teamupstart/mission-control/commit/3c8e9609d60855bf24e452f74fa1ea7eb1c47fa3))
* **shipping:** enable CodeRabbit follow-up by default ([#1556](https://github.com/teamupstart/mission-control/issues/1556)) ([d2de1d3](https://github.com/teamupstart/mission-control/commit/d2de1d31d2db2a1a920f5c998df8dd91ff5081f6))
* **tasks:** give every task a work unit id ([#1619](https://github.com/teamupstart/mission-control/issues/1619)) ([3e68765](https://github.com/teamupstart/mission-control/commit/3e687657133cee66ed53c40d7f39cffa5c392439))
* **tasks:** hibernate a task and resume its conversation later ([#1566](https://github.com/teamupstart/mission-control/issues/1566)) ([02dba52](https://github.com/teamupstart/mission-control/commit/02dba52a2048d852c04b1680feb27954d62280d2))
* **telemetry:** distinguish confirmed dashboard chat interactions ([#1521](https://github.com/teamupstart/mission-control/issues/1521)) ([2db5a10](https://github.com/teamupstart/mission-control/commit/2db5a10c98cdbc40064873d1e0c78ec945bb141e))
* **worktrees:** make task retention window configurable ([#1508](https://github.com/teamupstart/mission-control/issues/1508)) ([1c1f5a6](https://github.com/teamupstart/mission-control/commit/1c1f5a669a8443c9175bfa6cfa2c318dcc01cdb8))
* **worktrees:** recover quarantined slots with operator approval ([#1507](https://github.com/teamupstart/mission-control/issues/1507)) ([59fad92](https://github.com/teamupstart/mission-control/commit/59fad92cdfed6252f736e29b26d0f9e7de2d5642))


### Bug Fixes

* **backups:** settle idle native backups and bound test waits ([#1601](https://github.com/teamupstart/mission-control/issues/1601)) ([ca25b6b](https://github.com/teamupstart/mission-control/commit/ca25b6bd8bc287fe70da8980d6db5fd03386d30f))
* **conversation:** preview and link mock-ups presented beside a blocking request_input ([#1509](https://github.com/teamupstart/mission-control/issues/1509)) ([4036bfd](https://github.com/teamupstart/mission-control/commit/4036bfdad2c88579e8054df079ecd54c85c9c4ba))
* **dispatch:** link environment warnings straight to their Setup row ([#1506](https://github.com/teamupstart/mission-control/issues/1506)) ([536ba37](https://github.com/teamupstart/mission-control/commit/536ba376173132f3a07e4fe8237259ef91d61c62))
* **foreman:** retain captured evidence in completion review ([#1597](https://github.com/teamupstart/mission-control/issues/1597)) ([4460522](https://github.com/teamupstart/mission-control/commit/44605220ba68d679138b37aae46ed16c7184b8bb))
* **headless-mode:** inbox follow-up: every pending request, takeover scoping, run ownership (P4) ([#1593](https://github.com/teamupstart/mission-control/issues/1593)) ([cb1b7d2](https://github.com/teamupstart/mission-control/commit/cb1b7d2086a5399896277dbb5c009b76ec72c304))
* **inspector:** enable Live mode on fresh installs ([#1554](https://github.com/teamupstart/mission-control/issues/1554)) ([b8fe590](https://github.com/teamupstart/mission-control/commit/b8fe590b279a6d4061469145326ac25e47604a80))
* **pi:** bundle OAuth providers and surface failed turns ([#1531](https://github.com/teamupstart/mission-control/issues/1531)) ([38cc5d4](https://github.com/teamupstart/mission-control/commit/38cc5d4da4ff9dcd36a8140036b2bf9d880ba23d))
* **pr-checks:** clear a CI failure once a later run of the same check passes ([#1524](https://github.com/teamupstart/mission-control/issues/1524)) ([d038b9d](https://github.com/teamupstart/mission-control/commit/d038b9d9322cc8b59046693bb967dd1df9756645))
* report CI conclusions and link directly to check jobs ([#1602](https://github.com/teamupstart/mission-control/issues/1602)) ([c8762c7](https://github.com/teamupstart/mission-control/commit/c8762c702033104bd6095b36ff462e48995c8884))
* **residents:** keep the Board's gutter beside the Residents drawer ([#1599](https://github.com/teamupstart/mission-control/issues/1599)) ([b6db3e2](https://github.com/teamupstart/mission-control/commit/b6db3e2b0b5ce02292774cb09f9586c262827887))
* **residents:** launch Codex with isolated home configuration ([#1522](https://github.com/teamupstart/mission-control/issues/1522)) ([25c7a93](https://github.com/teamupstart/mission-control/commit/25c7a93ea0a684b31333c0e91febb8b3e2fd892c))
* **residents:** launch resident sessions with Foreman uninvited ([#1555](https://github.com/teamupstart/mission-control/issues/1555)) ([3528577](https://github.com/teamupstart/mission-control/commit/35285772c434b1f63bae1a37ffeba279a4c4a61a))
* **residents:** let Codex native-MCP residents launch over Mission Control's own setup registration ([#1587](https://github.com/teamupstart/mission-control/issues/1587)) ([48049a6](https://github.com/teamupstart/mission-control/commit/48049a6dc4312423d24f7a6db18a69768907c422))
* **residents:** let Codex use native MCP sources ([#1557](https://github.com/teamupstart/mission-control/issues/1557)) ([cdc89a1](https://github.com/teamupstart/mission-control/commit/cdc89a1daaad10012aa03bb9cc912b0f8282f5cc))
* **reviews:** always offer text entry in request_input ([#1540](https://github.com/teamupstart/mission-control/issues/1540)) ([d4cf02c](https://github.com/teamupstart/mission-control/commit/d4cf02cb286fbaa455c062251e08ee48a18b5989))
* **reviews:** withdraw a request_input card its own retry replaces ([#1538](https://github.com/teamupstart/mission-control/issues/1538)) ([942d8be](https://github.com/teamupstart/mission-control/commit/942d8be80533df88e13041546b2a75c49681be56))
* **sessions:** stop a late hook from re-arming a completed work cycle ([#1497](https://github.com/teamupstart/mission-control/issues/1497)) ([bbfc0f3](https://github.com/teamupstart/mission-control/commit/bbfc0f399085bb404f4699464a8a29c16e57759f))
* **setup:** offer Open cmux for stale control sockets ([#1515](https://github.com/teamupstart/mission-control/issues/1515)) ([f1ecb1e](https://github.com/teamupstart/mission-control/commit/f1ecb1e1a4d1fb1e71723ba68e6d8bbb07466737))
* **setup:** start installers on the default terminal and install Herdr and CodeRabbit with Homebrew ([#1518](https://github.com/teamupstart/mission-control/issues/1518)) ([232ba84](https://github.com/teamupstart/mission-control/commit/232ba844acd853bef46c54b1d3677c8405916ad5))
* **shaping:** daemon-bound revisions, guarded shaping writes, and the settings panel review fixes ([#1595](https://github.com/teamupstart/mission-control/issues/1595)) ([a71d680](https://github.com/teamupstart/mission-control/commit/a71d6804288f27c35f26b77b5e8b284e818f0e0d))
* **skills:** respect planning workflow ownership ([#1496](https://github.com/teamupstart/mission-control/issues/1496)) ([ae82950](https://github.com/teamupstart/mission-control/commit/ae82950be9a0264d8ea3c53dd0741ac8e4f5cf86))
* **stacking:** allow stacks up to ten pull requests deep ([#1536](https://github.com/teamupstart/mission-control/issues/1536)) ([366bc23](https://github.com/teamupstart/mission-control/commit/366bc23e71959286d64b308cfcab32ba96dada60))
* **tasks:** keep chats open after pull requests merge ([#1532](https://github.com/teamupstart/mission-control/issues/1532)) ([5a3c1fd](https://github.com/teamupstart/mission-control/commit/5a3c1fd5c67de6c430b0f23b546c6ecf5672af61))
* **tasks:** recover and cancel tasks without sessions ([#1501](https://github.com/teamupstart/mission-control/issues/1501)) ([59d2e63](https://github.com/teamupstart/mission-control/commit/59d2e639dac7dd7d0b5f64ce8f83c97707810e70))
* **tests:** resolve a relative spawn-trace directory before descendants inherit it ([#1613](https://github.com/teamupstart/mission-control/issues/1613)) ([d5e8685](https://github.com/teamupstart/mission-control/commit/d5e8685ffdc6cacfeadc4da4c835c2b5843f9bef))
* **trust:** finish adding after repository grants are saved ([#1514](https://github.com/teamupstart/mission-control/issues/1514)) ([c4696f9](https://github.com/teamupstart/mission-control/commit/c4696f94ab6d3383bac39b2f413c5ba977e129aa))
* **workflows:** accept merged publication in pull request actions ([#1615](https://github.com/teamupstart/mission-control/issues/1615)) ([19b92e4](https://github.com/teamupstart/mission-control/commit/19b92e43a45c6524b8d5d59fc600a71e97bda862))
* **workflows:** defer PR publication evidence until the PR action ([#1605](https://github.com/teamupstart/mission-control/issues/1605)) ([7d3fe30](https://github.com/teamupstart/mission-control/commit/7d3fe30fb1362ca5a3461c715cdb4dd72d725a89))
* **workflows:** deliver Inspector findings across published-tree holds ([#1618](https://github.com/teamupstart/mission-control/issues/1618)) ([e8990fd](https://github.com/teamupstart/mission-control/commit/e8990fde84c6aabb5c47a1bc51725a063553fa80))
* **workflows:** distinguish published changes needing fresh review ([#1609](https://github.com/teamupstart/mission-control/issues/1609)) ([a536656](https://github.com/teamupstart/mission-control/commit/a536656d2321bdcdb99c2064c843cf86785dde52))
* **workflows:** quarantine pooled checks with ignored Go source ([#1603](https://github.com/teamupstart/mission-control/issues/1603)) ([5d8a8b3](https://github.com/teamupstart/mission-control/commit/5d8a8b34646f643e2435a8447383db1e3567b8d7))
* **workflows:** recover frozen PR criteria and defer publication proof ([#1608](https://github.com/teamupstart/mission-control/issues/1608)) ([9f4db63](https://github.com/teamupstart/mission-control/commit/9f4db63087b86a44703ae2cbc94ed0f703fc88a0))
* **workflows:** recover unsent Inspector feedback on session return ([#1552](https://github.com/teamupstart/mission-control/issues/1552)) ([a5f648f](https://github.com/teamupstart/mission-control/commit/a5f648fc8409d9855d85e9645c1a00a59b8f59eb))
* **workflows:** retry recoverable CodeRabbit disconnects ([#1606](https://github.com/teamupstart/mission-control/issues/1606)) ([2c41720](https://github.com/teamupstart/mission-control/commit/2c41720a0ba5f5ef1594395885eacdd43648d9e0))
* **workflows:** stop the Inspector gate reporting open pull requests as closed ([#1499](https://github.com/teamupstart/mission-control/issues/1499)) ([a843485](https://github.com/teamupstart/mission-control/commit/a84348595e14dbae9b03cd3d841edce2baeeca99))
* **worktrees:** confirm idle slot HEAD changes before quarantine ([#1516](https://github.com/teamupstart/mission-control/issues/1516)) ([c67533c](https://github.com/teamupstart/mission-control/commit/c67533cc86daf5bcb80bdb5ed2ac408868a15210))
* **worktrees:** let Destroy remove slots Git no longer recognizes ([#1517](https://github.com/teamupstart/mission-control/issues/1517)) ([18f61c7](https://github.com/teamupstart/mission-control/commit/18f61c76edae3fefda0fb49996d152e15e0415fc))
* **worktrees:** reclaim quarantined orphan leases safely ([#1519](https://github.com/teamupstart/mission-control/issues/1519)) ([0c60dac](https://github.com/teamupstart/mission-control/commit/0c60dac0ee3e4cb06bdf0660c8174a17dc235d35))


### Performance Improvements

* **tests:** cut the git processes the test suite spawns ([#1591](https://github.com/teamupstart/mission-control/issues/1591)) ([9bd824f](https://github.com/teamupstart/mission-control/commit/9bd824fa2975623aa6709f120f9b01c1d6818126))

## [2.2.0](https://github.com/teamupstart/mission-control/compare/v2.1.0...v2.2.0) (2026-11-16)


### Features

* **archives:** publish explicitly selected Git-ignored reports ([#1411](https://github.com/teamupstart/mission-control/issues/1411)) ([f74c6db](https://github.com/teamupstart/mission-control/commit/f74c6db1f59e4965f9964d0d1ee30a9bcd25bd94))
* **backlog:** search and filter the backlog by dependencies and autopilot ([#1400](https://github.com/teamupstart/mission-control/issues/1400)) ([53589e7](https://github.com/teamupstart/mission-control/commit/53589e7b2b741a4deb64d24889d56dfbf5fbf9fb))
* **backups:** bound database backups by settings and schedule them by wall clock ([#1432](https://github.com/teamupstart/mission-control/issues/1432)) ([e86cb9e](https://github.com/teamupstart/mission-control/commit/e86cb9e07967f12fda06ba66888bef4cceef2296))
* **board:** choose where idle blocked sessions appear (restore blockers phase 2) ([#1456](https://github.com/teamupstart/mission-control/issues/1456)) ([0184137](https://github.com/teamupstart/mission-control/commit/0184137caea6b2d29e39368319a1b57082ae3a6b))
* **board:** hide empty columns, including Needs you and the Backlog ([#1407](https://github.com/teamupstart/mission-control/issues/1407)) ([1d518f4](https://github.com/teamupstart/mission-control/commit/1d518f489a435e8848abcc3c8054166faae646e0))
* **board:** show background sub-agents beneath their card (background sub-agents phase 1) ([#1464](https://github.com/teamupstart/mission-control/issues/1464)) ([abfd3fa](https://github.com/teamupstart/mission-control/commit/abfd3fa88771ac8df53ce534d08f7b8a19cf6c9f))
* **codex:** report background app-server child agents ([#1465](https://github.com/teamupstart/mission-control/issues/1465)) ([7f5c0b3](https://github.com/teamupstart/mission-control/commit/7f5c0b37225a2b88d51ae1f3a1ddf0527d5195b9))
* **console:** fold the session rail to a strip so the conversation takes its width ([#1450](https://github.com/teamupstart/mission-control/issues/1450)) ([242dc40](https://github.com/teamupstart/mission-control/commit/242dc40f113b23a96bcfcf8d6e128563347b25dd))
* **conversation:** dock a Background agents tray above the composer (background sub-agents phase 2) ([#1467](https://github.com/teamupstart/mission-control/issues/1467)) ([04f7605](https://github.com/teamupstart/mission-control/commit/04f7605365a298f8f6433b94b38b3c92c683aa96))
* **conversation:** fold the Activity / Yours rail to an edge strip ([#1446](https://github.com/teamupstart/mission-control/issues/1446)) ([6ef78de](https://github.com/teamupstart/mission-control/commit/6ef78de585b7f9aff61dde6b5e4063cbbba73886))
* **conversation:** put mock-ups in the checkout and preview them inline ([#1402](https://github.com/teamupstart/mission-control/issues/1402)) ([3c8c242](https://github.com/teamupstart/mission-control/commit/3c8c2423ff9375db71114875a31f32f7a84d32be))
* **dispatch:** choose a Persona for any task under Advanced ([#1404](https://github.com/teamupstart/mission-control/issues/1404)) ([f95801d](https://github.com/teamupstart/mission-control/commit/f95801d500c08ae178a7098c73661ff80f4e04ee))
* **display:** choose Nested sub-cards or Chip and popover for background sub-agents (background sub-agents phase 3) ([#1468](https://github.com/teamupstart/mission-control/issues/1468)) ([7f04b72](https://github.com/teamupstart/mission-control/commit/7f04b7232f562e913f3f88c40d42e5e535c8eafc))
* **foreman:** accept a paused goal's objective as is ([#1383](https://github.com/teamupstart/mission-control/issues/1383)) ([1edbe9d](https://github.com/teamupstart/mission-control/commit/1edbe9d5204ff04b204653ca45c56bcb5340a7fc))
* **hooks:** report terminal sessions' background sub-agents from hooks (background sub-agents phase 4) ([#1469](https://github.com/teamupstart/mission-control/issues/1469)) ([60df443](https://github.com/teamupstart/mission-control/commit/60df443bb77c13e8a3aaa1910eecef2d24944346))
* **inbox:** dismiss any attention inbox row without resolving it ([#1409](https://github.com/teamupstart/mission-control/issues/1409)) ([ce51d91](https://github.com/teamupstart/mission-control/commit/ce51d9140ca446c266c06d806483e43aac577c32))
* **inspector:** relay every unresolved finding with its text and show whether each was posted ([#1428](https://github.com/teamupstart/mission-control/issues/1428)) ([2481479](https://github.com/teamupstart/mission-control/commit/2481479f66c6a9ac148452a421ae6f1e5ffe4915))
* **line:** let the Line be disabled, with a live preview under Display &gt; Top bar ([#1399](https://github.com/teamupstart/mission-control/issues/1399)) ([334fd91](https://github.com/teamupstart/mission-control/commit/334fd91d88c9c07f4f0d4294897d5f1a254750de))
* **residents:** answer and reply to a resident from the drawer ([#1394](https://github.com/teamupstart/mission-control/issues/1394)) ([6d5a03b](https://github.com/teamupstart/mission-control/commit/6d5a03bc86175f0ae6df026de53b777b60eaf93b))
* **residents:** fold, color and dock the Residents drawer ([#1403](https://github.com/teamupstart/mission-control/issues/1403)) ([c6333f9](https://github.com/teamupstart/mission-control/commit/c6333f9743f2688522ed421fad6471b2be388c89))
* **residents:** lay the profile editor out as a card grid ([#1486](https://github.com/teamupstart/mission-control/issues/1486)) ([cfd4107](https://github.com/teamupstart/mission-control/commit/cfd410778cc8aabe0fc74dd5c7d57c8f4bbc6227))
* **residents:** let a resident propose changes to its own instructions, and offer a retro on Complete ([#1463](https://github.com/teamupstart/mission-control/issues/1463)) ([9286bae](https://github.com/teamupstart/mission-control/commit/9286bae1d3c5d2ef0de5c728addf8008ad28bb96))
* **residents:** move residents into a slide-out drawer by default ([#1390](https://github.com/teamupstart/mission-control/issues/1390)) ([19632f0](https://github.com/teamupstart/mission-control/commit/19632f01bc258cedce39dccb31033183b8414cc3))
* **residents:** option to import all native MCP sources ([#1420](https://github.com/teamupstart/mission-control/issues/1420)) ([1db34ba](https://github.com/teamupstart/mission-control/commit/1db34ba184ef9f68bbba0eb2aa56680d7ba4cb93))
* **residents:** preserve profile state across runs ([#1397](https://github.com/teamupstart/mission-control/issues/1397)) ([4050207](https://github.com/teamupstart/mission-control/commit/40502072038a6dd9d3f468ee1afc474ce3011ae7))
* **sessions:** ask every task decision through request_input with its context and tradeoffs ([#1458](https://github.com/teamupstart/mission-control/issues/1458)) ([41c1847](https://github.com/teamupstart/mission-control/commit/41c1847eeafe66a5f9d6267ea0853cf79cf2eac8))
* **sessions:** durable session blockers (phase 1) ([#1416](https://github.com/teamupstart/mission-control/issues/1416)) ([de5c0da](https://github.com/teamupstart/mission-control/commit/de5c0daf689a9a90a31adabb4b366a052db0f92d))
* **sessions:** pause and resume sessions, Pause all, and a priority focus ([#1487](https://github.com/teamupstart/mission-control/issues/1487)) ([f88f5e1](https://github.com/teamupstart/mission-control/commit/f88f5e12b99ea4dd7e7f987c726b67a01aec2399))
* **settings:** choose each task kind's after-work Workflow under Settings &gt; Tasks ([#1430](https://github.com/teamupstart/mission-control/issues/1430)) ([8b9ac46](https://github.com/teamupstart/mission-control/commit/8b9ac463f40d3578d652804c3fad4aa28a1a9084))
* **setup:** fold repository indexing into Setup and require a detected repository ([#1462](https://github.com/teamupstart/mission-control/issues/1462)) ([69d7f2a](https://github.com/teamupstart/mission-control/commit/69d7f2a2101afa5586efc3c85d1a04c25c14f83f))
* **shipping:** keep a stack of pull requests landable after it starts ([#1392](https://github.com/teamupstart/mission-control/issues/1392)) ([6affd31](https://github.com/teamupstart/mission-control/commit/6affd3108117d960299457312d45d8df4b30463e))
* **shipping:** stack a dependent pull request on its parent's open branch ([#1366](https://github.com/teamupstart/mission-control/issues/1366)) ([97a47b5](https://github.com/teamupstart/mission-control/commit/97a47b58b7d844ca19abfdec65566a11e7e7fac9))
* **storage:** show state-directory disk use, storage limits, and low-space warnings ([#1488](https://github.com/teamupstart/mission-control/issues/1488)) ([ecd26fd](https://github.com/teamupstart/mission-control/commit/ecd26fd42ccb27ac389105a428c00a67015bb2e4))
* **task-sources:** recover GitHub blocking links as dependencies and keep them in sync ([#1429](https://github.com/teamupstart/mission-control/issues/1429)) ([11132f5](https://github.com/teamupstart/mission-control/commit/11132f5d1d185fb5516a9563f479861a3d6aa035))
* **tasks:** Grill me first on current main, as a toggle chip under the Task box ([#1473](https://github.com/teamupstart/mission-control/issues/1473)) ([5eaacc5](https://github.com/teamupstart/mission-control/commit/5eaacc50a7b717b6f1450e5d9c38d78e455ea56c))
* **tasks:** show other tasks by title, never by id, in what agents tell the operator ([#1440](https://github.com/teamupstart/mission-control/issues/1440)) ([9280326](https://github.com/teamupstart/mission-control/commit/928032655c3fee735bbeb7ddc8e005ed008d3e3c))
* **tours:** add the Meet your residents tour and announce it to existing profiles ([#1485](https://github.com/teamupstart/mission-control/issues/1485)) ([08fee52](https://github.com/teamupstart/mission-control/commit/08fee5295184e849bfa771ccb534cfb2e8e6d3db))
* **workflows:** choose reasoning effort for Persona calls ([#1421](https://github.com/teamupstart/mission-control/issues/1421)) ([6e51645](https://github.com/teamupstart/mission-control/commit/6e5164565d35e368551b854db39d0058745ea3e1))
* **workflows:** configure a repository's Command instead of adding a Makefile ([#1406](https://github.com/teamupstart/mission-control/issues/1406)) ([603c94e](https://github.com/teamupstart/mission-control/commit/603c94e32f830c9899c79a5169a9fb243323cfb1))
* **workflows:** surface a stalled Foreman-complete binding on the bind chip and dialog ([#1387](https://github.com/teamupstart/mission-control/issues/1387)) ([5b0d513](https://github.com/teamupstart/mission-control/commit/5b0d51314a385118a2f62e2b27ccd4d90bcc6494))
* **worktrees:** name observation timeouts and retry a failed read once ([#1433](https://github.com/teamupstart/mission-control/issues/1433)) ([53dda1e](https://github.com/teamupstart/mission-control/commit/53dda1e8a7b98f15a930f7b2224b40cda9345aab))
* **worktrees:** run a pool's dependency claim in task, check and manual leases, seeding cold slots copy-on-write ([#1445](https://github.com/teamupstart/mission-control/issues/1445)) ([ccb5a76](https://github.com/teamupstart/mission-control/commit/ccb5a7603e8a27a17c9948059839a8a8976c13f6))


### Bug Fixes

* **alerts:** honor muted desktop notification sound ([#1386](https://github.com/teamupstart/mission-control/issues/1386)) ([a49a7a0](https://github.com/teamupstart/mission-control/commit/a49a7a05a8bccad9e23b4fcde8308c3aa4ebc777))
* **alerts:** notify for additional questions and preview their text ([#1459](https://github.com/teamupstart/mission-control/issues/1459)) ([d08c7a1](https://github.com/teamupstart/mission-control/commit/d08c7a184420fdc16dbcb411f9ea2e70b6506e3f))
* **backups:** leave only the published copy after a database backup capture ([#1431](https://github.com/teamupstart/mission-control/issues/1431)) ([750a04e](https://github.com/teamupstart/mission-control/commit/750a04ea56e21ee7e0d82c63a1e6dd264c3320cb))
* **blocker:** keep the session blocker band from being squeezed thin ([#1437](https://github.com/teamupstart/mission-control/issues/1437)) ([51a00b8](https://github.com/teamupstart/mission-control/commit/51a00b8febf0f6fc5f23cd35f6229f3412692ec6))
* **board:** draw every column only while it has a card, reserved ones included ([#1435](https://github.com/teamupstart/mission-control/issues/1435)) ([0657285](https://github.com/teamupstart/mission-control/commit/065728597d6a4a5db783032c11761015fa72fc1f))
* **board:** stop a drilled-in rail from scrolling the session detail side ([#1396](https://github.com/teamupstart/mission-control/issues/1396)) ([6a4b8eb](https://github.com/teamupstart/mission-control/commit/6a4b8eb6872454f8d220703b4d5da09a80d7b63e))
* **chat:** allow scheduling and dispatching separate tasks ([#1439](https://github.com/teamupstart/mission-control/issues/1439)) ([8000d77](https://github.com/teamupstart/mission-control/commit/8000d779d4f1ce3370d88c28812b6b0cb2cffd3f))
* **conversation:** preserve tail position when opening Board tasks ([#1398](https://github.com/teamupstart/mission-control/issues/1398)) ([e58cbd0](https://github.com/teamupstart/mission-control/commit/e58cbd0c79ce88660033c5cec0c2bad9bc8356b8))
* **cost:** drop the 5-hour runway for accounts that no longer report one ([#1479](https://github.com/teamupstart/mission-control/issues/1479)) ([d806d7d](https://github.com/teamupstart/mission-control/commit/d806d7dade09c82891ce3c1284bd8536a45ac1f3))
* **daemon:** end open streams and long-polls so quitting no longer waits ~30s ([#1378](https://github.com/teamupstart/mission-control/issues/1378)) ([b9cdad7](https://github.com/teamupstart/mission-control/commit/b9cdad724cf04957fb7665c056746dbf917ad572))
* **dispatch:** log prepare failures with Git process diagnostics ([#1457](https://github.com/teamupstart/mission-control/issues/1457)) ([ef177ae](https://github.com/teamupstart/mission-control/commit/ef177aece0374985f371a6ba508d74238572ae11))
* **dispatch:** serve the repo picker from cache while the workspace re-indexes ([#1474](https://github.com/teamupstart/mission-control/issues/1474)) ([26a2f00](https://github.com/teamupstart/mission-control/commit/26a2f0093d37b76b91bbeace72f70b07f7562959))
* **dispatch:** share a writable Go build cache across tasks ([#1480](https://github.com/teamupstart/mission-control/issues/1480)) ([e4b9e5f](https://github.com/teamupstart/mission-control/commit/e4b9e5f9e2502488aa0d230f0a6f9c553a0a036b))
* **goal:** open one Goal revision per human SDK follow-up ([#1385](https://github.com/teamupstart/mission-control/issues/1385)) ([53c797f](https://github.com/teamupstart/mission-control/commit/53c797ff9b0aae8790e19501c030957309574193))
* **goal:** resolve a rejected amendment as steering instead of latching ([#1381](https://github.com/teamupstart/mission-control/issues/1381)) ([a4ca96a](https://github.com/teamupstart/mission-control/commit/a4ca96ab660d4b90915fc8890dc3b157a2d40599))
* **inspector:** evaluate replies on author-resolved threads ([#1389](https://github.com/teamupstart/mission-control/issues/1389)) ([41526e7](https://github.com/teamupstart/mission-control/commit/41526e7124ceeafaaeace1fdd69dcd5d95c038b1))
* **line:** store Disabled as its own key so older daemons still load preferences ([#1401](https://github.com/teamupstart/mission-control/issues/1401)) ([90bc57c](https://github.com/teamupstart/mission-control/commit/90bc57cca655a3c3ad1812c529f778a8de65c5fa))
* **residents:** list everything asking in the Needs you rail and group it in the drawer ([#1408](https://github.com/teamupstart/mission-control/issues/1408)) ([081d61d](https://github.com/teamupstart/mission-control/commit/081d61dca440baae4fc72734ba5a0fcd095606ae))
* **residents:** open a card's conversation from its body, and its asks in the review modal ([#1423](https://github.com/teamupstart/mission-control/issues/1423)) ([df25148](https://github.com/teamupstart/mission-control/commit/df2514815b3cf1f3a77ff3f9d9a9b1603e6bd8c5))
* **residents:** preserve plugin MCP tools with a connector opt-out ([#1481](https://github.com/teamupstart/mission-control/issues/1481)) ([a824db1](https://github.com/teamupstart/mission-control/commit/a824db11c7bfa281e44dbc77732f1642437d1911))
* **residents:** raise Agent Shepherd default spend cap to $40 ([#1482](https://github.com/teamupstart/mission-control/issues/1482)) ([af807b7](https://github.com/teamupstart/mission-control/commit/af807b7dd344e181f27ad68ae4fd17014d06c4ee))
* **residents:** recover from a stalled compaction and queue Run now behind a busy resident ([#1452](https://github.com/teamupstart/mission-control/issues/1452)) ([995516b](https://github.com/teamupstart/mission-control/commit/995516ba42cabf8c110b1992ea7e20a766ca221b))
* **residents:** restate the standing task on the first wake after compaction ([#1484](https://github.com/teamupstart/mission-control/issues/1484)) ([2061f15](https://github.com/teamupstart/mission-control/commit/2061f156c18ee6812d1f26b38a321074bc8e23c2))
* **reviews:** keep Chat about it with the options, allow context beside a pick, and clear a radio on re-click ([#1495](https://github.com/teamupstart/mission-control/issues/1495)) ([416c2f9](https://github.com/teamupstart/mission-control/commit/416c2f953235afeace2f57585b02fd201f98e532))
* **sdk:** ask through request_input instead of AskUserQuestion on SDK tasks ([#1453](https://github.com/teamupstart/mission-control/issues/1453)) ([0ab71ff](https://github.com/teamupstart/mission-control/commit/0ab71ff8ddb968ea5d166f9b65c65d02cd3a9b94))
* **search:** match everything on a card in the nav-bar search ([#1476](https://github.com/teamupstart/mission-control/issues/1476)) ([5ab096c](https://github.com/teamupstart/mission-control/commit/5ab096c7d91dc63d5b9d5bffc82d3e5ea4a2d7d7))
* **setup:** install Claude Code hooks with one Install button ([#1492](https://github.com/teamupstart/mission-control/issues/1492)) ([3c5b8d4](https://github.com/teamupstart/mission-control/commit/3c5b8d4b52426fff4e5af4bfa4835ddb2112e520))
* **skills:** enable Mockups once on upgrade ([#1412](https://github.com/teamupstart/mission-control/issues/1412)) ([1e65447](https://github.com/teamupstart/mission-control/commit/1e65447a6419848adbedbc142e190e16b5060c8e))
* **stacking:** only count a stacked merge into the default branch, retarget children at once, and recover stray merges ([#1466](https://github.com/teamupstart/mission-control/issues/1466)) ([a5c4b55](https://github.com/teamupstart/mission-control/commit/a5c4b55369fc59f1ca17305244006990d0ec7cd5))
* **ui:** let a textarea's resize grip drag past the five-line cap ([#1483](https://github.com/teamupstart/mission-control/issues/1483)) ([45c3655](https://github.com/teamupstart/mission-control/commit/45c36559a03ef5456deab321f0b558e1e33ed218))
* **updates:** offer the newest signed build while a newer one is still being signed ([#1405](https://github.com/teamupstart/mission-control/issues/1405)) ([ceb5b81](https://github.com/teamupstart/mission-control/commit/ceb5b816155ebf6217dda29a0eab49635a2c5a6b))
* **validation:** bound remaining untrusted Zod collections ([#1419](https://github.com/teamupstart/mission-control/issues/1419)) ([789fc28](https://github.com/teamupstart/mission-control/commit/789fc2864656b7e6b597278541fa72ff85b66b65))
* **workflows:** allow retained reports outside published changes ([#1159](https://github.com/teamupstart/mission-control/issues/1159)) ([a6dcfc2](https://github.com/teamupstart/mission-control/commit/a6dcfc25b37963b99c5cd87c7ae52f02af6a754c))
* **workflows:** recover capture when a stacked base disappears ([#1455](https://github.com/teamupstart/mission-control/issues/1455)) ([5de93ac](https://github.com/teamupstart/mission-control/commit/5de93aca4ff468405218145959314028a11b56be))
* **workflows:** run CodeRabbit when .coderabbit.yaml or .coderabbit.config.ts exists ([#1375](https://github.com/teamupstart/mission-control/issues/1375)) ([20f420e](https://github.com/teamupstart/mission-control/commit/20f420eb4a8024b1c53d8b5953f16139b5891ec8))
* **worktrees:** defer uncertain scans and back off blocked returns ([#1460](https://github.com/teamupstart/mission-control/issues/1460)) ([b515c84](https://github.com/teamupstart/mission-control/commit/b515c8411b8be1ac92537f885f0c2f79e3cc717f))
* **worktrees:** recover proven-safe quarantined slots ([#1454](https://github.com/teamupstart/mission-control/issues/1454)) ([de795ce](https://github.com/teamupstart/mission-control/commit/de795cebfe2054f104627b499daf4a14d069afb3))
* **worktrees:** recover transient quarantines and stop collateral quarantine at acquire ([#1475](https://github.com/teamupstart/mission-control/issues/1475)) ([463aabd](https://github.com/teamupstart/mission-control/commit/463aabd0eaf176f82e0dbd4ea7fb5db2b1775f24))

## [2.1.0](https://github.com/teamupstart/mission-control/compare/v2.0.1...v2.1.0) (2026-11-06)


### Features

* **mcp:** add read-only task discovery and retrieval ([#1370](https://github.com/teamupstart/mission-control/issues/1370)) ([c90f628](https://github.com/teamupstart/mission-control/commit/c90f6287d0105405f86d32a4533eba5d6fc5d8ca))


### Bug Fixes

* **ci:** stop a tag-only macOS job from blocking stable distribution ([#1377](https://github.com/teamupstart/mission-control/issues/1377)) ([5556694](https://github.com/teamupstart/mission-control/commit/55566948231d8cd295a36ff2dac17d10a21c37df))
* **claude-sdk:** recover sessions whose expired login never closes the turn ([#1376](https://github.com/teamupstart/mission-control/issues/1376)) ([ce3e903](https://github.com/teamupstart/mission-control/commit/ce3e903f2ce6ab173230a8b3cb02f9c5e59c56bb))
* **ui:** activate dialog defaults with Cmd+Enter ([#1371](https://github.com/teamupstart/mission-control/issues/1371)) ([ff19001](https://github.com/teamupstart/mission-control/commit/ff19001b41cd3c2ec8a70aa62d2075702e9e0aaa))

## [2.0.1](https://github.com/teamupstart/mission-control/compare/v2.0.0...v2.0.1) (2026-11-06)


### Bug Fixes

* **updates:** let terminal MCP servers and hooks run through a macOS update ([#1365](https://github.com/teamupstart/mission-control/issues/1365)) ([9bd4e9b](https://github.com/teamupstart/mission-control/commit/9bd4e9bbcea267f6c7d0e9ff960fd4ac1a131058))

## [2.0.0](https://github.com/teamupstart/mission-control/compare/v1.27.2...v2.0.0) (2026-11-05)


### ⚠ BREAKING CHANGES

* **release:** cut 2.0.0 as the next major release ([#1364](https://github.com/teamupstart/mission-control/issues/1364))

### Features

* add opt-in delegated session control ([#1208](https://github.com/teamupstart/mission-control/issues/1208)) ([33013f2](https://github.com/teamupstart/mission-control/commit/33013f2a6f1c4c80197fb8892c15dbbc6780293c))
* **board:** optionally show all session states in the sidebar ([#1342](https://github.com/teamupstart/mission-control/issues/1342)) ([0a2b06b](https://github.com/teamupstart/mission-control/commit/0a2b06b39ce2478db51cc680f38f25f46ef31fd3))
* **claude:** pin a task's advisor at dispatch ([#1345](https://github.com/teamupstart/mission-control/issues/1345)) ([8313cdf](https://github.com/teamupstart/mission-control/commit/8313cdf604ebca29788483cafa373bd172df198c))
* **claude:** show advisor calls and the advisor model in the dashboard ([#1336](https://github.com/teamupstart/mission-control/issues/1336)) ([943842f](https://github.com/teamupstart/mission-control/commit/943842f8478e3a95731153c4c38d1d78f1fe0ad1))
* **desktop:** complete Node-free owned integrations ([#1217](https://github.com/teamupstart/mission-control/issues/1217)) ([b31fa5e](https://github.com/teamupstart/mission-control/commit/b31fa5e20bfbc6a7d7fcc981ac975ee533a45fed))
* **desktop:** rename macOS app and migrate binary updates ([#1216](https://github.com/teamupstart/mission-control/issues/1216)) ([046e672](https://github.com/teamupstart/mission-control/commit/046e6728e00856c6bcb48bf06ac8e9656083bbcc))
* **dispatch:** show launch failures in place, with Report bug ([#1304](https://github.com/teamupstart/mission-control/issues/1304)) ([7469bb3](https://github.com/teamupstart/mission-control/commit/7469bb3f689ce93f9bb5cbfe4bf559a932446f42))
* **display:** customize which top bar items show and which stay minimized ([#1249](https://github.com/teamupstart/mission-control/issues/1249)) ([44ee8dd](https://github.com/teamupstart/mission-control/commit/44ee8ddca2f220aab494319af7544c5e9676fa73))
* **harnesses:** choose the Claude advisor per model on Settings &gt; Harnesses ([#1354](https://github.com/teamupstart/mission-control/issues/1354)) ([6cd5cd1](https://github.com/teamupstart/mission-control/commit/6cd5cd1530f1f816bf80f32c5504eb3823dd9d49))
* install signed desktop binaries without system Node ([#1193](https://github.com/teamupstart/mission-control/issues/1193)) ([0ece182](https://github.com/teamupstart/mission-control/commit/0ece1821752d288fe3d112a1d48fcb255fa3c89b))
* **jira:** add acli OAuth reads for task sources ([#1293](https://github.com/teamupstart/mission-control/issues/1293)) ([028071a](https://github.com/teamupstart/mission-control/commit/028071a9e86d80ec981dcbfb8eba485039b8071c))
* **jira:** support safe acli write-back ([#1310](https://github.com/teamupstart/mission-control/issues/1310)) ([ed93e0a](https://github.com/teamupstart/mission-control/commit/ed93e0a7aeb4e8a71619adf2f6bb00c4181d6100)), closes [#1285](https://github.com/teamupstart/mission-control/issues/1285) [#1317](https://github.com/teamupstart/mission-control/issues/1317) [#1318](https://github.com/teamupstart/mission-control/issues/1318) [#1325](https://github.com/teamupstart/mission-control/issues/1325)
* **mcp:** add notes to plan decisions and retire share_plan and report_product_feedback ([#1261](https://github.com/teamupstart/mission-control/issues/1261)) ([80247f5](https://github.com/teamupstart/mission-control/commit/80247f5e30f0fd68533171ab650f3acdf938f25f))
* **mcp:** expose workflow runtime actions ([#1205](https://github.com/teamupstart/mission-control/issues/1205)) ([e2abf2c](https://github.com/teamupstart/mission-control/commit/e2abf2c76cd1fc42a6ce98c368488bc4d35dbad1))
* **plans:** approve all future plan bundles for a task ([#1252](https://github.com/teamupstart/mission-control/issues/1252)) ([b199c45](https://github.com/teamupstart/mission-control/commit/b199c454a2a9cbd969809f62c37944e25252c88b))
* **plans:** override plan storage per task ([#1362](https://github.com/teamupstart/mission-control/issues/1362)) ([5c17aeb](https://github.com/teamupstart/mission-control/commit/5c17aeb62c3f5cb4bbc2c1208c5b7a7e6d3cc6d3))
* **residents:** add global and registered skill catalog ([#1262](https://github.com/teamupstart/mission-control/issues/1262)) ([e776c3b](https://github.com/teamupstart/mission-control/commit/e776c3b316705757c781211973553f73b5425393))
* **residents:** author resident profiles and launch them from Dispatch &gt; Resident ([#1255](https://github.com/teamupstart/mission-control/issues/1255)) ([d96187d](https://github.com/teamupstart/mission-control/commit/d96187d1ab78e71da5f88dc6aa259fef464968ae))
* **residents:** draw each live resident as a card in the dock ([#1332](https://github.com/teamupstart/mission-control/issues/1332)) ([6664028](https://github.com/teamupstart/mission-control/commit/66640283c2eebc634279afe4f3aeb00052a85f71))
* **residents:** grant session control through the desktop Launch click ([#1264](https://github.com/teamupstart/mission-control/issues/1264)) ([7991f72](https://github.com/teamupstart/mission-control/commit/7991f729c3cddcfe48ff8e0f45970f96501d177a))
* **residents:** launch residents without a repository ([#1258](https://github.com/teamupstart/mission-control/issues/1258)) ([6b9b4c2](https://github.com/teamupstart/mission-control/commit/6b9b4c2ba1d9775a9464d90572bd5acbccbd94f8))
* **residents:** link to Persona creation from the profile picker and make the Persona optional ([#1275](https://github.com/teamupstart/mission-control/issues/1275)) ([ca11378](https://github.com/teamupstart/mission-control/commit/ca11378c4659e172708bb04b2d8536517615ca23))
* **residents:** mark, pin and dock residents on the board and top bar ([#1257](https://github.com/teamupstart/mission-control/issues/1257)) ([814bfe4](https://github.com/teamupstart/mission-control/commit/814bfe41c054c48b0054b706f529c16f3d2371c2))
* **residents:** run durable daemon-owned iteration loops ([#1267](https://github.com/teamupstart/mission-control/issues/1267)) ([12e4dce](https://github.com/teamupstart/mission-control/commit/12e4dcee3de2bfcb050cd88587abd6fbe9579766))
* **residents:** select MCP servers per profile with write-only secrets ([#1269](https://github.com/teamupstart/mission-control/issues/1269)) ([835c1a7](https://github.com/teamupstart/mission-control/commit/835c1a7b992c39f358cf705c04085d556eae11bc))
* **residents:** ship Agent Shepherd as an immutable, auto-upgrading built-in resident ([#1328](https://github.com/teamupstart/mission-control/issues/1328)) ([e6859e9](https://github.com/teamupstart/mission-control/commit/e6859e98849df51b2e71219507e5b09a345184a4))
* **reviews:** let a decision question move to chat instead of being answered ([#1353](https://github.com/teamupstart/mission-control/issues/1353)) ([a52fb0c](https://github.com/teamupstart/mission-control/commit/a52fb0ce7dfb671dd810135b390a04ea6517b1e4))
* **sdk:** retry turns the model provider ended at capacity ([#1322](https://github.com/teamupstart/mission-control/issues/1322)) ([5680e03](https://github.com/teamupstart/mission-control/commit/5680e0365dc1c2c9ee664a10346db50b66cb8b4e))
* **sessions:** color delegated messages and name the sending session ([#1218](https://github.com/teamupstart/mission-control/issues/1218)) ([03ca049](https://github.com/teamupstart/mission-control/commit/03ca049d195bfd73e1be54e5542bd68acfc68d86))
* **settings:** preview the conversation header in Display ([#1260](https://github.com/teamupstart/mission-control/issues/1260)) ([8589d16](https://github.com/teamupstart/mission-control/commit/8589d1674271939dbb598b813807236fe9fa9274))
* **setup:** add Mission Control MCP trust actions ([#1289](https://github.com/teamupstart/mission-control/issues/1289)) ([b9f74d6](https://github.com/teamupstart/mission-control/commit/b9f74d6755b6bcf1ccf3dc2d0c3e645f30fb6a2f))
* **shipping:** follow up on CodeRabbit review threads ([#1244](https://github.com/teamupstart/mission-control/issues/1244)) ([fe8e85f](https://github.com/teamupstart/mission-control/commit/fe8e85f530f21f66749ba76e5857972303b1e8f6))
* **telemetry:** propagate trace context into SDK agent sessions ([#1243](https://github.com/teamupstart/mission-control/issues/1243)) ([1fa12ce](https://github.com/teamupstart/mission-control/commit/1fa12ce118a7f7bc0ef6dff7599581e4340555b5))
* **trust:** add repositories in batches with default grants ([#1250](https://github.com/teamupstart/mission-control/issues/1250)) ([80b1258](https://github.com/teamupstart/mission-control/commit/80b1258eae07e7a6a84a799d47f331d541cc86cc))
* **web:** add Paper, Blueprint and Neon Dusk dashboard skins ([#1321](https://github.com/teamupstart/mission-control/issues/1321)) ([c438277](https://github.com/teamupstart/mission-control/commit/c4382779ee0a4ffd5432b053421a83bf3801cb29))
* **web:** selectable dashboard skins with Default and Daylight ([#1308](https://github.com/teamupstart/mission-control/issues/1308)) ([c1751cb](https://github.com/teamupstart/mission-control/commit/c1751cb47b1eeb27b7260a347a17ffc36f538a48))
* **workflows:** add reusable CodeRabbit reviews ([#1279](https://github.com/teamupstart/mission-control/issues/1279)) ([d61a2b5](https://github.com/teamupstart/mission-control/commit/d61a2b53718d6b4f90ebade1bf47b708418db15c))
* **workflows:** change a built-in workflow's repair rounds without duplicating it ([#1239](https://github.com/teamupstart/mission-control/issues/1239)) ([2570aeb](https://github.com/teamupstart/mission-control/commit/2570aebd28d9a61a3db9a30f15b3921fac46bc2c))
* **workflows:** retain Command output and configure execution policies ([#1274](https://github.com/teamupstart/mission-control/issues/1274)) ([95e7aa9](https://github.com/teamupstart/mission-control/commit/95e7aa9275561b38fb51d7ea4e1a99eebd69bb85))


### Bug Fixes

* **backlog:** disable autopilot when returning an active task ([#1361](https://github.com/teamupstart/mission-control/issues/1361)) ([724c076](https://github.com/teamupstart/mission-control/commit/724c07641a6d20dc08ffeddfa0be09e87d14ca38))
* **backlog:** preserve merged status and protect pinned plan prerequisites ([#1296](https://github.com/teamupstart/mission-control/issues/1296)) ([f684ac6](https://github.com/teamupstart/mission-control/commit/f684ac6f175fded2e9c317d3f516127fa65d4891))
* **claude:** preserve selected model during authentication recovery ([#1276](https://github.com/teamupstart/mission-control/issues/1276)) ([48a560a](https://github.com/teamupstart/mission-control/commit/48a560a8d7ea3880c41ff8868742fb01d6b28db3))
* **codex:** preserve latest model observation across large rollouts ([#1246](https://github.com/teamupstart/mission-control/issues/1246)) ([b8c6f08](https://github.com/teamupstart/mission-control/commit/b8c6f08bcfa02c227be51e3ffeb23095abbb5112))
* **console:** line up the conversation toolbar and Chat prompt label ([#1236](https://github.com/teamupstart/mission-control/issues/1236)) ([7bcdd8d](https://github.com/teamupstart/mission-control/commit/7bcdd8d65c845303e0f668b603e7e1160200b5dc))
* **desktop:** close utility logs only after the child's output drains ([#1268](https://github.com/teamupstart/mission-control/issues/1268)) ([8a2a4e9](https://github.com/teamupstart/mission-control/commit/8a2a4e96e7f282d7f0679b568784c6a39daa7015))
* **desktop:** reply to dashboard click arms exactly once ([#1215](https://github.com/teamupstart/mission-control/issues/1215)) ([1c5f609](https://github.com/teamupstart/mission-control/commit/1c5f609b4e07518857e89621374c23eee2dc0840))
* **distribution:** guard codesign text and updater shutdown ([#1226](https://github.com/teamupstart/mission-control/issues/1226)) ([01749ab](https://github.com/teamupstart/mission-control/commit/01749ab64862aa442ee7b76d6ded102b03561cce))
* **distribution:** pass codesign publisher requirements as text ([#1225](https://github.com/teamupstart/mission-control/issues/1225)) ([f68b3aa](https://github.com/teamupstart/mission-control/commit/f68b3aa7971871b92e879b522fb965e5d29f87c8))
* **distribution:** preserve packaging failures and safe diagnostics ([#1220](https://github.com/teamupstart/mission-control/issues/1220)) ([58b9c57](https://github.com/teamupstart/mission-control/commit/58b9c573689351d7154870b25162afe4c940d456))
* **distribution:** render the installer's DMG root allow-list from the shared contract ([#1253](https://github.com/teamupstart/mission-control/issues/1253)) ([4ad38c0](https://github.com/teamupstart/mission-control/commit/4ad38c0ccc6b8e1c2ba85d3fd048eafaad703a92))
* **distribution:** retire alphas published under the renamed asset names ([#1248](https://github.com/teamupstart/mission-control/issues/1248)) ([5d9ede0](https://github.com/teamupstart/mission-control/commit/5d9ede07d199fc47949c2b9659dd03d502181890))
* **distribution:** retry dropped Apple ticket validation connections ([#1238](https://github.com/teamupstart/mission-control/issues/1238)) ([a32e7cc](https://github.com/teamupstart/mission-control/commit/a32e7cc30b9ac0be76a5106d29c78cb61eb032fa))
* **distribution:** ride out CloudKit ticket outages and name unpublished alphas ([#1259](https://github.com/teamupstart/mission-control/issues/1259)) ([c0b12e9](https://github.com/teamupstart/mission-control/commit/c0b12e998673089461301f65a2905d9bc0bd58ed))
* **foreman:** copy and dismiss Foreman errors ([#1334](https://github.com/teamupstart/mission-control/issues/1334)) ([818870e](https://github.com/teamupstart/mission-control/commit/818870ec84bbbf74308b3e908e06e4f85fb01a37))
* **install:** install the newest ready release instead of GitHub's latest record ([#1265](https://github.com/teamupstart/mission-control/issues/1265)) ([874a470](https://github.com/teamupstart/mission-control/commit/874a470604e3b12377ac3fac4d6c942abb7ddfff))
* **install:** preserve bundle modes in every verified install copy ([#1256](https://github.com/teamupstart/mission-control/issues/1256)) ([7621b78](https://github.com/teamupstart/mission-control/commit/7621b78cdedbe66f5141f11644a5929887b6d6f1))
* **jira:** name a vanished checkout instead of "acli is not installed", and set up acli sign-in ([#1348](https://github.com/teamupstart/mission-control/issues/1348)) ([951f7e9](https://github.com/teamupstart/mission-control/commit/951f7e902a5dc81cbb5f037586e31db8522d8020))
* **library:** filter all shelf cards from the search box ([#1320](https://github.com/teamupstart/mission-control/issues/1320)) ([03b0aad](https://github.com/teamupstart/mission-control/commit/03b0aad07014858d5b49b4a9cc1ecb5378a78dff))
* **plans:** always offer phased scheduling for plan tasks ([#1222](https://github.com/teamupstart/mission-control/issues/1222)) ([c36cc69](https://github.com/teamupstart/mission-control/commit/c36cc69f235c6d863a3a29fad5c4f5cd4b3b8065))
* **registry:** only a session that opened a PR wears its chip ([#1327](https://github.com/teamupstart/mission-control/issues/1327)) ([712dfcb](https://github.com/teamupstart/mission-control/commit/712dfcbbf1450fffc1926b849da632972f3795a5))
* **residents:** close Dispatch as soon as a resident launch is accepted ([#1286](https://github.com/teamupstart/mission-control/issues/1286)) ([e0fdba6](https://github.com/teamupstart/mission-control/commit/e0fdba6d2d9393335ddf35490524ca4206d398d9))
* **residents:** connect Claude residents to OAuth MCP servers with Claude Code's stored login ([#1329](https://github.com/teamupstart/mission-control/issues/1329)) ([b727e06](https://github.com/teamupstart/mission-control/commit/b727e063c724bbe256ec4055c3fc9bc50679b3d5))
* **residents:** offer Complete on the session Restart replaced ([#1316](https://github.com/teamupstart/mission-control/issues/1316)) ([904d1b8](https://github.com/teamupstart/mission-control/commit/904d1b8ce3ea90ee3667f734adaa42de963c9b01))
* **residents:** omit stale skill link warnings ([#1273](https://github.com/teamupstart/mission-control/issues/1273)) ([91eb069](https://github.com/teamupstart/mission-control/commit/91eb069ddc94622df00257c0cc448d6f06b99e5d))
* **residents:** preserve session control on profile restart ([#1341](https://github.com/teamupstart/mission-control/issues/1341)) ([3b25c01](https://github.com/teamupstart/mission-control/commit/3b25c015c471e815940c9f43cfebe659110d89d0))
* **residents:** price supported models and explain spend caps ([#1297](https://github.com/teamupstart/mission-control/issues/1297)) ([034526a](https://github.com/teamupstart/mission-control/commit/034526ae83c00cae60a1d9acc549bb10f34e9231))
* **residents:** resume cadence after reviews resolve ([#1346](https://github.com/teamupstart/mission-control/issues/1346)) ([c734589](https://github.com/teamupstart/mission-control/commit/c734589440c12ecce8eccb4b435c448a9477b33a))
* **residents:** share scan admission across source saves ([#1266](https://github.com/teamupstart/mission-control/issues/1266)) ([d1fcf57](https://github.com/teamupstart/mission-control/commit/d1fcf5733b4af130ff07831ad0ba1a4fe6b822a1))
* **residents:** trust the system CA store in the MCP launcher bridge ([#1300](https://github.com/teamupstart/mission-control/issues/1300)) ([8377977](https://github.com/teamupstart/mission-control/commit/83779770b96c2e4fdd5a54a5274123998f106f9b))
* return to bound session on Escape from workflow runs ([#1352](https://github.com/teamupstart/mission-control/issues/1352)) ([ecb78fe](https://github.com/teamupstart/mission-control/commit/ecb78fe07413bd9ef5dfac20e33d9d97f48d1d65))
* **reviews:** keep review modal answers across close and reload ([#1288](https://github.com/teamupstart/mission-control/issues/1288)) ([bacdd3b](https://github.com/teamupstart/mission-control/commit/bacdd3b362675ffcd94134ac128a0cca578ac8e8))
* **reviews:** refuse unanswerable request_input cards and hide stale needs-you holds ([#1344](https://github.com/teamupstart/mission-control/issues/1344)) ([1bcaa21](https://github.com/teamupstart/mission-control/commit/1bcaa21f7ae3b91bd707b2dc9d89f2a011a4d7e1))
* **reviews:** stop option tooltips repeating the option detail ([#1355](https://github.com/teamupstart/mission-control/issues/1355)) ([95f0439](https://github.com/teamupstart/mission-control/commit/95f0439eb9154fc45efe8090dfe3645380068d71))
* **sdk:** preserve session closure across restart ([#1295](https://github.com/teamupstart/mission-control/issues/1295)) ([fa64598](https://github.com/teamupstart/mission-control/commit/fa64598058c070e929a0940c7b2ca26023dd1492))
* **security:** remediate 6 vulnerabilities ([#1211](https://github.com/teamupstart/mission-control/issues/1211)) ([9902ec3](https://github.com/teamupstart/mission-control/commit/9902ec37e99ddea720e625f0706e8edfb25a5d15))
* **sessions:** isolate SDK ownership from auxiliary hooks ([#1234](https://github.com/teamupstart/mission-control/issues/1234)) ([8473b3d](https://github.com/teamupstart/mission-control/commit/8473b3d2d7f8ccc95ee3cc06ec83f9639e8e1736))
* **sessions:** retire a Claude steer when Claude records it as a queued command ([#1230](https://github.com/teamupstart/mission-control/issues/1230)) ([40d47a4](https://github.com/teamupstart/mission-control/commit/40d47a45d0c9872ba45b520257d6750d5c04e45f))
* **settings:** keep the page still when picking a task type style ([#1247](https://github.com/teamupstart/mission-control/issues/1247)) ([8f363d3](https://github.com/teamupstart/mission-control/commit/8f363d3fdf513db71d31edeeb87ea3787d7639cc))
* **setup:** offer the integration install when Codex MCP trust has no server to trust ([#1305](https://github.com/teamupstart/mission-control/issues/1305)) ([fa9bbc1](https://github.com/teamupstart/mission-control/commit/fa9bbc11ec2a62e5c8f9c7731e6610e4307340b5))
* **shipping:** include CodeRabbit pre-merge checks in repair follow-up ([#1287](https://github.com/teamupstart/mission-control/issues/1287)) ([58ca9cf](https://github.com/teamupstart/mission-control/commit/58ca9cf6e81f9ff87cf2b2183384439334721cd9))
* stop launchd sweeps and Mac sleep from failing updates and activity probes ([#1272](https://github.com/teamupstart/mission-control/issues/1272)) ([4c93c35](https://github.com/teamupstart/mission-control/commit/4c93c350d543be946701a0672c1c2fc701bf2fed))
* **tasks:** recover dependents when manually completed work ships ([#1307](https://github.com/teamupstart/mission-control/issues/1307)) ([588d8c1](https://github.com/teamupstart/mission-control/commit/588d8c17c08a2ac7258fe64a0be0c2302278aa2e))
* **telemetry:** generic managed telemetry copy, and pin SDK launches to managed OTel routing ([#1242](https://github.com/teamupstart/mission-control/issues/1242)) ([d0837a0](https://github.com/teamupstart/mission-control/commit/d0837a0d7b9ea45be60ff0c8de7fd79f716a43dc))
* **telemetry:** preserve product drafts and unblock release CI ([#1245](https://github.com/teamupstart/mission-control/issues/1245)) ([a545aea](https://github.com/teamupstart/mission-control/commit/a545aeaf8d912270d0ea69c92ea6009d7349e8f0))
* **test:** count an unreaped parent as exited in the detached migration test ([#1237](https://github.com/teamupstart/mission-control/issues/1237)) ([57d2bcf](https://github.com/teamupstart/mission-control/commit/57d2bcfcb17a908b5f4023acf222f2563be71474))
* **tests:** wait for verified host-lease owner observation ([#1339](https://github.com/teamupstart/mission-control/issues/1339)) ([b2dfbf5](https://github.com/teamupstart/mission-control/commit/b2dfbf5c19bb192f81cc25cb3188c34e096b1ff7))
* **updater:** keep acknowledged update results dismissed ([#1323](https://github.com/teamupstart/mission-control/issues/1323)) ([a0362b0](https://github.com/teamupstart/mission-control/commit/a0362b0dc259381ef76e8e92782f6d8f07239c8e))
* **updater:** read launchd jobs from one dumpstate so a loaded Mac can update ([#1291](https://github.com/teamupstart/mission-control/issues/1291)) ([8a68258](https://github.com/teamupstart/mission-control/commit/8a6825894af5c064280f7b7e283b35f70aad6177))
* **updates:** drain checks before quitting and explain in-place update stalls ([#1335](https://github.com/teamupstart/mission-control/issues/1335)) ([6887cc9](https://github.com/teamupstart/mission-control/commit/6887cc9ca36555671dd783f5cabe15095e6cee38))
* **updates:** isolate native progress from nonvisual updater tests ([#1357](https://github.com/teamupstart/mission-control/issues/1357)) ([4005dc4](https://github.com/teamupstart/mission-control/commit/4005dc4dcac191e8fefea2ecc17fbea49d9ce94c))
* **updates:** keep automatic checks quiet until binaries are ready ([#1277](https://github.com/teamupstart/mission-control/issues/1277)) ([a0ea673](https://github.com/teamupstart/mission-control/commit/a0ea673dad03ec0a21c2307da4f4f76f92a53523))
* **updates:** safely drain active work before replacing the app ([#1349](https://github.com/teamupstart/mission-control/issues/1349)) ([b5cb6e5](https://github.com/teamupstart/mission-control/commit/b5cb6e514fe4fd97dbe3818be4e0e755e6978ec6))
* **updates:** snooze dismissed versions for 48 hours ([#1235](https://github.com/teamupstart/mission-control/issues/1235)) ([64f67ed](https://github.com/teamupstart/mission-control/commit/64f67ed83eeb98487fc28ae8fcc928f7b6ea006b))
* **updates:** stop the running app from blocking its own update cleanup ([#1271](https://github.com/teamupstart/mission-control/issues/1271)) ([3000d65](https://github.com/teamupstart/mission-control/commit/3000d65cd99a245107c5ce8d19648aa54515e237))
* **usage:** avoid replaying Claude conversation spend on resume ([#1363](https://github.com/teamupstart/mission-control/issues/1363)) ([373f64d](https://github.com/teamupstart/mission-control/commit/373f64dde42416d303d20a81f5aed619c6ca56ca))
* **web:** diagnose startup failures and verify port forwarding ([#1227](https://github.com/teamupstart/mission-control/issues/1227)) ([e145190](https://github.com/teamupstart/mission-control/commit/e1451906278cce1eb72e65dc6913c4356ac0a600))
* **web:** keep every modal open when a drag ends on the backdrop ([#1340](https://github.com/teamupstart/mission-control/issues/1340)) ([ed3a063](https://github.com/teamupstart/mission-control/commit/ed3a063945f0bc104a4efd8baa453489e7c82163))
* **web:** open dropdown option tooltips beside the menu ([#1333](https://github.com/teamupstart/mission-control/issues/1333)) ([5719101](https://github.com/teamupstart/mission-control/commit/5719101c721a70233023279851318fcb0b83f1c0))
* **web:** open the session from a resident card's loop status line ([#1338](https://github.com/teamupstart/mission-control/issues/1338)) ([57d5327](https://github.com/teamupstart/mission-control/commit/57d532767f6fdb2e5c89c7135c8e7b8fa4870b6b))
* **workflows:** accept CodeRabbit 0.9.2 reviewedFiles completions ([#1299](https://github.com/teamupstart/mission-control/issues/1299)) ([7141f4c](https://github.com/teamupstart/mission-control/commit/7141f4ceabf1759f34feb937a5630e4f0885990b))
* **workflows:** cap published versions at five rows and scroll the rest ([#1306](https://github.com/teamupstart/mission-control/issues/1306)) ([4063d79](https://github.com/teamupstart/mission-control/commit/4063d79be47b04a8459879b8509aad826ea94bbd))
* **workflows:** retire stale evidence claims and preserve readiness ([#1219](https://github.com/teamupstart/mission-control/issues/1219)) ([4cba1b1](https://github.com/teamupstart/mission-control/commit/4cba1b18171daed37317cb555797844015ed32e1))
* **workflows:** review uncommitted ship-task work through a snapshot commit ([#1309](https://github.com/teamupstart/mission-control/issues/1309)) ([a3dd690](https://github.com/teamupstart/mission-control/commit/a3dd690dca6f243f46a0e9bb4add7d430c05139b))
* **workflows:** route secondary evidence through its issued worktree ([#1330](https://github.com/teamupstart/mission-control/issues/1330)) ([02beffa](https://github.com/teamupstart/mission-control/commit/02beffad74a047e67beb1065a550d58bc916d15b))


### Performance Improvements

* **ci:** expand test sharding for four-minute jobs ([#1290](https://github.com/teamupstart/mission-control/issues/1290)) ([cb843a5](https://github.com/teamupstart/mission-control/commit/cb843a5e4dbca7edd0325f7d13fefa4a5f65eb0d))
* **diff:** parallelize Git reads to reduce viewer loading time ([#1278](https://github.com/teamupstart/mission-control/issues/1278)) ([6ec8ce3](https://github.com/teamupstart/mission-control/commit/6ec8ce3e7ac5fc3d1736159918008a8bf4a63f8e))


### Documentation

* **release:** cut 2.0.0 as the next major release ([#1364](https://github.com/teamupstart/mission-control/issues/1364)) ([74eaf94](https://github.com/teamupstart/mission-control/commit/74eaf9434a0e90ca183d410bda5ec2e64fb89e72))

## [1.27.2](https://github.com/teamupstart/mission-control/compare/v1.27.1...v1.27.2) (2026-10-23)


### Bug Fixes

* ship Board layout and Live Foreman and Workflow defaults ([#1204](https://github.com/teamupstart/mission-control/issues/1204)) ([9e6a7c3](https://github.com/teamupstart/mission-control/commit/9e6a7c3f4d8a53d7fbc7a3b9f67b8cc8a7a5d3d2))

## [1.27.1](https://github.com/teamupstart/mission-control/compare/v1.27.0...v1.27.1) (2026-10-22)


### Bug Fixes

* **claude:** enable the Artifact tool in embedded SDK sessions ([#1196](https://github.com/teamupstart/mission-control/issues/1196)) ([4c9ab4b](https://github.com/teamupstart/mission-control/commit/4c9ab4b8415328445a1e6d9a853767bef7a5f85a))
* **installer:** probe the active gh credential (DEVPLAT-542) ([#1198](https://github.com/teamupstart/mission-control/issues/1198)) ([30d67bf](https://github.com/teamupstart/mission-control/commit/30d67bf81c2382a1599c46fc4da5ed844efbe0b4))
* **plans:** submit local validation with an empty Git diff ([#1199](https://github.com/teamupstart/mission-control/issues/1199)) ([47c2c6c](https://github.com/teamupstart/mission-control/commit/47c2c6cc2788dc41c8331d98e48e9d837490b6c2))
* show closed session pull requests in red ([#1200](https://github.com/teamupstart/mission-control/issues/1200)) ([e75f8cb](https://github.com/teamupstart/mission-control/commit/e75f8cb1b55c06f5df76b85f46d119c6a22ee44b))
* **trust:** keep the add picker usable under a long trust matrix ([#1201](https://github.com/teamupstart/mission-control/issues/1201)) ([5ba9b16](https://github.com/teamupstart/mission-control/commit/5ba9b166087673a541eb62409ac13055a9247a88))
* **workflows:** complete the pull request action from an earlier adoption ([#1203](https://github.com/teamupstart/mission-control/issues/1203)) ([2d249ee](https://github.com/teamupstart/mission-control/commit/2d249eefea7393fb4471c69facb23afe0007bfb7))

## [1.27.0](https://github.com/teamupstart/mission-control/compare/v1.26.0...v1.27.0) (2026-10-19)


### Features

* **board:** collapse, normal, and expanded widths for every column ([#1150](https://github.com/teamupstart/mission-control/issues/1150)) ([4c95a8f](https://github.com/teamupstart/mission-control/commit/4c95a8fbccc864e5458defc7a8790b6360d6c3f0))
* **cost:** name the host a managed Claude Code policy sends metrics to ([#1169](https://github.com/teamupstart/mission-control/issues/1169)) ([8930afa](https://github.com/teamupstart/mission-control/commit/8930afa1715a331ec347c2f8b46dfe8ef7225c3a))
* default Upstart managed telemetry on ([#1173](https://github.com/teamupstart/mission-control/issues/1173)) ([e00afcc](https://github.com/teamupstart/mission-control/commit/e00afccb68d3426d433501039fe6f98b875b8158))
* **diff:** comment on a line from the Diff tab ([#1185](https://github.com/teamupstart/mission-control/issues/1185)) ([3fe0e6d](https://github.com/teamupstart/mission-control/commit/3fe0e6da1ec1a08edaf4854e3c9b6e3a3ac00ccc))
* **diff:** read and find comments from the Diff tab, at parity with Files ([#1189](https://github.com/teamupstart/mission-control/issues/1189)) ([c98bef7](https://github.com/teamupstart/mission-control/commit/c98bef7aa56c540c6d00349c642b02b851b60065))
* **document:** add documentation tasks and review workflow ([#1186](https://github.com/teamupstart/mission-control/issues/1186)) ([8b761c0](https://github.com/teamupstart/mission-control/commit/8b761c0ca50af2a20b312a025e7c0066e2643a59))
* export delta telemetry and wait through Cloudflare refusals ([#1162](https://github.com/teamupstart/mission-control/issues/1162)) ([b606a18](https://github.com/teamupstart/mission-control/commit/b606a188c3dd0d4b50a576546f4adf4703f9815d))
* **files:** publish the open file as a Claude artifact from the Files toolbar ([#1181](https://github.com/teamupstart/mission-control/issues/1181)) ([76d9e9e](https://github.com/teamupstart/mission-control/commit/76d9e9e9c6946eadc75c96a6f5e8290f614f0e2b))
* **files:** send line comments as they are written ([#1157](https://github.com/teamupstart/mission-control/issues/1157)) ([f560bbf](https://github.com/teamupstart/mission-control/commit/f560bbf876d3e82583b574d2d93fbf6a9d508fba))
* **handoff:** preserve tasks and workflows through terminal transfers ([#1161](https://github.com/teamupstart/mission-control/issues/1161)) ([6b2dc2c](https://github.com/teamupstart/mission-control/commit/6b2dc2cea0d78b3897882f2bdb909f6f8d2d41cd))
* **mcp:** configure, edit, and delete backlog tasks ([#1176](https://github.com/teamupstart/mission-control/issues/1176)) ([ce218d2](https://github.com/teamupstart/mission-control/commit/ce218d2d917d382267ee65b8749555ba4f6a69cf))
* **plans:** default managed plans to Markdown-only Git output ([#1174](https://github.com/teamupstart/mission-control/issues/1174)) ([168c170](https://github.com/teamupstart/mission-control/commit/168c17052acbc12247ceb81f6539172119570794))
* **plans:** support local publication and exact phase inputs ([#1177](https://github.com/teamupstart/mission-control/issues/1177)) ([a9d182e](https://github.com/teamupstart/mission-control/commit/a9d182eb26989b2cd95c87e791a4b99b58371fd9))
* publish signed stable and exact-commit alpha distributions ([cf069ac](https://github.com/teamupstart/mission-control/commit/cf069aca707268f551e1f97780cd43873976df8c))
* **scouts:** publish multiple reports from one session ([#1156](https://github.com/teamupstart/mission-control/issues/1156)) ([cb93361](https://github.com/teamupstart/mission-control/commit/cb9336168d0e0e4545339cb25157a5745532bbd4))
* **skills:** add a shared draft PR policy ([#1188](https://github.com/teamupstart/mission-control/issues/1188)) ([8793cc0](https://github.com/teamupstart/mission-control/commit/8793cc09d754af094826c1ccb73c47401d6588c0))
* **telemetry:** add per-destination export shapes with a cost-bounded Datadog lean shape ([#1164](https://github.com/teamupstart/mission-control/issues/1164)) ([2012e91](https://github.com/teamupstart/mission-control/commit/2012e91bf7a1b398a04eb099957a86ffa8279703))
* **telemetry:** recognize Upstart-managed Macs and manage their Product analytics lane ([#1167](https://github.com/teamupstart/mission-control/issues/1167)) ([a7273f6](https://github.com/teamupstart/mission-control/commit/a7273f63ec965305ccd21a4ce5213a20d96d23df))
* **ui:** always show a task's kind in the console header and on board cards ([#1178](https://github.com/teamupstart/mission-control/issues/1178)) ([4b9ea92](https://github.com/teamupstart/mission-control/commit/4b9ea92eceb52048333cf2736cf6431469da1237))
* **updater:** detach installs with a bundled Electron transaction ([#1183](https://github.com/teamupstart/mission-control/issues/1183)) ([6dd7b32](https://github.com/teamupstart/mission-control/commit/6dd7b32b6f9e361d497302f66a24ec05f7a6f69c))
* **workflows:** show how long each run stage member has run ([#1155](https://github.com/teamupstart/mission-control/issues/1155)) ([0eba7ca](https://github.com/teamupstart/mission-control/commit/0eba7caba4429fae988183e58b11ba72ca80ef5b))


### Bug Fixes

* allow switching session workflows ([#1182](https://github.com/teamupstart/mission-control/issues/1182)) ([8af2ad2](https://github.com/teamupstart/mission-control/commit/8af2ad2c3743678b8a03cd7d7d9712b748a09200))
* **docs:** Update Readme to be not-awful and read like a human wrote it. ([#1168](https://github.com/teamupstart/mission-control/issues/1168)) ([1e98dce](https://github.com/teamupstart/mission-control/commit/1e98dce7877b09b92911775b39ebc6a11adc4a73))
* **files:** keep comment threads going after the agent edits their text ([#1160](https://github.com/teamupstart/mission-control/issues/1160)) ([5a23448](https://github.com/teamupstart/mission-control/commit/5a23448a741902327c157588adbb8732a6e37666))
* **handoff:** preserve tools and managed resume environments ([#1153](https://github.com/teamupstart/mission-control/issues/1153)) ([47fe759](https://github.com/teamupstart/mission-control/commit/47fe759e26e37f086ff2e21363c25a5a749d8d46))
* **mcp:** run the MCP server on Mission Control's own Node runtime ([#1163](https://github.com/teamupstart/mission-control/issues/1163)) ([f96d566](https://github.com/teamupstart/mission-control/commit/f96d5667024b77bcaad077837d84df7dddd81768))
* **security:** remediate 4 vulnerabilities ([#1166](https://github.com/teamupstart/mission-control/issues/1166)) ([be37a78](https://github.com/teamupstart/mission-control/commit/be37a7842b9dae3af1e922077f511c7bcc780b71))
* **security:** remediate 4 vulnerabilities ([#1171](https://github.com/teamupstart/mission-control/issues/1171)) ([789d09e](https://github.com/teamupstart/mission-control/commit/789d09e631e5cb92ae8214212881a3c3424a79ed))
* **tasks:** drain background cleanup and retire test managers ([#1154](https://github.com/teamupstart/mission-control/issues/1154)) ([6a01669](https://github.com/teamupstart/mission-control/commit/6a01669be4c353870dd205822bba3c4c51cd0e3e))
* **updater:** guard bundle replacement and verify macOS relaunch ([#1180](https://github.com/teamupstart/mission-control/issues/1180)) ([ef72684](https://github.com/teamupstart/mission-control/commit/ef726841eaba474a684f285d130dac03b9959184))
* **updater:** preserve accepted digest for legacy staged installs ([#1184](https://github.com/teamupstart/mission-control/issues/1184)) ([9801d52](https://github.com/teamupstart/mission-control/commit/9801d52e7bebea4c95a3930bf71af9a9e0d0f18d))
* **workflows:** recover evidence preparation before review ([#1187](https://github.com/teamupstart/mission-control/issues/1187)) ([cfa65d4](https://github.com/teamupstart/mission-control/commit/cfa65d4deb93e6818c92007e855a216bcd014d0b))
* **workflows:** reset mapping budgets for manual retries ([#1158](https://github.com/teamupstart/mission-control/issues/1158)) ([e2c87b1](https://github.com/teamupstart/mission-control/commit/e2c87b1f28114e3ccf796523ad6cb41173165d69))
* **workflows:** retry provider failures for up to ten minutes ([#1170](https://github.com/teamupstart/mission-control/issues/1170)) ([d9a9196](https://github.com/teamupstart/mission-control/commit/d9a9196ac29f5020969d6c01511adb7025eebbb0))

## [1.26.0](https://github.com/teamupstart/mission-control/compare/v1.25.0...v1.26.0) (2026-09-29)


### Features

* **backlog:** select several backlog cards and edit or delete them together ([#1140](https://github.com/teamupstart/mission-control/issues/1140)) ([dbd19f7](https://github.com/teamupstart/mission-control/commit/dbd19f7f0c47193990744c4b30e8d3eca8ca2b0f))
* **board:** collapse an empty needs you column to a slim rail and add an empty-column stash setting ([#1141](https://github.com/teamupstart/mission-control/issues/1141)) ([0c677db](https://github.com/teamupstart/mission-control/commit/0c677db771921fdd0a9640cdc81edde8534cc7a5))
* **conversation:** add a working-turn clock and opt-in working indicator ([#1134](https://github.com/teamupstart/mission-control/issues/1134)) ([adc67c2](https://github.com/teamupstart/mission-control/commit/adc67c223a3dc8ead2acff179a5dc26436969449))
* **models:** update Mission Control defaults to GPT-6 and Opus 5.5 ([#1139](https://github.com/teamupstart/mission-control/issues/1139)) ([1b01afe](https://github.com/teamupstart/mission-control/commit/1b01afe612e42c96df904447ccfcd4b08c37bec2))
* **sessions:** keep a steered message in view until the agent reads it ([#1135](https://github.com/teamupstart/mission-control/issues/1135)) ([638cdb6](https://github.com/teamupstart/mission-control/commit/638cdb640f56c6de99a6c69985dc3ff2c1219d06))
* **tasks:** return a dispatched task to the backlog from its session ([#1144](https://github.com/teamupstart/mission-control/issues/1144)) ([ddda556](https://github.com/teamupstart/mission-control/commit/ddda556a130d4384b549e216b5bcba981030648b))
* **worktrees:** run cleanups in the background and add bulk destroy ([#1138](https://github.com/teamupstart/mission-control/issues/1138)) ([7db363f](https://github.com/teamupstart/mission-control/commit/7db363f462737dfb428ce40252dbcc9de667166c))


### Bug Fixes

* **desktop:** recover startup when daemon readiness is delayed ([#1146](https://github.com/teamupstart/mission-control/issues/1146)) ([2a943ef](https://github.com/teamupstart/mission-control/commit/2a943eff9da8982d5573bec10ae718bed3dbb5c6))
* **dispatch:** give the dispatch form exactly one operating mode ([#1133](https://github.com/teamupstart/mission-control/issues/1133)) ([bf73581](https://github.com/teamupstart/mission-control/commit/bf735815e84cad013ddfcae360ac64494caa827a))
* **dispatch:** refuse a clone with no refs before fetching origin ([#1136](https://github.com/teamupstart/mission-control/issues/1136)) ([ed7d469](https://github.com/teamupstart/mission-control/commit/ed7d469f7fc78fcffebf8d9e402c3f9157fae336))
* **display:** space the working indicator group and ship its marks on ([#1147](https://github.com/teamupstart/mission-control/issues/1147)) ([0305fd8](https://github.com/teamupstart/mission-control/commit/0305fd84dfba1ae8513c2062075cac5f7896607f))
* **executables:** prioritize version-manager paths over inherited PATH ([#1143](https://github.com/teamupstart/mission-control/issues/1143)) ([5d7dff6](https://github.com/teamupstart/mission-control/commit/5d7dff630c0b8659d1045cf24fa1f4ed9582a01e))
* **skills:** enable shipped skills on fresh installs ([#1142](https://github.com/teamupstart/mission-control/issues/1142)) ([ecba877](https://github.com/teamupstart/mission-control/commit/ecba87774dff6fe7de59648638b7be031dafa4f6))
* **worktrees:** return completed and safely killed task checkouts ([#1148](https://github.com/teamupstart/mission-control/issues/1148)) ([1676a39](https://github.com/teamupstart/mission-control/commit/1676a39888aafdf7635a431561c5a7dea25ead95))

## [1.25.0](https://github.com/teamupstart/mission-control/compare/v1.24.0...v1.25.0) (2026-09-25)


### Features

* **install:** add direct Bash installation ([#1123](https://github.com/teamupstart/mission-control/issues/1123)) ([affd9ea](https://github.com/teamupstart/mission-control/commit/affd9eaf1369ce3b9dcb637b96b4d7708cf86034))
* **repositories:** support bare clones and deep discovery ([#1124](https://github.com/teamupstart/mission-control/issues/1124)) ([117ed37](https://github.com/teamupstart/mission-control/commit/117ed373706740422cca71f6473ea4f21dccdabd))
* **runs:** replace the round context banners with one line and a disclosure ([#1127](https://github.com/teamupstart/mission-control/issues/1127)) ([2f75fd8](https://github.com/teamupstart/mission-control/commit/2f75fd8dda14e26f401b64f1f1a6e19e759d6a0b))
* **sessions:** change SDK models from session badges ([#1131](https://github.com/teamupstart/mission-control/issues/1131)) ([d1e6267](https://github.com/teamupstart/mission-control/commit/d1e6267ac932dee7fb1f54aff9155cb61512bcfe))
* **task-sources:** keep imported backlog tasks updated ([#1130](https://github.com/teamupstart/mission-control/issues/1130)) ([ad5a458](https://github.com/teamupstart/mission-control/commit/ad5a4584794c3e35f0a3991bde2d35870de47d49))


### Bug Fixes

* **feedback:** authorize trusted report clicks and surface CLI errors ([#1121](https://github.com/teamupstart/mission-control/issues/1121)) ([fa7a4e2](https://github.com/teamupstart/mission-control/commit/fa7a4e23b9abd77a3334f9e3fc8484e5b0c72c63))
* **models:** discover Claude Code models from installed CLI ([#1128](https://github.com/teamupstart/mission-control/issues/1128)) ([e8d6352](https://github.com/teamupstart/mission-control/commit/e8d63529068b54fdba95208f846ae72a424c35e9))
* **pi:** make desktop integration relocatable and app-owned ([#1132](https://github.com/teamupstart/mission-control/issues/1132)) ([236922f](https://github.com/teamupstart/mission-control/commit/236922f7a46426d73d43dd26521df0e1808c82e8))
* **terminal:** bind WezTerm operations to mux incarnation ([#1113](https://github.com/teamupstart/mission-control/issues/1113)) ([5197ebb](https://github.com/teamupstart/mission-control/commit/5197ebbbd207210eff48695cfa5b471293ea98a1))
* **terminal:** preserve legacy cmux worktrees without identity ([#1122](https://github.com/teamupstart/mission-control/issues/1122)) ([8464e2c](https://github.com/teamupstart/mission-control/commit/8464e2c75d8c6d79ef30d12eb7040daf297017ed))
* **terminal:** preserve verified Ghostty launch identity ([#1111](https://github.com/teamupstart/mission-control/issues/1111)) ([ee0c773](https://github.com/teamupstart/mission-control/commit/ee0c773a8ca0865a7ccf5640da66c6a132676e77))
* **updater:** show safe staged failure details ([#1109](https://github.com/teamupstart/mission-control/issues/1109)) ([9734fc4](https://github.com/teamupstart/mission-control/commit/9734fc4332dff84d3e8e45133f30e89ebd484eff))
* **worktrees:** allow known conductor scratch during safe prune ([#1125](https://github.com/teamupstart/mission-control/issues/1125)) ([f73ee0d](https://github.com/teamupstart/mission-control/commit/f73ee0d38c2d58b126b6ef5641df1bec4aa88835))
* **worktrees:** scope cleanup previews to affected targets ([#1120](https://github.com/teamupstart/mission-control/issues/1120)) ([24031e3](https://github.com/teamupstart/mission-control/commit/24031e340e6ef9c427ffed45dac0a0a5dc50450b))

## [1.24.0](https://github.com/teamupstart/mission-control/compare/v1.23.0...v1.24.0) (2026-09-21)


### Features

* **sessions:** deliver every message on one escalating policy ([#1106](https://github.com/teamupstart/mission-control/issues/1106)) ([8dcccfd](https://github.com/teamupstart/mission-control/commit/8dcccfdc0e979b7a8813db708a8f9df18abce697))


### Bug Fixes

* **agents:** show Codex turn failures and prefer installed agent CLIs ([#1103](https://github.com/teamupstart/mission-control/issues/1103)) ([db4b4d0](https://github.com/teamupstart/mission-control/commit/db4b4d0a11d9f3781035dacf4f127e0e2fcc1bf4))
* **sessions:** wait three minutes before message interruption ([#1107](https://github.com/teamupstart/mission-control/issues/1107)) ([c58184b](https://github.com/teamupstart/mission-control/commit/c58184b45bd76d92cc8051688a00e78e6dc06e33))

## [1.23.0](https://github.com/teamupstart/mission-control/compare/v1.22.0...v1.23.0) (2026-09-19)


### Features

* **console:** make the rail jump keycap readable beside the state word ([#1099](https://github.com/teamupstart/mission-control/issues/1099)) ([3edd35e](https://github.com/teamupstart/mission-control/commit/3edd35eae820f7b3a9e1b60eda532cd040e7799c))
* **conversation:** allow 100k character pastes ([9f72656](https://github.com/teamupstart/mission-control/commit/9f726566da4f8e9691a5a73cfba99942e1c11755))
* **conversation:** open the send box in a full-size editor with Ctrl+G ([#1100](https://github.com/teamupstart/mission-control/issues/1100)) ([64861b1](https://github.com/teamupstart/mission-control/commit/64861b103df8ae42a2802aa810a4143573bbd71c))
* **foreman:** add an in-app guide with a prompt editor link ([#1090](https://github.com/teamupstart/mission-control/issues/1090)) ([8c5df60](https://github.com/teamupstart/mission-control/commit/8c5df60dee420bfc080af3e3b7bc9d3cd9d364db))
* **foreman:** surface grouped worker and model errors ([#1087](https://github.com/teamupstart/mission-control/issues/1087)) ([d965dca](https://github.com/teamupstart/mission-control/commit/d965dcac218d335be0d99891789696ce8f69f024))
* **sessions:** add timed steering and message delivery controls ([#1102](https://github.com/teamupstart/mission-control/issues/1102)) ([3b14845](https://github.com/teamupstart/mission-control/commit/3b1484531ddc5356a928e82d8379e9fc3d4ec4af))
* **tours:** add the Follow the review workflows tour ([#1094](https://github.com/teamupstart/mission-control/issues/1094)) ([5ad1aa6](https://github.com/teamupstart/mission-control/commit/5ad1aa6bcceb06a8668a780e25b1a4021928205f))
* **workflows:** state whose move a run is on with a posture banner ([#1093](https://github.com/teamupstart/mission-control/issues/1093)) ([454bfd5](https://github.com/teamupstart/mission-control/commit/454bfd592b2281fff27566d864038ca944216ed5))


### Bug Fixes

* **discovery:** retain Herdr handles after shell exec ([#1095](https://github.com/teamupstart/mission-control/issues/1095)) ([e2a7225](https://github.com/teamupstart/mission-control/commit/e2a7225ebcb9da69afbf0127bc11b1b5a70480f3))
* **dispatch:** keep modal open after selecting text outside ([#1097](https://github.com/teamupstart/mission-control/issues/1097)) ([d0ca2a3](https://github.com/teamupstart/mission-control/commit/d0ca2a311a383d3c0cc36af05d1a49e1724644e1))
* **herdr:** accept equivalent local workspace cwd paths ([#1101](https://github.com/teamupstart/mission-control/issues/1101)) ([32ad5b4](https://github.com/teamupstart/mission-control/commit/32ad5b46206f70a46a7ab90b0d61d71879a101f2))
* **models:** offer GPT-6 Astra for Codex ([#1060](https://github.com/teamupstart/mission-control/issues/1060)) ([c1e0048](https://github.com/teamupstart/mission-control/commit/c1e0048aeebc6e7e8cf87c8a98617899e060eb92))
* **sessions:** confirm fast Codex terminal message delivery ([#1096](https://github.com/teamupstart/mission-control/issues/1096)) ([f45dc0a](https://github.com/teamupstart/mission-control/commit/f45dc0a2382f3e4c9168b634b880e66420259b85))
* **settings:** make task source deletion visible ([#1089](https://github.com/teamupstart/mission-control/issues/1089)) ([e76d21a](https://github.com/teamupstart/mission-control/commit/e76d21acdf6e93de7a990e55c93a1e339e7df80e))
* **task-sources:** allow Jira repairs after repository renames ([#1091](https://github.com/teamupstart/mission-control/issues/1091)) ([71d8ac4](https://github.com/teamupstart/mission-control/commit/71d8ac4647fd4fcb66e69305f8b14a79e855a659))
* **workflows:** project recovery actions from the daemon ([#1067](https://github.com/teamupstart/mission-control/issues/1067)) ([9208086](https://github.com/teamupstart/mission-control/commit/920808641c69cea675a159c70815bbb9bb86bffc))

## [1.22.0](https://github.com/teamupstart/mission-control/compare/v1.21.1...v1.22.0) (2026-09-18)


### Features

* **observability:** deliver six local Grafana dashboards ([#1084](https://github.com/teamupstart/mission-control/issues/1084)) ([754fb51](https://github.com/teamupstart/mission-control/commit/754fb5178660bb6b4c79379504fb0091619ac4ce))


### Bug Fixes

* **tmux:** preserve unrelated sessions when killing an agent ([#1085](https://github.com/teamupstart/mission-control/issues/1085)) ([bb0dcf9](https://github.com/teamupstart/mission-control/commit/bb0dcf913e941b47f85a78e4b28fbb5a24c7863d))

## [1.21.1](https://github.com/teamupstart/mission-control/compare/v1.21.0...v1.21.1) (2026-09-17)


### Bug Fixes

* **inspector:** align completion gates with published review state ([#1081](https://github.com/teamupstart/mission-control/issues/1081)) ([7f2c2cb](https://github.com/teamupstart/mission-control/commit/7f2c2cb242a31a43d5d8fc5fb2c81599992a624d))
* **missions:** keep concluded sessions closed through cleanup and restart ([#1079](https://github.com/teamupstart/mission-control/issues/1079)) ([7a182a1](https://github.com/teamupstart/mission-control/commit/7a182a16f06e29fb98265b6d88f16ad9be56b189))
* **pi:** repair an extension link left by a moved installation ([#1080](https://github.com/teamupstart/mission-control/issues/1080)) ([1cc9d41](https://github.com/teamupstart/mission-control/commit/1cc9d41aea9df139feb2508e737b003285020f27))
* **scouts:** prevent implicit report commits ([#1083](https://github.com/teamupstart/mission-control/issues/1083)) ([26878fc](https://github.com/teamupstart/mission-control/commit/26878fce3012d8875d4898da9cc1451ae79a9004))

## [1.21.0](https://github.com/teamupstart/mission-control/compare/v1.20.0...v1.21.0) (2026-09-17)


### Features

* **telemetry:** complete primary action and safe error coverage ([#1076](https://github.com/teamupstart/mission-control/issues/1076)) ([cf5520e](https://github.com/teamupstart/mission-control/commit/cf5520e2d3f9a5aaeb937c91fdd999e31245cd65))
* **telemetry:** export bounded analytical cohort summaries ([#1075](https://github.com/teamupstart/mission-control/issues/1075)) ([25961c1](https://github.com/teamupstart/mission-control/commit/25961c13aa15f811f891c1ee8eb02aee62644069))
* **telemetry:** track workflow execution and review outcomes ([#1071](https://github.com/teamupstart/mission-control/issues/1071)) ([dd30d5c](https://github.com/teamupstart/mission-control/commit/dd30d5c045071738a331102fd40116e70c1edfe1))
* **tours:** add startup picker with saved opt-out ([#1072](https://github.com/teamupstart/mission-control/issues/1072)) ([f81c291](https://github.com/teamupstart/mission-control/commit/f81c2918c4c362d0ee31b3060d36f96dadbfb5d7))


### Bug Fixes

* **feedback:** route product issues to the base repository ([#1074](https://github.com/teamupstart/mission-control/issues/1074)) ([e955687](https://github.com/teamupstart/mission-control/commit/e95568784ac008bc606b0c36737dd1b202bd9e45))

## [1.20.0](https://github.com/teamupstart/mission-control/compare/v1.19.0...v1.20.0) (2026-09-15)


### Features

* **updates:** enable automatic personal-install migration ([#1069](https://github.com/teamupstart/mission-control/issues/1069)) ([03421fb](https://github.com/teamupstart/mission-control/commit/03421fb706a88803cf9fe91e613e06271349cc9b))

## [1.19.0](https://github.com/teamupstart/mission-control/compare/v1.18.0...v1.19.0) (2026-09-15)


### Features

* **telemetry:** attribute session activity and verified outcomes ([#1063](https://github.com/teamupstart/mission-control/issues/1063)) ([7706e2b](https://github.com/teamupstart/mission-control/commit/7706e2b90dc87a53080eb7155f1b4bba54394ff1))
* **updates:** add gated user-install migration and recovery ([#1065](https://github.com/teamupstart/mission-control/issues/1065)) ([9a528c3](https://github.com/teamupstart/mission-control/commit/9a528c3687ed9c0e2cdbeb08f74b94c99f56ba28))


### Bug Fixes

* **cost:** preserve Claude utilization across restarts ([#1064](https://github.com/teamupstart/mission-control/issues/1064)) ([fc1d60a](https://github.com/teamupstart/mission-control/commit/fc1d60a234f055177445b4fcba50183394c43490))
* **plans:** hand PR publication to bound workflows ([#1066](https://github.com/teamupstart/mission-control/issues/1066)) ([2c5f685](https://github.com/teamupstart/mission-control/commit/2c5f685948e62633bd669a9fc5f2e5fb68dc6782))

## [1.18.0](https://github.com/teamupstart/mission-control/compare/v1.17.0...v1.18.0) (2026-09-15)


### Features

* **install:** default personal installs to ~/Applications ([#1058](https://github.com/teamupstart/mission-control/issues/1058)) ([9c4a54a](https://github.com/teamupstart/mission-control/commit/9c4a54ac3ae5f0d8b6f4efc3d09f471e1d1509e0))
* **setup:** show UpstartClaw configuration status ([#1055](https://github.com/teamupstart/mission-control/issues/1055)) ([dd6dcff](https://github.com/teamupstart/mission-control/commit/dd6dcff31432a2960e3cf0e57d8d296e7a64cf03))
* **telemetry:** export profiles, consent and Settings controls ([#1053](https://github.com/teamupstart/mission-control/issues/1053)) ([1fc3e84](https://github.com/teamupstart/mission-control/commit/1fc3e84fc60323b10a5fd6532b37798b7db46c2f))
* **workflows:** add lint to initial review gates ([#1049](https://github.com/teamupstart/mission-control/issues/1049)) ([7e66dcb](https://github.com/teamupstart/mission-control/commit/7e66dcbc6f25ff2cee68054dd781f963ab729e1a))
* **workflows:** lead the Evidence pane with canonical reconciliation ([#1057](https://github.com/teamupstart/mission-control/issues/1057)) ([37b94f5](https://github.com/teamupstart/mission-control/commit/37b94f52e8846ee119b7647540c077229fc1270a))


### Bug Fixes

* **pi:** read Pi's own toolCall part so its commands reach the dashboard ([#1059](https://github.com/teamupstart/mission-control/issues/1059)) ([c25b29e](https://github.com/teamupstart/mission-control/commit/c25b29ef61c4a3833cdf4c57d12854e596dfd651))
* **workflows:** allow 48 evidence items per type ([#1056](https://github.com/teamupstart/mission-control/issues/1056)) ([36d55f2](https://github.com/teamupstart/mission-control/commit/36d55f2382cd1580a10b57f56a8228644efe6652))
* **workflows:** continue review after evidence preflight exhaustion ([#1050](https://github.com/teamupstart/mission-control/issues/1050)) ([1aee5d4](https://github.com/teamupstart/mission-control/commit/1aee5d4f32b1f56ec2a418a16bec9f3a2129d60f))

## [1.17.0](https://github.com/teamupstart/mission-control/compare/v1.16.1...v1.17.0) (2026-09-14)


### Features

* **telemetry:** durable OTLP capture, export and local Grafana stack ([#1040](https://github.com/teamupstart/mission-control/issues/1040)) ([513790b](https://github.com/teamupstart/mission-control/commit/513790b5a50f27182a339eda5517f4a762b8fe53))
* **updater:** add opt-in alpha updates from main ([#1046](https://github.com/teamupstart/mission-control/issues/1046)) ([d0e05e3](https://github.com/teamupstart/mission-control/commit/d0e05e3bc9820f2d2dc1f844e676fe6ec20a6fdd))
* **workflows:** add review presets and bugfix task kind ([#1043](https://github.com/teamupstart/mission-control/issues/1043)) ([b70c989](https://github.com/teamupstart/mission-control/commit/b70c9895cb8cae50aa83edfa000a274370c4b8bc))


### Bug Fixes

* **foreman:** require evidence only for eligible Persona workflows ([#1047](https://github.com/teamupstart/mission-control/issues/1047)) ([2752ab5](https://github.com/teamupstart/mission-control/commit/2752ab50d7c578bc60f932a4e86705537e7f7fc3))
* **workflows:** allow 150 seconds for context model calls ([#1045](https://github.com/teamupstart/mission-control/issues/1045)) ([a316a60](https://github.com/teamupstart/mission-control/commit/a316a60e0696189408cd1badb3eaa88491e9df33))
* **workflows:** judge feature intent without rigid plan adherence ([#1042](https://github.com/teamupstart/mission-control/issues/1042)) ([1618919](https://github.com/teamupstart/mission-control/commit/16189194ab0bea53e451b03f6bbd3154bb06c533))

## [1.16.1](https://github.com/teamupstart/mission-control/compare/v1.16.0...v1.16.1) (2026-09-14)


### Bug Fixes

* **workflows:** continue after pull request adoption ([#1039](https://github.com/teamupstart/mission-control/issues/1039)) ([290c995](https://github.com/teamupstart/mission-control/commit/290c99513f13671b080d7de28a791a9d73a81dce))
* **workflows:** double first-round evidence attempts ([#1036](https://github.com/teamupstart/mission-control/issues/1036)) ([16369e6](https://github.com/teamupstart/mission-control/commit/16369e60883abc440d432a9b55af3d9935e40c37))

## [1.16.0](https://github.com/teamupstart/mission-control/compare/v1.15.0...v1.16.0) (2026-09-12)


### Features

* **pi:** add structured interaction and managed automation ([#1026](https://github.com/teamupstart/mission-control/issues/1026)) ([97e0f8d](https://github.com/teamupstart/mission-control/commit/97e0f8d9db829bc2eee71077ab68482796e85efc))
* **terminals:** give each multiplexer its own focus terminal ([#1033](https://github.com/teamupstart/mission-control/issues/1033)) ([6adc958](https://github.com/teamupstart/mission-control/commit/6adc9586306961ee8beaa07a8325fa38d2105196))
* **update:** draw the auto-update dialogs in the app's own theme ([#1028](https://github.com/teamupstart/mission-control/issues/1028)) ([f405ec1](https://github.com/teamupstart/mission-control/commit/f405ec1d026e53d8c713f61c5f78ec5b74c400cf))
* **workflows:** make the evidence preflight repairable ([#1031](https://github.com/teamupstart/mission-control/issues/1031)) ([28bfd02](https://github.com/teamupstart/mission-control/commit/28bfd02778d881b0a2c22524e2091f54434d85c4))


### Bug Fixes

* **dispatch:** offer the settings screen a Live-delivery refusal names ([#1027](https://github.com/teamupstart/mission-control/issues/1027)) ([97a460b](https://github.com/teamupstart/mission-control/commit/97a460b1bd40720e9d042ae180ab7a2ef1ad3f9b))
* **foreman:** post a delivered recovery instruction once, not twice ([#1024](https://github.com/teamupstart/mission-control/issues/1024)) ([7fc65c2](https://github.com/teamupstart/mission-control/commit/7fc65c2369d5146ecce29c7bc923b00bb4693d77))
* **pi:** gate Agent SDK on Setup readiness ([#1034](https://github.com/teamupstart/mission-control/issues/1034)) ([aa45747](https://github.com/teamupstart/mission-control/commit/aa45747f7a2e624f83a50386f936c7f6db743df5))
* **pi:** show interrupted turns in conversation history ([#1022](https://github.com/teamupstart/mission-control/issues/1022)) ([8473678](https://github.com/teamupstart/mission-control/commit/8473678fc4930977203d74bd6b77e633752e1b90))
* **sessions:** deliver Pi follow-ups after terminal interrupts ([#1032](https://github.com/teamupstart/mission-control/issues/1032)) ([fa9e0ec](https://github.com/teamupstart/mission-control/commit/fa9e0ecf9b15c6a5b27b5a39d503c10edd5bb921))
* **workflows:** freeze coverage claims whose proof arrives with the carry ([#1029](https://github.com/teamupstart/mission-control/issues/1029)) ([329f166](https://github.com/teamupstart/mission-control/commit/329f16627bb6fe43108844d036a8fb1fcde7c268))
* **workflows:** make readiness override one click ([#1025](https://github.com/teamupstart/mission-control/issues/1025)) ([680f079](https://github.com/teamupstart/mission-control/commit/680f079f9c5981ccfb1de6a16307444a01e9c6f8))

## [1.15.0](https://github.com/teamupstart/mission-control/compare/v1.14.0...v1.15.0) (2026-09-11)


### Features

* **harness:** run Pi on a managed SDK runtime with Bedrock models ([#993](https://github.com/teamupstart/mission-control/issues/993)) ([a2c3c81](https://github.com/teamupstart/mission-control/commit/a2c3c8130343ed60127bea7fa6413cc14ca304ef))
* **pi:** connect sessions to Mission Control tools and dashboard ([#1003](https://github.com/teamupstart/mission-control/issues/1003)) ([6115843](https://github.com/teamupstart/mission-control/commit/6115843df3bb48a3b3e92f311b88e0b67b1427c6))
* **pi:** reconcile machine-wide extension installation ([#1007](https://github.com/teamupstart/mission-control/issues/1007)) ([e684e22](https://github.com/teamupstart/mission-control/commit/e684e22cf3f08b0a2ff98b3b8b06741cf2ea0e05))
* **pi:** report extension health and add first install in Setup ([#1017](https://github.com/teamupstart/mission-control/issues/1017)) ([5527cf5](https://github.com/teamupstart/mission-control/commit/5527cf509237f936f8cbbc63754695530299ca41))
* **workflows:** apply Foreman CI preference to PR actions ([#1010](https://github.com/teamupstart/mission-control/issues/1010)) ([d13d6fc](https://github.com/teamupstart/mission-control/commit/d13d6fc7b0e3e1b0569532a88e2c20d1db8647f5))
* **workflows:** fold the Inspector gate and Foreman claims into a Completion tab ([#1016](https://github.com/teamupstart/mission-control/issues/1016)) ([7082a4a](https://github.com/teamupstart/mission-control/commit/7082a4a6e5c0f122b9571ffc4b5ee188d237d810))
* **workflows:** give Personas frozen human steering context ([#1002](https://github.com/teamupstart/mission-control/issues/1002)) ([297a116](https://github.com/teamupstart/mission-control/commit/297a116ab50dfd6715d29de4b35e16b32cc8941b))
* **workflows:** merge image evidence and readiness into one Evidence pane ([#1005](https://github.com/teamupstart/mission-control/issues/1005)) ([b14efbd](https://github.com/teamupstart/mission-control/commit/b14efbd40fce012d0b50551291b730c64f2f061e))
* **workflows:** name the cause on every surface a blocked run reaches ([#1006](https://github.com/teamupstart/mission-control/issues/1006)) ([534bba3](https://github.com/teamupstart/mission-control/commit/534bba31e4de0db07b695060f72a9f5b6270494e))
* **workflows:** override provider and model per Persona node ([#1008](https://github.com/teamupstart/mission-control/issues/1008)) ([555569d](https://github.com/teamupstart/mission-control/commit/555569d6ab67dfa252ff6eb3c3493f8ab0557047))
* **workflows:** remove coverage percentage gate ([#1014](https://github.com/teamupstart/mission-control/issues/1014)) ([f8e056b](https://github.com/teamupstart/mission-control/commit/f8e056b69c97b71a26eceda8eea0c31c43b765ae))
* **workflows:** retain judge passes across repair rounds ([#1004](https://github.com/teamupstart/mission-control/issues/1004)) ([9445ca7](https://github.com/teamupstart/mission-control/commit/9445ca7b7f41a020b3f0b328b2c57faa6a4a2182))
* **workflows:** say what kind of ask a run froze ([#1009](https://github.com/teamupstart/mission-control/issues/1009)) ([fd2ac67](https://github.com/teamupstart/mission-control/commit/fd2ac67bfd17734ba731f7a6c899a237264c1d7c))
* **workflows:** say why a run blocked by evidence capture stopped ([#1013](https://github.com/teamupstart/mission-control/issues/1013)) ([5a053da](https://github.com/teamupstart/mission-control/commit/5a053dadc232a76062838e917e0e344f8198daf6))


### Bug Fixes

* **feedback:** keep Report publicly working after hot updates ([#997](https://github.com/teamupstart/mission-control/issues/997)) ([60f4a31](https://github.com/teamupstart/mission-control/commit/60f4a317d85d7058756b14d5a755055e9be8f5b4))
* **files:** keep a comment's control reachable and its composer inside the pane ([#1001](https://github.com/teamupstart/mission-control/issues/1001)) ([a24e763](https://github.com/teamupstart/mission-control/commit/a24e763c1444e9820f7d38beeca7610aab23d307))
* **harnesses:** keep model options inside the harness card select ([#1019](https://github.com/teamupstart/mission-control/issues/1019)) ([6493cf7](https://github.com/teamupstart/mission-control/commit/6493cf762b552898da6da66752483096ad09703b))
* **instructions:** append repository rules to standing defaults ([#1015](https://github.com/teamupstart/mission-control/issues/1015)) ([781102c](https://github.com/teamupstart/mission-control/commit/781102c284f08a0a3b74db8c65d5799c2ae46a75))
* **pi:** refuse required Mission tools before provisioning ([1756386](https://github.com/teamupstart/mission-control/commit/175638620ad5efe53fe5edc2c8684ec7b3accded))
* price Astra usage and recover unpriced model history ([#1020](https://github.com/teamupstart/mission-control/issues/1020)) ([68eeed5](https://github.com/teamupstart/mission-control/commit/68eeed5dd43e6b33a77526b72dccb810581f3a8b))
* **scripts:** match GitHub's heading anchors for underscores ([#1011](https://github.com/teamupstart/mission-control/issues/1011)) ([78e862e](https://github.com/teamupstart/mission-control/commit/78e862e0e88ecc2e56e6ba2c2b8271969029deba))
* **terminal:** make cmux work end to end, and stop a rebuild bricking daemon startup ([#1000](https://github.com/teamupstart/mission-control/issues/1000)) ([4c41094](https://github.com/teamupstart/mission-control/commit/4c41094e8a5b0c0fdbbae72fa4112024d8a23cf4))
* **terminal:** retain task names for dispatched Ghostty sessions ([#1018](https://github.com/teamupstart/mission-control/issues/1018)) ([f554410](https://github.com/teamupstart/mission-control/commit/f554410940419d24fbc82c79a1296c0d0e82a8b5))
* **workflows:** make evidence repairs recoverable ([#1012](https://github.com/teamupstart/mission-control/issues/1012)) ([da8301b](https://github.com/teamupstart/mission-control/commit/da8301b800afba2b0207e97f997d5def15c4fa11))

## [1.14.0](https://github.com/teamupstart/mission-control/compare/v1.13.0...v1.14.0) (2026-09-10)


### Features

* **pi:** report dispatched costs and enable multi-repo tasks ([#992](https://github.com/teamupstart/mission-control/issues/992)) ([85188e9](https://github.com/teamupstart/mission-control/commit/85188e9385b19adba873f4ee86eec0f393b8d2ba))
* **task-sources:** configure, watch and repair write-back from Settings ([#983](https://github.com/teamupstart/mission-control/issues/983)) ([8cc1763](https://github.com/teamupstart/mission-control/commit/8cc1763f335197ebd1c07b2c3f1879dade4771f5))
* **task-sources:** write a swept Jira issue's pull request and status back to it ([#988](https://github.com/teamupstart/mission-control/issues/988)) ([dcb3954](https://github.com/teamupstart/mission-control/commit/dcb3954ac2444d0f1161087bcc5d1d01a1f498a3))
* **workflows:** give the run record a tab bar instead of a section stack ([#981](https://github.com/teamupstart/mission-control/issues/981)) ([84a3e1d](https://github.com/teamupstart/mission-control/commit/84a3e1dbfe226956c31ce8dca52ee1f694fe7abf))


### Bug Fixes

* check Node compatibility before upgrades and in Setup ([#978](https://github.com/teamupstart/mission-control/issues/978)) ([0cd6a94](https://github.com/teamupstart/mission-control/commit/0cd6a9461317514fdf4f716229ce4f7ba80b129c))
* **goal:** stop injected prompts overwriting the session Goal ([#986](https://github.com/teamupstart/mission-control/issues/986)) ([4786cf9](https://github.com/teamupstart/mission-control/commit/4786cf97ab39ba683b49dd67354e3261c44bb1c9))
* **missions:** close a concluded recurring mission's agent session ([#982](https://github.com/teamupstart/mission-control/issues/982)) ([8cc4bb6](https://github.com/teamupstart/mission-control/commit/8cc4bb6ef777298d5434cb5766c619e6a13bc1c8))
* **pi:** deliver standing instructions through system prompt ([#994](https://github.com/teamupstart/mission-control/issues/994)) ([1b5cbdc](https://github.com/teamupstart/mission-control/commit/1b5cbdc7d0d1a77251dbd44f9d2014adc29ace75))
* **terminal:** make a Herdr dispatch actually start its agent ([#989](https://github.com/teamupstart/mission-control/issues/989)) ([4b7dcc0](https://github.com/teamupstart/mission-control/commit/4b7dcc02bf36b98cd3ec1899c409007b1e9b0545))
* **workflows:** draw a visible scrollbar on the pipeline strip ([#984](https://github.com/teamupstart/mission-control/issues/984)) ([27f900d](https://github.com/teamupstart/mission-control/commit/27f900dd674a254a18bfd62145022350fbcb55df))
* **workflows:** freeze durable objective as review contract ([#990](https://github.com/teamupstart/mission-control/issues/990)) ([2cace06](https://github.com/teamupstart/mission-control/commit/2cace06173eb291bf256721cb29fe10ba38c5c0a))
* **workflows:** let proven evidence cross a review round ([#991](https://github.com/teamupstart/mission-control/issues/991)) ([5e68dd1](https://github.com/teamupstart/mission-control/commit/5e68dd1284096623ccfac452034e2f6869abe27d))

## [1.13.0](https://github.com/teamupstart/mission-control/compare/v1.12.0...v1.13.0) (2026-09-09)


### Features

* **mcp:** report product feedback through shared issue facilities ([#965](https://github.com/teamupstart/mission-control/issues/965)) ([d29f0f1](https://github.com/teamupstart/mission-control/commit/d29f0f17c6fb8abd81bc6b29448727b06e9d5885))
* **schedules:** let a recurring mission choose its after-work Workflow ([#968](https://github.com/teamupstart/mission-control/issues/968)) ([2c227e5](https://github.com/teamupstart/mission-control/commit/2c227e538fd9ad3d17a8e96a9b7778547be5674c))
* **task-sources:** write a swept task's pull request and outcome back to its issue ([#953](https://github.com/teamupstart/mission-control/issues/953)) ([42008de](https://github.com/teamupstart/mission-control/commit/42008dedc17f1a2fa5af30ec50fe32c100587360))
* **workflows:** carry sufficient evidence across review rounds ([#969](https://github.com/teamupstart/mission-control/issues/969)) ([8761645](https://github.com/teamupstart/mission-control/commit/87616450c3fe45c868ae099ed4df7480490e3d52))
* **workflows:** scope coverage out of Persona judgment and bound the evidence preflight loop ([#963](https://github.com/teamupstart/mission-control/issues/963)) ([e83d0c5](https://github.com/teamupstart/mission-control/commit/e83d0c5f4d929281c6ee4a2e5b3c254d3454b563))


### Bug Fixes

* **goal:** retry transport failures instead of recording them as verdicts ([#962](https://github.com/teamupstart/mission-control/issues/962)) ([35a55df](https://github.com/teamupstart/mission-control/commit/35a55dfc750ff8f2067a111b93aa7ac8ea76fc85))
* **terminal:** accept a Herdr newer than the supported protocol floor ([#967](https://github.com/teamupstart/mission-control/issues/967)) ([5c70299](https://github.com/teamupstart/mission-control/commit/5c70299326c54e8c82a868f92a4852da255c7340))
* **terminal:** accept the Herdr 0.9.0 pane.split response type ([#970](https://github.com/teamupstart/mission-control/issues/970)) ([9d7074d](https://github.com/teamupstart/mission-control/commit/9d7074d6371474f20c571a0a45ccb801b154a4f6))
* **workflows:** give withCaptureLock real mutual exclusion ([#966](https://github.com/teamupstart/mission-control/issues/966)) ([667d4fc](https://github.com/teamupstart/mission-control/commit/667d4fc7b6366c822c09a114d842f0242614e91c))

## [1.12.0](https://github.com/teamupstart/mission-control/compare/v1.11.0...v1.12.0) (2026-09-09)


### Features

* **workflows:** add Test Coverage Judge to No-Mistakes Review ([#958](https://github.com/teamupstart/mission-control/issues/958)) ([98bc3ac](https://github.com/teamupstart/mission-control/commit/98bc3ac15e0c5c4d8e8deed57790fb4146fdacea))


### Bug Fixes

* **workflows:** review against the intent a run froze, not the live Goal ([#960](https://github.com/teamupstart/mission-control/issues/960)) ([1665b76](https://github.com/teamupstart/mission-control/commit/1665b769ff768ca82a810683b68cf10ddac856f6))

## [1.11.0](https://github.com/teamupstart/mission-control/compare/v1.10.0...v1.11.0) (2026-09-09)


### Features

* **attachments:** preview an attached screenshot on double-click ([3ddc8d9](https://github.com/teamupstart/mission-control/commit/3ddc8d9a5e57279cafbfa45c8313b11254e39bc4))
* **conversation:** open a report in Files without arming comments ([625484c](https://github.com/teamupstart/mission-control/commit/625484ca53eab886d093226ae0152c463907a482))
* **dashboard:** recommended defaults, report View, and screenshot previews ([96adabd](https://github.com/teamupstart/mission-control/commit/96adabd59683078aa9a638a0c3f93a104ec320ba))
* **foreman:** ship the cheap tier on rather than in shadow ([f312a71](https://github.com/teamupstart/mission-control/commit/f312a71e896369009086b39e639b316403cc0e2f))
* **schedules:** let Foreman conclude a recurring mission's run ([#954](https://github.com/teamupstart/mission-control/issues/954)) ([ed2cc86](https://github.com/teamupstart/mission-control/commit/ed2cc86881f154be435895290415f5feaadfca51))
* **settings:** name the Agent SDK runtime as recommended ([a9e244c](https://github.com/teamupstart/mission-control/commit/a9e244c91ebb5b931a11fb36e93b01dfc55bb9ea))
* **tours:** continue the machine guide into Trust after Setup ([ff41098](https://github.com/teamupstart/mission-control/commit/ff41098650864e81a3668c8d1c479c1db0f08fc7))
* **tours:** continue the machine guide into Trust after Setup ([66418a0](https://github.com/teamupstart/mission-control/commit/66418a085dfde7d626dc91b99eff9e2e5b0ab4a2))
* **workflows:** allow Commands by default, behind the Trust grant ([b9e4865](https://github.com/teamupstart/mission-control/commit/b9e486524e1a7e34b41098e66aa0ebef6bab7943))


### Bug Fixes

* **e2e:** flush the Pi fake's response before it exits ([86ec300](https://github.com/teamupstart/mission-control/commit/86ec300a170946405ff6e0a9059c0c2cc59a9954))
* **models:** tell a signed-out harness how to sign in ([2fec302](https://github.com/teamupstart/mission-control/commit/2fec302ba39648d835bda2382f277a670d0b73bd))
* **models:** tell a signed-out harness how to sign in ([7138320](https://github.com/teamupstart/mission-control/commit/713832026e204c2344420366e712c4e1cb87d484))
* **setup:** derive both hook predicates from one list, name both repairs ([e5b7641](https://github.com/teamupstart/mission-control/commit/e5b76416b77d8d888ea430480278f38403c872ed))
* **setup:** forgive only the parse errors our own read bound caused ([203137d](https://github.com/teamupstart/mission-control/commit/203137d7cd74f7a29b88b10fc5fa97a09ca6e7d2))
* **setup:** refuse an unparseable settings file, settle the env fetch in the spec ([54a6678](https://github.com/teamupstart/mission-control/commit/54a6678e9d378f32452f7d8a5791b1388f77806d))
* **setup:** report a Claude hook path that no longer resolves ([22bd290](https://github.com/teamupstart/mission-control/commit/22bd290a6ba3c138fdbf317673d651a69d236af4))
* **setup:** report a Claude hook path that no longer resolves ([2e66ade](https://github.com/teamupstart/mission-control/commit/2e66ade9edc294f926cbcbe355e51f43cbb5f596))
* **setup:** stop Herdr enumeration logging, offer to start its server ([#955](https://github.com/teamupstart/mission-control/issues/955)) ([7393773](https://github.com/teamupstart/mission-control/commit/7393773fe96e0ec8dbae0404fa40c339b9dbb356))
* **tours:** name the Trust panels, not a column the matrix does not have ([73a05a2](https://github.com/teamupstart/mission-control/commit/73a05a2d49a80d4d204f39e3a23d5b6f010233d9))
* **workflows:** keep stored Command consent through an unrelated write ([6c488b3](https://github.com/teamupstart/mission-control/commit/6c488b3ed1978eba85117724abfbcd8ee165b4d3))
* **workflows:** model one run lifecycle state, and enforce it ([#952](https://github.com/teamupstart/mission-control/issues/952)) ([4659a4a](https://github.com/teamupstart/mission-control/commit/4659a4a2a3c9176d5f752bf8f12e1c2a07ba8a10))

## [1.10.0](https://github.com/teamupstart/mission-control/compare/v1.9.2...v1.10.0) (2026-09-08)


### Features

* **settings:** choose a terminal per harness ([#940](https://github.com/teamupstart/mission-control/issues/940)) ([df02731](https://github.com/teamupstart/mission-control/commit/df0273184445357b4c36c7a10bc5949888d50eaa))

## [1.9.2](https://github.com/teamupstart/mission-control/compare/v1.9.1...v1.9.2) (2026-09-07)


### Bug Fixes

* **conversation:** paginate with u and d ([#934](https://github.com/teamupstart/mission-control/issues/934)) ([84b7854](https://github.com/teamupstart/mission-control/commit/84b78546df4943882127452418f1f7408afaf09a))
* **desktop:** keep logo clear of window controls ([#935](https://github.com/teamupstart/mission-control/issues/935)) ([ed49e13](https://github.com/teamupstart/mission-control/commit/ed49e13522e0234fcdf5f8079b56ac563df8cf9a))
* **workflows:** reuse stable criteria across evidence refinements ([#937](https://github.com/teamupstart/mission-control/issues/937)) ([3ded53c](https://github.com/teamupstart/mission-control/commit/3ded53c1a5698cca798a4f4bedc68664be8ffa47))
* **workflows:** verify terminal pull request shipping ([#939](https://github.com/teamupstart/mission-control/issues/939)) ([f997316](https://github.com/teamupstart/mission-control/commit/f9973167c7b6811192c626fa84692ab9acbd9cf2))

## [1.9.1](https://github.com/teamupstart/mission-control/compare/v1.9.0...v1.9.1) (2026-09-07)


### Bug Fixes

* **git:** retry stale remote ref races ([#932](https://github.com/teamupstart/mission-control/issues/932)) ([45e816f](https://github.com/teamupstart/mission-control/commit/45e816f4e7579647500daa7e253d485fa004b592))

## [1.9.0](https://github.com/teamupstart/mission-control/compare/v1.8.0...v1.9.0) (2026-09-07)


### Features

* unify executable discovery and child-process environments ([#927](https://github.com/teamupstart/mission-control/issues/927)) ([e000aa6](https://github.com/teamupstart/mission-control/commit/e000aa6aa0f3d828accffe6633d6654c2426730c))
* **workflows:** draw one tile per round in the run scrubber ([#926](https://github.com/teamupstart/mission-control/issues/926)) ([57abd3f](https://github.com/teamupstart/mission-control/commit/57abd3f75db96bb15a63b25861c98aafae79a10a))


### Bug Fixes

* **docs:** retire the first-run chrome before a documentation capture ([#899](https://github.com/teamupstart/mission-control/issues/899)) ([071f9db](https://github.com/teamupstart/mission-control/commit/071f9db88c9ba7c8955e3fada038ee5c59edefca))
* **feedback:** publish product reports in one click ([#928](https://github.com/teamupstart/mission-control/issues/928)) ([6cc08dd](https://github.com/teamupstart/mission-control/commit/6cc08ddb23deb2166fa64d31bc8e14a9b626e7b7))
* **terminal:** make iTerm2 launches observable ([#929](https://github.com/teamupstart/mission-control/issues/929)) ([16535ab](https://github.com/teamupstart/mission-control/commit/16535ab1bea1b7108e6d9a908acb3a38e3a892ea))
* **workflows:** preserve delivery attribution across restarts ([#931](https://github.com/teamupstart/mission-control/issues/931)) ([3cc334a](https://github.com/teamupstart/mission-control/commit/3cc334a76c8cdeaf4d060cc2a094106c068be4f2))

## [1.8.0](https://github.com/teamupstart/mission-control/compare/v1.7.1...v1.8.0) (2026-09-06)


### Features

* **board:** print the jump keycap on the Console rail too ([#921](https://github.com/teamupstart/mission-control/issues/921)) ([f1cfd3b](https://github.com/teamupstart/mission-control/commit/f1cfd3b1960103af83354d232acc128c1a88df04))
* **board:** put a card's workflow details behind a Display setting ([#911](https://github.com/teamupstart/mission-control/issues/911)) ([2b1a4a9](https://github.com/teamupstart/mission-control/commit/2b1a4a92116bdc070a1dbbee9d2ac6dd41e9c620))
* **pipelines:** recover failed Engineer attempts ([#916](https://github.com/teamupstart/mission-control/issues/916)) ([5d90f2c](https://github.com/teamupstart/mission-control/commit/5d90f2ca8d0255e80d65177fd950a40ec1b9e79f))
* **setup:** warn when the GitHub CLI is older than 2.100.0 ([#913](https://github.com/teamupstart/mission-control/issues/913)) ([d08fe3f](https://github.com/teamupstart/mission-control/commit/d08fe3f89a613de6aaad16b7414b1424c65a3ed7))
* **terminal:** integrate stable Herdr multiplexer ([#919](https://github.com/teamupstart/mission-control/issues/919)) ([979ebde](https://github.com/teamupstart/mission-control/commit/979ebdee84cfa79dadd2ecd79e096653c780e059))
* **workflows:** measure evidence preflight outcomes ([#914](https://github.com/teamupstart/mission-control/issues/914)) ([346ea14](https://github.com/teamupstart/mission-control/commit/346ea149fe85f5f75b3eab04e570d4d2f63c0a3a))
* **workflows:** route Code Design reviews through Codex Sol ([#923](https://github.com/teamupstart/mission-control/issues/923)) ([9b278b6](https://github.com/teamupstart/mission-control/commit/9b278b61383ec712fde622fe8f39af058d28496d))


### Bug Fixes

* **codex:** read conversation prose from item_completed rollout records ([#915](https://github.com/teamupstart/mission-control/issues/915)) ([0a28c19](https://github.com/teamupstart/mission-control/commit/0a28c19102ad840885534451c25930a710b7bd06))
* make iTerm2 handoffs reliable ([#917](https://github.com/teamupstart/mission-control/issues/917)) ([9643f37](https://github.com/teamupstart/mission-control/commit/9643f37efdfd742931886f8ea5d59babbaf6a74d))
* **packaging:** disable implicit release publishing ([#909](https://github.com/teamupstart/mission-control/issues/909)) ([865c985](https://github.com/teamupstart/mission-control/commit/865c98570eb5a884886b58e737895aa87a1195b3))
* **sessions:** recover Claude SDK authentication ([#922](https://github.com/teamupstart/mission-control/issues/922)) ([0e82cb3](https://github.com/teamupstart/mission-control/commit/0e82cb3d8b2eefb6280edb727303b5b7a9f0981a))
* **tasks:** name generated titles after the work ([#920](https://github.com/teamupstart/mission-control/issues/920)) ([d44ca60](https://github.com/teamupstart/mission-control/commit/d44ca6007ea26150f7cd02fa275c6eaa8c9900f7))

## [1.7.1](https://github.com/teamupstart/mission-control/compare/v1.7.0...v1.7.1) (2026-09-05)


### Bug Fixes

* **deps:** resolve open security advisories ([#906](https://github.com/teamupstart/mission-control/issues/906)) ([1997994](https://github.com/teamupstart/mission-control/commit/19979948e9b4a4fb49880fa4a680cca1bb9fd127))

## [1.7.0](https://github.com/teamupstart/mission-control/compare/v1.6.0...v1.7.0) (2026-09-05)


### Features

* **board:** jump to a card's console with the number row ([#903](https://github.com/teamupstart/mission-control/issues/903)) ([319f5a6](https://github.com/teamupstart/mission-control/commit/319f5a65865169dad22267d3035fdfcc57be054c))
* **harness:** discover Codex models from the installed CLI ([#894](https://github.com/teamupstart/mission-control/issues/894)) ([c74978e](https://github.com/teamupstart/mission-control/commit/c74978e356a479ce99beb0420a33821d71184070))
* **pipelines:** consume provider lifecycle evidence ([#902](https://github.com/teamupstart/mission-control/issues/902)) ([677072a](https://github.com/teamupstart/mission-control/commit/677072a588a26fadff6bd31ff16aae6b2886b638))
* **terminal:** strengthen multiplexer correlation ([#907](https://github.com/teamupstart/mission-control/issues/907)) ([91ba884](https://github.com/teamupstart/mission-control/commit/91ba88457a6d2fd16f6cdc675b643b380d1e9ff8))
* **tours:** rework Set up this machine as the first-run tour ([#896](https://github.com/teamupstart/mission-control/issues/896)) ([24a361c](https://github.com/teamupstart/mission-control/commit/24a361cd72f718e5d68ea0d5a79351b35f34196c))
* **updates:** build the update while the app stays open ([#900](https://github.com/teamupstart/mission-control/issues/900)) ([8c09369](https://github.com/teamupstart/mission-control/commit/8c09369f9175a1b796dc77af2900d1dc413105d6))
* **workflows:** enforce criterion-mapped evidence preflight ([#893](https://github.com/teamupstart/mission-control/issues/893)) ([36d33b6](https://github.com/teamupstart/mission-control/commit/36d33b63605c27da08ba918dd8b98ab7c2c994a3))


### Bug Fixes

* **jira:** accept structured Claude tool results ([#904](https://github.com/teamupstart/mission-control/issues/904)) ([9a592b3](https://github.com/teamupstart/mission-control/commit/9a592b32ff2fe851754c28e729111d7588740525))
* **runtime:** resolve version-manager shim paths ([#901](https://github.com/teamupstart/mission-control/issues/901)) ([5cad888](https://github.com/teamupstart/mission-control/commit/5cad8887fd4c013be31bc1d158bd13a807d43329))
* **workflows:** bypass command queue for spent checks ([#897](https://github.com/teamupstart/mission-control/issues/897)) ([10f0505](https://github.com/teamupstart/mission-control/commit/10f0505d09dc049ce0056f642fcb285ef45ae259))
* **workflows:** read legacy command evidence ([#895](https://github.com/teamupstart/mission-control/issues/895)) ([41c2cd6](https://github.com/teamupstart/mission-control/commit/41c2cd6985cd7f2ba8d1941ef7b1847bed6b38e5))

## [1.6.0](https://github.com/teamupstart/mission-control/compare/v1.5.0...v1.6.0) (2026-09-04)


### Features

* **board:** show workflow stage progress on session cards ([#884](https://github.com/teamupstart/mission-control/issues/884)) ([79030c9](https://github.com/teamupstart/mission-control/commit/79030c957dfaf421908cca99c616d7865b71de64))
* **conversation:** preview HTML artifacts inline ([#879](https://github.com/teamupstart/mission-control/issues/879)) ([84e09d9](https://github.com/teamupstart/mission-control/commit/84e09d9a7050aae906956576b98d5d17a51d00e0))
* **pipelines:** preserve workspace evidence ([#872](https://github.com/teamupstart/mission-control/issues/872)) ([87fd495](https://github.com/teamupstart/mission-control/commit/87fd49585c2a706ccc6c03eaa6a3ef622e231850))
* **pipelines:** unify feature reader across handoff ([#885](https://github.com/teamupstart/mission-control/issues/885)) ([d86a442](https://github.com/teamupstart/mission-control/commit/d86a442d76e9b0531022048c8253a63d532aebc5))
* **terminals:** add first-class iTerm2 support ([#888](https://github.com/teamupstart/mission-control/issues/888)) ([4ff52da](https://github.com/teamupstart/mission-control/commit/4ff52da3dacbdd4b3d97bbb3811a3f7c7760c8e1))
* **workflows:** add criterion-mapped evidence readiness ([#887](https://github.com/teamupstart/mission-control/issues/887)) ([7517cac](https://github.com/teamupstart/mission-control/commit/7517caccd3b2c892ade8a492019a7118b6ee40e3))
* **workflows:** add Slop Filter to No-Mistakes Review ([#883](https://github.com/teamupstart/mission-control/issues/883)) ([a290aa3](https://github.com/teamupstart/mission-control/commit/a290aa33de41775165dbce97821239e0e206bf2b))


### Bug Fixes

* **conversation:** collapse the header instead of wrapping it ([#890](https://github.com/teamupstart/mission-control/issues/890)) ([3ac305d](https://github.com/teamupstart/mission-control/commit/3ac305d63aab3c8385b9cf27ff7d561bc0a1365e))
* **jira:** support approved MCP registrations ([#881](https://github.com/teamupstart/mission-control/issues/881)) ([ddb899d](https://github.com/teamupstart/mission-control/commit/ddb899d1b6c57bd8a6aa467699b22f37dce916b6))

## [1.5.0](https://github.com/teamupstart/mission-control/compare/v1.4.0...v1.5.0) (2026-09-04)


### Features

* **fleet:** search sessions by pull request number ([#877](https://github.com/teamupstart/mission-control/issues/877)) ([269a0c8](https://github.com/teamupstart/mission-control/commit/269a0c83ca49cc027f49e5689501b561322773e1))
* **setup:** read machine setup one family at a time ([#864](https://github.com/teamupstart/mission-control/issues/864)) ([b5bb1cd](https://github.com/teamupstart/mission-control/commit/b5bb1cdcc71402991963852bfb8f6ed3448a18a9))
* **workflows:** review code design in No-Mistakes Review ([#868](https://github.com/teamupstart/mission-control/issues/868)) ([14c59dc](https://github.com/teamupstart/mission-control/commit/14c59dc444eeace9961da6c75cd551a28bc726c5))


### Bug Fixes

* **ensembles:** judge Best-of-N artifacts only ([#871](https://github.com/teamupstart/mission-control/issues/871)) ([a4b0916](https://github.com/teamupstart/mission-control/commit/a4b0916aed01c49d49abbefcb434effbfd915c0d))
* **pi:** discover models through login-shell PATH ([#869](https://github.com/teamupstart/mission-control/issues/869)) ([5579590](https://github.com/teamupstart/mission-control/commit/55795900d84d6111bdf722a353e0d9b19151b47e))
* **reports:** require dark-scheme contrast checks so new reports stay readable ([#866](https://github.com/teamupstart/mission-control/issues/866)) ([892b8a7](https://github.com/teamupstart/mission-control/commit/892b8a71421f738deb493de22d5977bbaee0d2b6))
* **scouts:** bound the prompt ledger instead of each prompt body ([#874](https://github.com/teamupstart/mission-control/issues/874)) ([486c85d](https://github.com/teamupstart/mission-control/commit/486c85d1cfceacfee4277838bc78077f3cc88fb8))
* **sessions:** resolve agent binary before terminal handoff ([#878](https://github.com/teamupstart/mission-control/issues/878)) ([c07f723](https://github.com/teamupstart/mission-control/commit/c07f7234dbb436655e5ea2ef8c9212e4f30a3e0b))
* **web:** give every modal its content inset from the shell ([#876](https://github.com/teamupstart/mission-control/issues/876)) ([4b6467e](https://github.com/teamupstart/mission-control/commit/4b6467e4bf45c73dd295554fb77248594fe9c622))

## [1.4.0](https://github.com/teamupstart/mission-control/compare/v1.3.4...v1.4.0) (2026-09-03)


### Features

* **product-issues:** attach images with GitHub CLI ([#862](https://github.com/teamupstart/mission-control/issues/862)) ([ee03032](https://github.com/teamupstart/mission-control/commit/ee03032f7e0f6d682483cba4370e0a4430ad3ba1))


### Bug Fixes

* **updater:** stop auto-upgrade demanding authorization it never needed ([#858](https://github.com/teamupstart/mission-control/issues/858)) ([48e0473](https://github.com/teamupstart/mission-control/commit/48e0473b7cecf9e9a741fff36243717261cee62c))

## [1.3.4](https://github.com/teamupstart/mission-control/compare/v1.3.3...v1.3.4) (2026-09-01)


### Bug Fixes

* **files:** show readable HTML comment quotes ([#856](https://github.com/teamupstart/mission-control/issues/856)) ([e290e78](https://github.com/teamupstart/mission-control/commit/e290e78080f1c56da3f189307158fa060c39ade0))
* **pipelines:** show recoverable Engineer blockers ([#854](https://github.com/teamupstart/mission-control/issues/854)) ([745ff51](https://github.com/teamupstart/mission-control/commit/745ff519373387aee6e87f449d74e24ea06148f1))
* **web:** keep Dispatch responsive with comments open ([#857](https://github.com/teamupstart/mission-control/issues/857)) ([66ffb30](https://github.com/teamupstart/mission-control/commit/66ffb30a956f765ae6e0fa508ab2eececc84fd88))

## [1.3.3](https://github.com/teamupstart/mission-control/compare/v1.3.2...v1.3.3) (2026-08-31)


### Bug Fixes

* **foreman:** protect active session composers ([#848](https://github.com/teamupstart/mission-control/issues/848)) ([00c2aa9](https://github.com/teamupstart/mission-control/commit/00c2aa9963617a1c53ed381d8d3376f08dfc57d1))
* **pipelines:** detect stale conductor bundles ([#851](https://github.com/teamupstart/mission-control/issues/851)) ([f9a5009](https://github.com/teamupstart/mission-control/commit/f9a500978b6e48023bfe61394c0302d820ee370b))
* **updater:** clarify authorization and preserve CLI PATH ([#850](https://github.com/teamupstart/mission-control/issues/850)) ([2e6c2a3](https://github.com/teamupstart/mission-control/commit/2e6c2a3916cf127f03a50c693902e26ff48bb538))

## [1.3.2](https://github.com/teamupstart/mission-control/compare/v1.3.1...v1.3.2) (2026-08-31)


### Bug Fixes

* **release:** reject unparseable release commits ([#846](https://github.com/teamupstart/mission-control/issues/846)) ([1e5bd3c](https://github.com/teamupstart/mission-control/commit/1e5bd3cd37bfaf4d7711552c982177b08cb7fb74))

## [1.3.1](https://github.com/teamupstart/mission-control/compare/v1.3.0...v1.3.1) (2026-08-30)


### Bug Fixes

* make app auto-upgrades privilege-safe ([#843](https://github.com/teamupstart/mission-control/issues/843)) ([11e7fd8](https://github.com/teamupstart/mission-control/commit/11e7fd8c54852a043a46f8c443dc8c0d4a0dabea))

## [1.3.0](https://github.com/teamupstart/mission-control/compare/v1.2.0...v1.3.0) (2026-08-30)


### Features

* add verified automatic database backups ([#839](https://github.com/teamupstart/mission-control/issues/839)) ([3125aaa](https://github.com/teamupstart/mission-control/commit/3125aaa82401e3ad572cce01ce7871626682db6e))


### Bug Fixes

* **settings:** verify trust snapshot coverage ([#829](https://github.com/teamupstart/mission-control/issues/829)) ([9bcfc96](https://github.com/teamupstart/mission-control/commit/9bcfc965302b9346f99c6307eaaedc2a6ec89cc6))
* **setup:** detect login-shell agent binaries ([#828](https://github.com/teamupstart/mission-control/issues/828)) ([6d85d0b](https://github.com/teamupstart/mission-control/commit/6d85d0b4566d037ffaecb7643ec3f3c13ae4fb77))
* **worktrees:** recover quarantined cleanup and speed inventory ([#832](https://github.com/teamupstart/mission-control/issues/832)) ([6b7fb8d](https://github.com/teamupstart/mission-control/commit/6b7fb8df2e81437b263985f9abbad22731cbb83b))

## [1.2.0](https://github.com/teamupstart/mission-control/compare/v1.1.0...v1.2.0) (2026-08-28)


### Features

* **board:** restyle the repository group as a quiet box with a coloured bracket ([#821](https://github.com/teamupstart/mission-control/issues/821)) ([bc13e2a](https://github.com/teamupstart/mission-control/commit/bc13e2ae8384205d7ddeda3a4972fa16c15f2d25))
* **files:** find in a document with Cmd+F, in Preview and in the Editor ([#824](https://github.com/teamupstart/mission-control/issues/824)) ([4eeab1e](https://github.com/teamupstart/mission-control/commit/4eeab1eee4abb4a4fcc0f7af7cd0479ccaf37bca))
* **files:** find inside the HTML preview, marking only what a reader can see ([#827](https://github.com/teamupstart/mission-control/issues/827)) ([df1758e](https://github.com/teamupstart/mission-control/commit/df1758ed2f1bc8873dac68edcc7ef55ad33839c0))
* **instructions:** repository standing instructions, store and delivery ([#751](https://github.com/teamupstart/mission-control/issues/751)) ([c76b18b](https://github.com/teamupstart/mission-control/commit/c76b18bd899a4c898bab80dc2b90ecd4afcacf42))
* **instructions:** Standing instructions settings panel ([#761](https://github.com/teamupstart/mission-control/issues/761)) ([9679213](https://github.com/teamupstart/mission-control/commit/9679213f37d532d3757cba709b78b2153e725677))
* **line:** fold the pipeline strip to one row, condensed by default ([#809](https://github.com/teamupstart/mission-control/issues/809)) ([655f71e](https://github.com/teamupstart/mission-control/commit/655f71e165ea025f23e72d2d5f9ac01f5eacdaae))
* **pipelines:** support refused steps and plan gaps ([#811](https://github.com/teamupstart/mission-control/issues/811)) ([844c810](https://github.com/teamupstart/mission-control/commit/844c810645854366762c7ac9eb65ffcc52dc9e2e))


### Bug Fixes

* bump 25 vulnerable dependencies [@hono/node-server, nanoid, next, postcss, sharp] ([#826](https://github.com/teamupstart/mission-control/issues/826)) ([eb4e43e](https://github.com/teamupstart/mission-control/commit/eb4e43e10dc8227ba9dac50fa8fb18d8f29c419a))
* **diff:** focus keyboard navigation after tabbing ([#822](https://github.com/teamupstart/mission-control/issues/822)) ([36cc4c2](https://github.com/teamupstart/mission-control/commit/36cc4c212c79783eb93f2ee04461dc224fec18b7))
* **files:** let the comment composer take keystrokes in a dev build ([#797](https://github.com/teamupstart/mission-control/issues/797)) ([84ac0f5](https://github.com/teamupstart/mission-control/commit/84ac0f593aa8836ff312c0be1fc6420404817fb8))
* make every review prompt dismissible ([#781](https://github.com/teamupstart/mission-control/issues/781)) ([340b571](https://github.com/teamupstart/mission-control/commit/340b571c159f4e60ef025dfa7829948950d4b0da))
* **scouts:** bound and collapse the archived prompt ledger ([#794](https://github.com/teamupstart/mission-control/issues/794)) ([844dde5](https://github.com/teamupstart/mission-control/commit/844dde5cf768a99d545e6773300621fd54768841))
* track Pipeline authoring worktrees ([#819](https://github.com/teamupstart/mission-control/issues/819)) ([b607f0d](https://github.com/teamupstart/mission-control/commit/b607f0d41f0be807f8f6e93657ab2d81798b70ee))
* **updater:** migrate canonical repository URL ([#793](https://github.com/teamupstart/mission-control/issues/793)) ([b9c1481](https://github.com/teamupstart/mission-control/commit/b9c14813bbf8b7cbdd34138251880989a0a63785))
* **workflows:** accept agent evidence from a manually bound conversation ([#804](https://github.com/teamupstart/mission-control/issues/804)) ([b4a5fbc](https://github.com/teamupstart/mission-control/commit/b4a5fbc4a3e8a555e9bfc8005a4994e9fc516d70))


### Performance Improvements

* **test:** default local suite to six workers ([#742](https://github.com/teamupstart/mission-control/issues/742)) ([7cc52bd](https://github.com/teamupstart/mission-control/commit/7cc52bdef0cc516879a7907790bfd28d67880647))

## [1.1.0](https://github.com/mancej-cyc/ai-harness/compare/v1.0.1...v1.1.0) (2026-08-22)


### Features

* **workflows:** cap how often a Command runs per workflow run ([#739](https://github.com/mancej-cyc/ai-harness/issues/739)) ([3add02a](https://github.com/mancej-cyc/ai-harness/commit/3add02a9d32b6d392c9ab0a1ee3ffbcdbadad4b0))


### Bug Fixes

* recognize a dispatched launch coming back through the prompt hook ([#734](https://github.com/mancej-cyc/ai-harness/issues/734)) ([f9ec06a](https://github.com/mancej-cyc/ai-harness/commit/f9ec06ae4210c63f3fd9c5b128f522b3c7512a70))

## [1.0.1](https://github.com/mancej-cyc/ai-harness/compare/v1.0.0...v1.0.1) (2026-08-22)


### Bug Fixes

* **release:** unpin release-as so releases after v1.0.0 can be cut ([#732](https://github.com/mancej-cyc/ai-harness/issues/732)) ([e4eefe5](https://github.com/mancej-cyc/ai-harness/commit/e4eefe532c7a823a61ef654a67b812bb0908e570))

## [1.0.0](https://github.com/mancej-cyc/ai-harness/compare/v0.1.0...v1.0.0) (2026-08-22)


### Features

* add direct fleet and runs shortcuts ([#396](https://github.com/mancej-cyc/ai-harness/issues/396)) ([dcbd691](https://github.com/mancej-cyc/ai-harness/commit/dcbd691840075203a9b222e729b1ef3de52316d2))
* add editable queued conversation turns ([#364](https://github.com/mancej-cyc/ai-harness/issues/364)) ([bc658d6](https://github.com/mancej-cyc/ai-harness/commit/bc658d6ad2d41fd1cbcfa91702dc7a7661213a81))
* **board:** split the idle column into free and held-by-workflow rows ([#433](https://github.com/mancej-cyc/ai-harness/issues/433)) ([f2ed318](https://github.com/mancej-cyc/ai-harness/commit/f2ed318e60555d7c15a834db80cafe48a8a73b7f))
* **board:** toggle workflow details with e ([#382](https://github.com/mancej-cyc/ai-harness/issues/382)) ([8daa31e](https://github.com/mancej-cyc/ai-harness/commit/8daa31eadcdadc7f9fe6e2abb77823b0d0735868))
* **console:** move workflow and gate progress into a Workflows tab ([#351](https://github.com/mancej-cyc/ai-harness/issues/351)) ([e255c39](https://github.com/mancej-cyc/ai-harness/commit/e255c39df6d18847151b88b6cb722ce04882e3e0))
* **console:** pin the conversation clock to the right of each byline ([#355](https://github.com/mancej-cyc/ai-harness/issues/355)) ([2487bde](https://github.com/mancej-cyc/ai-harness/commit/2487bded928f42aa3d47e7982a5998277238fc23))
* **conversation:** show your review answers in the session timeline ([#358](https://github.com/mancej-cyc/ai-harness/issues/358)) ([818c5c9](https://github.com/mancej-cyc/ai-harness/commit/818c5c97d027c3eebcd2034b4ecf5444707096ed))
* **demo:** a fleet that demonstrates the product rather than describing it ([abbc967](https://github.com/mancej-cyc/ai-harness/commit/abbc96751124c73c327dc11c398c3c8a5af05c4f))
* **demo:** a fleet that demonstrates the product rather than describing it ([4bacc38](https://github.com/mancej-cyc/ai-harness/commit/4bacc380678be7ae6d0eb1a41b713c4b62d631a1))
* **demo:** add npm run demo - token-free scenario-player demo mode ([ce5dbc5](https://github.com/mancej-cyc/ai-harness/commit/ce5dbc53bbf5228eddb49636496f19e1e145c4e2))
* **demo:** give pi a real scenario player instead of a stub ([71866b1](https://github.com/mancej-cyc/ai-harness/commit/71866b1c443eeccd5a949e2f923d34410034b93c))
* **demo:** seed a lived-in fleet so --fresh opens at the interesting part ([7f80ed7](https://github.com/mancej-cyc/ai-harness/commit/7f80ed746affa66cc49928357ced1801afb7feb9))
* **demo:** seed a lived-in fleet so `npm run demo -- --fresh` opens at the interesting part ([8d5f012](https://github.com/mancej-cyc/ai-harness/commit/8d5f012ff95dcc144da8358c3a901107bc3365e9))
* **diff:** add Open in Files shortcut ([#547](https://github.com/mancej-cyc/ai-harness/issues/547)) ([6efb742](https://github.com/mancej-cyc/ai-harness/commit/6efb742186d8357e8e5e92cda36e9d06eb20fa15))
* **dispatch:** create a GitHub issue from a backlog task (phase 3) ([#474](https://github.com/mancej-cyc/ai-harness/issues/474)) ([f201fd2](https://github.com/mancej-cyc/ai-harness/commit/f201fd268591859e66eaa69066aa54e30d8214cf))
* **dispatch:** delete a backlog task from its own editor ([#463](https://github.com/mancej-cyc/ai-harness/issues/463)) ([2d19796](https://github.com/mancej-cyc/ai-harness/commit/2d197964caa2958bd6caf92e7315c3d88cd31093))
* **dispatch:** scout defaults the after-work Workflow to None ([#369](https://github.com/mancej-cyc/ai-harness/issues/369)) ([a2f8f45](https://github.com/mancej-cyc/ai-harness/commit/a2f8f4525c49613ea2a76c08ed76ccdefa2e89cf))
* **dispatch:** warn when the machine's UpstartClaw setup is incomplete ([8ca62ad](https://github.com/mancej-cyc/ai-harness/commit/8ca62adbd6e64e0784a5c97bb17c4b859e9c9351))
* **fleet:** tell the operator how to refresh from the empty fleet screen ([#341](https://github.com/mancej-cyc/ai-harness/issues/341)) ([cf505dd](https://github.com/mancej-cyc/ai-harness/commit/cf505dd32968540f027bbd73b1ae636512f588f0))
* **foreman:** durable per-session Foreman invite model (phase 1) ([#458](https://github.com/mancej-cyc/ai-harness/issues/458)) ([9e75e47](https://github.com/mancej-cyc/ai-harness/commit/9e75e4718461c9c6957cfbe89c2a935f1835fae1))
* **foreman:** gate every Foreman action on a session invite (phase 2) ([#470](https://github.com/mancej-cyc/ai-harness/issues/470)) ([21c3cd8](https://github.com/mancej-cyc/ai-harness/commit/21c3cd8e0712f7427ca1c6b82390e42e379d5e2a))
* **foreman:** reconcile durable session objectives ([#357](https://github.com/mancej-cyc/ai-harness/issues/357)) ([1c29a95](https://github.com/mancej-cyc/ai-harness/commit/1c29a9559c9210d975f3b396cf04905c6c7ee982))
* **foreman:** show and control session participation from the rail (phase 3) ([#473](https://github.com/mancej-cyc/ai-harness/issues/473)) ([6afcdbc](https://github.com/mancej-cyc/ai-harness/commit/6afcdbc524d09b90336d4cac1d4b5c34ad2064ca))
* guide verified Conductor installation ([#634](https://github.com/mancej-cyc/ai-harness/issues/634)) ([1236b13](https://github.com/mancej-cyc/ai-harness/commit/1236b131280875c2d3f012a53e19d6dcc94d046f))
* **inspector:** carry PR titles on the adoption ledger and read it by adoption window ([#402](https://github.com/mancej-cyc/ai-harness/issues/402)) ([c461fce](https://github.com/mancej-cyc/ai-harness/commit/c461fce11bf390731cb35210867535b78a83d1b3))
* install command and release identity for the macOS app ([#653](https://github.com/mancej-cyc/ai-harness/issues/653)) ([19612a0](https://github.com/mancej-cyc/ai-harness/commit/19612a058716cf4c906f770aaa5bd6c4f1eaa71d))
* **library:** give Mission Control a Library at #/library ([#378](https://github.com/mancej-cyc/ai-harness/issues/378)) ([3657e69](https://github.com/mancej-cyc/ai-harness/commit/3657e697651d0fc923fc9c82c3429939f4ec6bc9))
* **line:** fold the Review drawer's identical rows, and split the strip's count ([#405](https://github.com/mancej-cyc/ai-harness/issues/405)) ([802aa21](https://github.com/mancej-cyc/ai-harness/commit/802aa21414955a0af60b58676dc397eff124f45a))
* **line:** give BACKLOG its own queue drawer, instead of the Sitrep ([#410](https://github.com/mancej-cyc/ai-harness/issues/410)) ([0a49e6b](https://github.com/mancej-cyc/ai-harness/commit/0a49e6b7f5d6bbd3858806ef94f960ad8691fb50))
* **line:** make the Backlog drawer explain itself ([#411](https://github.com/mancej-cyc/ai-harness/issues/411)) ([2a421ea](https://github.com/mancej-cyc/ai-harness/commit/2a421ea05e000324d24d2951b70000acbd27e056))
* **line:** name a stopped Review row, say why it stopped, offer its one remedy ([#403](https://github.com/mancej-cyc/ai-harness/issues/403)) ([2024f36](https://github.com/mancej-cyc/ai-harness/commit/2024f36e7a9ee55b15f32cfda1156f80604f0a46))
* **line:** open the adoption ledger from Shipped, and stop routing to runs ([#407](https://github.com/mancej-cyc/ai-harness/issues/407)) ([e9e17cf](https://github.com/mancej-cyc/ai-harness/commit/e9e17cf58e524dfba760d3812c2e0954b1b27660))
* **memory:** load a repo's committed .agents/memory index (phase 1) ([#471](https://github.com/mancej-cyc/ai-harness/issues/471)) ([3c3364d](https://github.com/mancej-cyc/ai-harness/commit/3c3364dcb61e613981e62ec75de02fe97b25a815))
* **palette:** turn ⌘K into the app-wide palette over the Library, the Line and settings ([#387](https://github.com/mancej-cyc/ai-harness/issues/387)) ([8da057d](https://github.com/mancej-cyc/ai-harness/commit/8da057d24169408d80e65c0960b33477ed47fe1d))
* **personas:** import a Markdown role by path, with provenance and drift detection ([#448](https://github.com/mancej-cyc/ai-harness/issues/448)) ([344cdaf](https://github.com/mancej-cyc/ai-harness/commit/344cdaf40d30d6c667b84c9f3887755e8c0a2b60))
* **phased-plan:** publish goal-level task text, not the phase plan ([#354](https://github.com/mancej-cyc/ai-harness/issues/354)) ([c694515](https://github.com/mancej-cyc/ai-harness/commit/c69451501ebfbaf1b592c98855f8955e3e20880b))
* **retro:** make the retro executable end to end without UI (phase 2) ([#476](https://github.com/mancej-cyc/ai-harness/issues/476)) ([2c07af6](https://github.com/mancej-cyc/ai-harness/commit/2c07af65de28e6d7dff8a5c63e6674a80d9f2ac5))
* **retro:** offer the retro at the moment the plan chose (phase 3) ([#481](https://github.com/mancej-cyc/ai-harness/issues/481)) ([fedff26](https://github.com/mancej-cyc/ai-harness/commit/fedff2698c277cb804f0c0b4acf19310b0d04ee3))
* **settings:** one paged, bounded table for every settings ledger ([45521e0](https://github.com/mancej-cyc/ai-harness/commit/45521e0236d0d679013693a79b8224b6f7f8467a))
* **settings:** one paged, bounded table for every settings ledger ([4844da0](https://github.com/mancej-cyc/ai-harness/commit/4844da03dad75d4536309249484d8e9946a00e56))
* **shipped:** give the adoption ledger a cross-repo Ship log page ([#406](https://github.com/mancej-cyc/ai-harness/issues/406)) ([37e3a57](https://github.com/mancej-cyc/ai-harness/commit/37e3a570eaba6ccddf66bc082b0ee116a2c4a4f8))
* show timestamps in conversations ([#349](https://github.com/mancej-cyc/ai-harness/issues/349)) ([50eeae9](https://github.com/mancej-cyc/ai-harness/commit/50eeae946ccf2e4ed9e75f645901e77ca71272a5))
* surface desktop updates in the dashboard ([#671](https://github.com/mancej-cyc/ai-harness/issues/671)) ([2670b45](https://github.com/mancej-cyc/ai-harness/commit/2670b4593aab624a1d200b864348a98b774df52f))
* **task-sources:** push a backlog task to a source, over one route (phase 2) ([#469](https://github.com/mancej-cyc/ai-harness/issues/469)) ([84a242e](https://github.com/mancej-cyc/ai-harness/commit/84a242e70731648b15a3572a194d01b296f05f3c))
* **task-sources:** push capability at the contract level, and one gh seam ([#465](https://github.com/mancej-cyc/ai-harness/issues/465)) ([e550fda](https://github.com/mancej-cyc/ai-harness/commit/e550fda8f2b33b829d085666a503cca481846ee5))
* **task-sources:** sweep a Jira JQL filter into the backlog ([#443](https://github.com/mancej-cyc/ai-harness/issues/443)) ([943f288](https://github.com/mancej-cyc/ai-harness/commit/943f288d0ea8c1680076228d17154423510dd36d))
* **tasks:** add plan as a third task Kind ([#548](https://github.com/mancej-cyc/ai-harness/issues/548)) ([6edb348](https://github.com/mancej-cyc/ai-harness/commit/6edb348b28922ff4d4e8077cae982d955f7dae52))
* track Foreman and Inspector spend by role ([#348](https://github.com/mancej-cyc/ai-harness/issues/348)) ([7d6b97e](https://github.com/mancej-cyc/ai-harness/commit/7d6b97e23f9ada386bc10ad7c73c3a7e3f9914ef))
* **trust:** make the Workflows grant a Trust column ([#413](https://github.com/mancej-cyc/ai-harness/issues/413)) ([efc7aaf](https://github.com/mancej-cyc/ai-harness/commit/efc7aafe7801dfdef99a1945e5367a29a7c57d4e))
* use native macOS keep-awake assertion ([#665](https://github.com/mancej-cyc/ai-harness/issues/665)) ([50dc6ed](https://github.com/mancej-cyc/ai-harness/commit/50dc6eda88ef575e08daf0420898969d2492d050))
* **workflows:** author and watch session actions (session-action phase 3) ([#361](https://github.com/mancej-cyc/ai-harness/issues/361)) ([e02c58e](https://github.com/mancej-cyc/ai-harness/commit/e02c58ea1b5c5bf14d17355702e269b41522a177))
* **workflows:** durable SessionAction execution and evidence continuations (session-action phase 2) ([#360](https://github.com/mancej-cyc/ai-harness/issues/360)) ([54b99ab](https://github.com/mancej-cyc/ai-harness/commit/54b99abad380838a633a4d0f4eaa648abe349a36))
* **workflows:** gated process supervisor for Workflow checks (check-execution-runtime phase 3) ([#344](https://github.com/mancej-cyc/ai-harness/issues/344)) ([3169c19](https://github.com/mancej-cyc/ai-harness/commit/3169c1961dcaa550749b22c371ef8c064ecc15fc))
* **workflows:** let a finished run be run again ([#452](https://github.com/mancej-cyc/ai-harness/issues/452)) ([84db210](https://github.com/mancej-cyc/ai-harness/commit/84db210a9c9744ecf49b12153eb88e93cca2cda2))
* **workflows:** move the run's audit trio out of the header ([#442](https://github.com/mancej-cyc/ai-harness/issues/442)) ([3330abc](https://github.com/mancej-cyc/ai-harness/commit/3330abc4f1603c4272875d7f615d66ea2878cb94))
* **workflows:** per-run disable toggle for judges, checks, and stages ([#356](https://github.com/mancej-cyc/ai-harness/issues/356)) ([93bbc52](https://github.com/mancej-cyc/ai-harness/commit/93bbc521830111a69f1ec7dcc1a9129d625e4dd7))
* **workflows:** run Workflow check commands for real (check-execution-runtime phase 4) ([#352](https://github.com/mancej-cyc/ai-harness/issues/352)) ([f6786e6](https://github.com/mancej-cyc/ai-harness/commit/f6786e6bf250895ae70548262b9e5fcf04f7c167))
* **workflows:** say a stage was not re-run, and where it passed ([#543](https://github.com/mancej-cyc/ai-harness/issues/543)) ([8122179](https://github.com/mancej-cyc/ai-harness/commit/8122179affa9f62614ae3c9262fad0337148b429))
* **workflows:** SessionAction catalog, snapshots, and graph foundation ([#359](https://github.com/mancej-cyc/ai-harness/issues/359)) ([b91f159](https://github.com/mancej-cyc/ai-harness/commit/b91f15913710b54e70f30c6d6f3045800c5a185f))
* **workflows:** verified Pull Request action and No-Mistakes Review v8 ([#366](https://github.com/mancej-cyc/ai-harness/issues/366)) ([50c0bd1](https://github.com/mancej-cyc/ai-harness/commit/50c0bd195ab92c9eb21539102ab3df7a5feb2bb6))


### Bug Fixes

* **claude:** report a mid-turn send as steered, not queued ([#379](https://github.com/mancej-cyc/ai-harness/issues/379)) ([603a13b](https://github.com/mancej-cyc/ai-harness/commit/603a13b1f1df7a9f12418ddb31fc4dc88e089797))
* **codex:** fold a run of executed commands like Claude's ([#490](https://github.com/mancej-cyc/ai-harness/issues/490)) ([c9ba0e8](https://github.com/mancej-cyc/ai-harness/commit/c9ba0e83ca31562151690da9648c46978577257b))
* **codex:** release queued SDK messages after final answers ([#401](https://github.com/mancej-cyc/ai-harness/issues/401)) ([2d66c3f](https://github.com/mancej-cyc/ai-harness/commit/2d66c3f9f409afbc2161873244d7aab2e3573ebf))
* **codex:** route discrete choices through Mission Control ([#675](https://github.com/mancej-cyc/ai-harness/issues/675)) ([b8bdb6d](https://github.com/mancej-cyc/ai-harness/commit/b8bdb6dfaede7931a60679ae5f062ea5c10b0c3b))
* correct a stale contract reference and drop unrelated test churn ([c76dd8f](https://github.com/mancej-cyc/ai-harness/commit/c76dd8f4fc9126cb8a6893e34cdc521c1d969767))
* **cost:** expire driver ownership so a resumed session is counted again ([f1c7bd9](https://github.com/mancej-cyc/ai-harness/commit/f1c7bd9ce9c7d362d760988204262524fe0781e3))
* **cost:** grace-period the exporter warning after enabling telemetry ([6a834fd](https://github.com/mancej-cyc/ai-harness/commit/6a834fdbc3767f2232a059bd92dcff211901f4cd))
* **cost:** judge the exporter on arrival, not on rows it left behind ([47d05c3](https://github.com/mancej-cyc/ai-harness/commit/47d05c39013ef8af8556e6523e072151af38f4c6))
* **cost:** record Claude session spend from the driver, not only OTel ([1f0ce34](https://github.com/mancej-cyc/ai-harness/commit/1f0ce34a7c1912ea5a3fda010a814ef00df73ab5))
* **cost:** record Claude session spend from the driver, not only OTel ([6d35de5](https://github.com/mancej-cyc/ai-harness/commit/6d35de5c9a9c86ab1601eb3d8ab5f12552eef329))
* **cost:** scope the exporter warning's activity half to Claude ([9eeb1dd](https://github.com/mancej-cyc/ai-harness/commit/9eeb1dd2992810c7fe015ef22610525be53efcc0))
* **demo:** stop the daemon on every Foreman startup/shutdown path ([f59b0a3](https://github.com/mancej-cyc/ai-harness/commit/f59b0a389275acc07aa578266f0c1a54e0c7b442))
* **demo:** stop the seeder's daemon on a signal, not just on its own exit paths ([5d1bf00](https://github.com/mancej-cyc/ai-harness/commit/5d1bf0005fcb235698c5a912c1072a33925dcce9))
* **discovery:** prevent duplicate cards for embedded sessions ([#347](https://github.com/mancej-cyc/ai-harness/issues/347)) ([52c8fb2](https://github.com/mancej-cyc/ai-harness/commit/52c8fb2f7aa0f1bd3927d04ef8fb82e12c7b8669))
* **dispatch:** attach window drops during guided setup ([#533](https://github.com/mancej-cyc/ai-harness/issues/533)) ([f20a6e7](https://github.com/mancej-cyc/ai-harness/commit/f20a6e75991be54c9047b28c9d6b9c2d8c4163f7))
* **dispatch:** refuse a launch whose MCP bundle lacks a required tool ([#537](https://github.com/mancej-cyc/ai-harness/issues/537)) ([09939cb](https://github.com/mancej-cyc/ai-harness/commit/09939cbc1f2a9207783e94af8c761fdb22d3493b))
* **dispatch:** report a failed environment read as nothing, explicitly ([5cb098e](https://github.com/mancej-cyc/ai-harness/commit/5cb098ed38e6f1ac2a0b35da3ccf5018c07ff1cf))
* **dispatch:** stop reporting a killed git check as a broken repository ([#408](https://github.com/mancej-cyc/ai-harness/issues/408)) ([5d6d39d](https://github.com/mancej-cyc/ai-harness/commit/5d6d39de21c8724b46cfa02fc73d63097d176733))
* **environment:** classify an unrecognised setup file instead of quoting it ([d2ecdd2](https://github.com/mancej-cyc/ai-harness/commit/d2ecdd23a19c01c9ab9ba60a11f179c4e7b1c545))
* **environment:** compare the setup file the way the gate does ([5755ce9](https://github.com/mancej-cyc/ai-harness/commit/5755ce99bd18feb665cedb26141b052c28849cb5))
* **environment:** require the plugin before reporting its setup state ([c11dbf7](https://github.com/mancej-cyc/ai-harness/commit/c11dbf78bc69ef72f1d9e0170f26c70a169c44c4))
* **files:** follow checkout links inside the HTML preview ([927fa5b](https://github.com/mancej-cyc/ai-harness/commit/927fa5b6a98f7557911b832f91c84a1486f99c27))
* **files:** follow checkout links inside the HTML preview ([27a857a](https://github.com/mancej-cyc/ai-harness/commit/27a857a3f3f73a003f9eda0caa48f3c998342b99))
* **foreman:** only retire a note once a pane form actually reached the child ([0fea35c](https://github.com/mancej-cyc/ai-harness/commit/0fea35cfd73c6f0180cb96bf5e426c5777c25a01))
* **foreman:** recover and diagnose Codex backlog planning ([#551](https://github.com/mancej-cyc/ai-harness/issues/551)) ([58b2cd1](https://github.com/mancej-cyc/ai-harness/commit/58b2cd152ba74047a98c8d475f70d8c873943f72))
* **foreman:** retire a pinned note when you answer the ask yourself ([479f716](https://github.com/mancej-cyc/ai-harness/commit/479f7160165d42bda55792f9573b386adfc06112))
* **foreman:** retire a pinned note when you answer the ask yourself ([5188f14](https://github.com/mancej-cyc/ai-harness/commit/5188f146bdd871cefee8f74b676d43e9b6ae31fb))
* **foreman:** skip shipping for non-shipping work ([#372](https://github.com/mancej-cyc/ai-harness/issues/372)) ([405ece2](https://github.com/mancej-cyc/ai-harness/commit/405ece297a3f362ae8d69ddfdf3cf5dccb9160b1))
* **harnesses:** make a saved per-harness model visibly take effect ([23ef442](https://github.com/mancej-cyc/ai-harness/commit/23ef4424144e1bf9a10530e1a8c6e7c0491e58c7))
* **harnesses:** make a saved per-harness model visibly take effect ([a694087](https://github.com/mancej-cyc/ai-harness/commit/a6940871a2f229ce842fdae4d783eca84e828f9f))
* **hooks:** bake durable paths from the installer ([#459](https://github.com/mancej-cyc/ai-harness/issues/459)) ([7e663f3](https://github.com/mancej-cyc/ai-harness/commit/7e663f367cb27e4a8329b2d0a37e42d7932bf171))
* **llm:** give a schema-carrying Claude SDK one-shot the turns it costs ([#534](https://github.com/mancej-cyc/ai-harness/issues/534)) ([0715185](https://github.com/mancej-cyc/ai-harness/commit/0715185e401a493b5926f8847a4615848b6b8b58))
* **outbox:** deliver queued turns on an embedded session's idle transition ([#374](https://github.com/mancej-cyc/ai-harness/issues/374)) ([8a82ca9](https://github.com/mancej-cyc/ai-harness/commit/8a82ca9d1765914433312d9877474adccb70d331))
* **pulse:** stop the topbar counting a blocked session the inbox cannot show ([94cd7a8](https://github.com/mancej-cyc/ai-harness/commit/94cd7a8f80fedb29956f9ddcc80b4c935ee833ac))
* **pulse:** stop the topbar counting a blocked session the inbox cannot show ([feb7148](https://github.com/mancej-cyc/ai-harness/commit/feb714895c9103df883532ede93156ec8213a5b1))
* quiet daemon proxy errors during development ([#362](https://github.com/mancej-cyc/ai-harness/issues/362)) ([5fc1c76](https://github.com/mancej-cyc/ai-harness/commit/5fc1c7632a0d86d4574375b43a1de24b3ca910dd))
* **resume:** carry the permission mode when continuing a session in a terminal ([2dba992](https://github.com/mancej-cyc/ai-harness/commit/2dba99286a0b67014ff1f6d1eab6e8a12fa5dfad))
* **sdk:** let every SDK session reach bypassPermissions ([#466](https://github.com/mancej-cyc/ai-harness/issues/466)) ([fd40ddd](https://github.com/mancej-cyc/ai-harness/commit/fd40ddd757219c76f728553100b8efaf6a8ad83a))
* **sdk:** restore idle sessions as idle ([#554](https://github.com/mancej-cyc/ai-harness/issues/554)) ([632afaf](https://github.com/mancej-cyc/ai-harness/commit/632afaf763fbd7cce7276a72bba9706366e9204d))
* **sessions:** restore click-to-rename on Agent SDK sessions ([f76496a](https://github.com/mancej-cyc/ai-harness/commit/f76496aa47ee3ce7edc0040908260a7ebb5ad4f9))
* **sessions:** restore click-to-rename on Agent SDK sessions ([5c9e037](https://github.com/mancej-cyc/ai-harness/commit/5c9e037571061338c5e0b190b87a6059df1fa5bc))
* **settings:** open a filtered ledger at its top, not at the last offset ([5f09ccf](https://github.com/mancej-cyc/ai-harness/commit/5f09ccf9ba47d159a559917dd984934b7b92656d))
* show send binding in conversation prompt ([5f54902](https://github.com/mancej-cyc/ai-harness/commit/5f549023fe1ed72ab36c8097bcafeb5b50c8b791))
* **skills:** stop the test suite uninstalling the operator's live Codex and Pi skills ([#384](https://github.com/mancej-cyc/ai-harness/issues/384)) ([6252e5c](https://github.com/mancej-cyc/ai-harness/commit/6252e5c56ed2d280619642f430dd596db5aa77f5))
* **test:** repair copied Electron framework link ([#676](https://github.com/mancej-cyc/ai-harness/issues/676)) ([97941b7](https://github.com/mancej-cyc/ai-harness/commit/97941b726c23a28c1499b94d53b1e4674ac3d771))
* **test:** stop foreman-spend-delivery's eventually() flaking under CI load ([162469a](https://github.com/mancej-cyc/ai-harness/commit/162469a638803239474a299385cbe6b6ed3f1114))
* **test:** stop session-action-runtime's waitFor flaking under full-suite load ([f5c9c63](https://github.com/mancej-cyc/ai-harness/commit/f5c9c63b17a8c22ff238b7c163854872a3997435))
* **test:** write the Codex runway fixture relative to now ([32fccb4](https://github.com/mancej-cyc/ai-harness/commit/32fccb4384378c3b645b314bd2233f487838d4b8))
* **test:** write the Codex runway fixture relative to now ([16e2e89](https://github.com/mancej-cyc/ai-harness/commit/16e2e899851cc8b0dd0ddce0e36deac8ced348ee))
* **topbar:** decide the responsive ladder by measurement, not by width ([7a03f51](https://github.com/mancej-cyc/ai-harness/commit/7a03f514a593e459e3d18e4d8c2338b4107d218a))
* **topbar:** decide the responsive ladder by measurement, not by width ([e818b52](https://github.com/mancej-cyc/ai-harness/commit/e818b52768cebd24763a801152436d7a927b1ff7))
* **topbar:** re-fit when the bar's content resizes at a fixed width ([bcf7e28](https://github.com/mancej-cyc/ai-harness/commit/bcf7e28db8b88e9dcd1924dc12769a207bd40790))
* **transcript:** restore conversation scrolling ([#342](https://github.com/mancej-cyc/ai-harness/issues/342)) ([b63cd53](https://github.com/mancej-cyc/ai-harness/commit/b63cd53caa8419356920d884b6016010ec5f6fa1))
* **workflows:** advance durable Inspector PR handoffs ([#346](https://github.com/mancej-cyc/ai-harness/issues/346)) ([01d6baf](https://github.com/mancej-cyc/ai-harness/commit/01d6bafc0a289c4735c4cb06082eca10b8219460))
* **workflows:** distinguish skipped stage outcomes ([#365](https://github.com/mancej-cyc/ai-harness/issues/365)) ([fc2ca02](https://github.com/mancej-cyc/ai-harness/commit/fc2ca024197ba0a81cd98c8779e0ca0b0ccba522))
* **workflows:** fall back to git for check worktrees ([f1412f7](https://github.com/mancej-cyc/ai-harness/commit/f1412f7929574e30137ed77628e17394a283fb91))
* **workflows:** fill the graph builder canvas ([#394](https://github.com/mancej-cyc/ai-harness/issues/394)) ([6f6f0fb](https://github.com/mancej-cyc/ai-harness/commit/6f6f0fb6936144ac277a29cdf6d93777cc27423c))
* **workflows:** give a Persona call ten minutes, not two ([#461](https://github.com/mancej-cyc/ai-harness/issues/461)) ([b065796](https://github.com/mancej-cyc/ai-harness/commit/b0657968aaf809abab9815dd4d61d00f78b0bf55))
* **workflows:** give the ＋ workflow bind chip back once a run is terminal ([#456](https://github.com/mancej-cyc/ai-harness/issues/456)) ([a6146ee](https://github.com/mancej-cyc/ai-harness/commit/a6146ee2975837fde204448cd76e8e7220dd5ab2))
* **workflows:** keep Reviewer verdicts to nodes that hold an opinion ([95fb0b9](https://github.com/mancej-cyc/ai-harness/commit/95fb0b9b98b1318907998d18ea4caf5a8398b7bb))
* **workflows:** preserve binding repair round overrides ([#393](https://github.com/mancej-cyc/ai-harness/issues/393)) ([2d49f83](https://github.com/mancej-cyc/ai-harness/commit/2d49f832788577e9f7ac6fa83cedd64bc9d28caf))
* **workflows:** preserve pinned binding reconciliation ([#622](https://github.com/mancej-cyc/ai-harness/issues/622)) ([9d4dd3a](https://github.com/mancej-cyc/ai-harness/commit/9d4dd3a2710ad60a823eed5a56b881dcc54f2e35))
* **workflows:** resume runs whose check cleanup resolved, and offer resubmit when blocked ([#399](https://github.com/mancej-cyc/ai-harness/issues/399)) ([3bed6b4](https://github.com/mancej-cyc/ai-harness/commit/3bed6b4878b33df3ac6955b68df5431ec8ec8bd4))
* **workflows:** show every stage member in the ladder, passed ones included ([29e613b](https://github.com/mancej-cyc/ai-harness/commit/29e613bf978d9ea77adafb052bc999548a7ae7a0))
* **workflows:** show every stage member in the ladder, passed ones included ([d269bb3](https://github.com/mancej-cyc/ai-harness/commit/d269bb313525fb97682197bbc25b25acd7876026))
* **workflows:** stop a status chip crushing the label beside it on a run ([#343](https://github.com/mancej-cyc/ai-harness/issues/343)) ([35dc18b](https://github.com/mancej-cyc/ai-harness/commit/35dc18b9926531549bb90fc42eb332907ec332c9))


### Performance Improvements

* **workflows:** accelerate submission and run loading ([#383](https://github.com/mancej-cyc/ai-harness/issues/383)) ([9e96b67](https://github.com/mancej-cyc/ai-harness/commit/9e96b6758b437de5098176bbeb03657fbd8482e5))
