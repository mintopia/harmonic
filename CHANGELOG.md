# Changelog

## [2.28.0](https://github.com/mintopia/harmonic/compare/v2.27.1...v2.28.0) (2026-12-31)


### Features

* add Issue Workflow alongside Workflow (expand, ADR-0053, [#897](https://github.com/mintopia/harmonic/issues/897)) ([9a717f6](https://github.com/mintopia/harmonic/commit/9a717f68da875d462430b54d5d14d4a4770e3186))
* **api:** serve Attempt surfaces from step runs (stepRuns, currentStep, step-run routes, step_run_changed) ([d50a7d0](https://github.com/mintopia/harmonic/commit/d50a7d03c5b51283a29ae53e3991b2e2802e0df8))
* **config:** Model Options and Workspace classifier settings in config and API ([#890](https://github.com/mintopia/harmonic/issues/890)) ([30e5071](https://github.com/mintopia/harmonic/commit/30e5071cc1cff45511f654e2f8c0ed3d36d40132))
* **epics:** Epic verification and merge run through the workflow engine ([#952](https://github.com/mintopia/harmonic/issues/952)) ([85adcfc](https://github.com/mintopia/harmonic/commit/85adcfc0b9eb303816f3d0eeaa116eb9604b5913))
* **execution:** count Child Repo work in direct-mode Tasks ([#1048](https://github.com/mintopia/harmonic/issues/1048)) ([8824b3d](https://github.com/mintopia/harmonic/commit/8824b3d06dea62fbc80931381416b0ea5a2b2a31))
* **execution:** give worktree-mode Tasks a worktree of every Child Repo ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([1044b8b](https://github.com/mintopia/harmonic/commit/1044b8be258eae9581ab7fa693709ad8cee6428d))
* **execution:** merge and push every repo a pod changed, all or nothing ([#1059](https://github.com/mintopia/harmonic/issues/1059)) ([eb14e53](https://github.com/mintopia/harmonic/commit/eb14e5331990215c82742e0548c08a919a89f90e))
* **execution:** merge every changed repo, all or nothing ([#1053](https://github.com/mintopia/harmonic/issues/1053)) ([951454c](https://github.com/mintopia/harmonic/commit/951454c308f700c7b49fa50540ac416dc299d572))
* **execution:** per-target concurrency limit; disabled and deleted targets ([#941](https://github.com/mintopia/harmonic/issues/941)) ([8de6d93](https://github.com/mintopia/harmonic/commit/8de6d930e00cfcaac260a6c6df41bf112bfa3ed4))
* **execution:** queue direct-mode Tasks whose repo sets overlap ([#1061](https://github.com/mintopia/harmonic/issues/1061)) ([2ca464a](https://github.com/mintopia/harmonic/commit/2ca464aacb197bb9c41355b1683ac07256710de2))
* **execution:** run Epics across Child Repos ([#1057](https://github.com/mintopia/harmonic/issues/1057)) ([21a27de](https://github.com/mintopia/harmonic/commit/21a27de221ebc4eabe640418ba732a46940a9c9a))
* **execution:** run Home Repo Tasks in Kubernetes pods ([#1058](https://github.com/mintopia/harmonic/issues/1058)) ([d5648aa](https://github.com/mintopia/harmonic/commit/d5648aa10299f2dea68a5398c82bc261ed7f999d))
* **execution:** tell workflow commands which repos changed ([#1054](https://github.com/mintopia/harmonic/issues/1054)) ([09bacd4](https://github.com/mintopia/harmonic/commit/09bacd486c044a7ccec756e6f78b032f44ce3d02))
* **files:** run the Files page's git features in the repo that owns the file ([#1060](https://github.com/mintopia/harmonic/issues/1060)) ([0a5e270](https://github.com/mintopia/harmonic/commit/0a5e270768bf500786cb233b4d46478eccd1953b))
* **live:** tag live attempt log events with stepRunId ([2a297f4](https://github.com/mintopia/harmonic/commit/2a297f4f68e204062c6bb11a6f3e1b7a048077e2))
* log in to Antigravity with an API key, and document the Harness ([#1069](https://github.com/mintopia/harmonic/issues/1069)) ([f952d95](https://github.com/mintopia/harmonic/commit/f952d953e18bfad352c7cfbcbf1dc206e598a961))
* mark Models as Subagent only ([#1067](https://github.com/mintopia/harmonic/issues/1067)) ([e70b18b](https://github.com/mintopia/harmonic/commit/e70b18bfb382720cc844aa3c67eca1dc139f4c93))
* **merge:** Kubernetes Tickets merge in Harmonic and push the base ([#939](https://github.com/mintopia/harmonic/issues/939)) ([94d1671](https://github.com/mintopia/harmonic/commit/94d16713985391b7059480f41f8d2b638a7b4e36))
* **merge:** Ticket merge step runs conflict resolve turns before escalating ([5e233f4](https://github.com/mintopia/harmonic/commit/5e233f48f6102e5eeba47888c6501fc285372bf6))
* **migration:** Epic settings migrate to "Migrated Epic (...)" workflows at first boot ([#951](https://github.com/mintopia/harmonic/issues/951)) ([5b75235](https://github.com/mintopia/harmonic/commit/5b75235e7bc07a3d61a172177e36054c4907c29c))
* **model-options:** codes resolve Ticket > Workspace > global with Ticket overrides ([#945](https://github.com/mintopia/harmonic/issues/945)) ([94b495a](https://github.com/mintopia/harmonic/commit/94b495aad855d59ab6f2ce8f9cc3d13247e92da6))
* **prompts:** align the prompt library to the reworked two-pane mockups ([c8e6f25](https://github.com/mintopia/harmonic/commit/c8e6f25c2268e2e786e4997abf9e463af9b7a821))
* **prompts:** critic review and merge-conflict prompts come from the Prompt Library ([#905](https://github.com/mintopia/harmonic/issues/905)) ([64a3380](https://github.com/mintopia/harmonic/commit/64a3380085c59911bfe07c2ecfa3c1a936f1bb7a))
* **prompts:** edit bundled prompts in place and fork on save ([#984](https://github.com/mintopia/harmonic/issues/984)) ([47ea013](https://github.com/mintopia/harmonic/commit/47ea013ddb75911d5944945246897466e3a571f9))
* **prompts:** edit included prompts inline, forking and repointing bundled ones ([#985](https://github.com/mintopia/harmonic/issues/985)) ([ccde333](https://github.com/mintopia/harmonic/commit/ccde333e3024a1e8082a30485e1b1f9d7bb8cc9d))
* **prompts:** Epic fix prompt comes from the Prompt Library ([#906](https://github.com/mintopia/harmonic/issues/906)) ([06e05b2](https://github.com/mintopia/harmonic/commit/06e05b2f83a29a4545e3392e7ed9b30ac0bade76))
* **prompts:** fold the preview and Used by into a single-column editor ([#987](https://github.com/mintopia/harmonic/issues/987)) ([848518c](https://github.com/mintopia/harmonic/commit/848518c3aa2ce96dfa8db415fd4ec427db445553))
* **prompts:** group the prompt rail into Prompts and Engine fragments sections ([#990](https://github.com/mintopia/harmonic/issues/990)) ([948e4b8](https://github.com/mintopia/harmonic/commit/948e4b89a6461a445bbdb170c2fbd4e0d46c6c3d))
* **prompts:** hide engine fragments from the Prompt Library list and search ([#981](https://github.com/mintopia/harmonic/issues/981)) ([a25ab98](https://github.com/mintopia/harmonic/commit/a25ab98bf4dfac5743022ec35854d24abd864ea0))
* **prompts:** implementation and nudge prompts resolve from the Prompt Library ([#904](https://github.com/mintopia/harmonic/issues/904)) ([82cf5ac](https://github.com/mintopia/harmonic/commit/82cf5ac83c708888c3079b9e1eb5d8de227a3e0b))
* **prompts:** Prompt Library API and storage next to Prompt Fragments ([#901](https://github.com/mintopia/harmonic/issues/901)) ([2f9efda](https://github.com/mintopia/harmonic/commit/2f9efdae84de73258e4a80fdc71861f2929400b5))
* **prompts:** rename operator prompts, rewriting every reference ([#983](https://github.com/mintopia/harmonic/issues/983)) ([e915ad4](https://github.com/mintopia/harmonic/commit/e915ad4bf0d16aed83632aeba7920af46dc56fc2))
* **prompts:** Route Classifier instructions come from the Prompt Library ([#903](https://github.com/mintopia/harmonic/issues/903)) ([e5f4182](https://github.com/mintopia/harmonic/commit/e5f4182894698aa8b15885b09628ab7bb06c0be7))
* **prompts:** tell agents and Critics about the Child Repos ([#1055](https://github.com/mintopia/harmonic/issues/1055)) ([6055b79](https://github.com/mintopia/harmonic/commit/6055b79dd31e13448b19dc83dd41be3af8a3ec84))
* **prompts:** two-pane prompt library with a persistent list rail ([#989](https://github.com/mintopia/harmonic/issues/989)) ([e76c9bf](https://github.com/mintopia/harmonic/commit/e76c9bf51eda621e8a68f7b351a9fb0480a78d8d))
* publish ghcr.io/mintopia/harmonic-harnesses base image on release ([#932](https://github.com/mintopia/harmonic/issues/932)) ([a3c36c7](https://github.com/mintopia/harmonic/commit/a3c36c78bfae5a28ecc99c5cf21d0232acdcdb06))
* **routing:** match [#896](https://github.com/mintopia/harmonic/issues/896) mockup: option position, Attempt inputs, routing Cost, label-won note ([4271e37](https://github.com/mintopia/harmonic/commit/4271e375a378bf0af0e407e17342d18a93874706))
* **routing:** OpenAI-compatible endpoint backend for the Route Classifier ([#894](https://github.com/mintopia/harmonic/issues/894)) ([c08e606](https://github.com/mintopia/harmonic/commit/c08e606915d6bac21be2d1552efaa4abad40bcc8))
* **routing:** Route Classifier instructions are an editable Prompt Fragment with a visible Resolved Prompt ([#893](https://github.com/mintopia/harmonic/issues/893)) ([f4dcb51](https://github.com/mintopia/harmonic/commit/f4dcb516c39877a85c09cabb726faf9b4faa5784))
* **routing:** Route Classifier routes Tickets via a Harness backend ([#892](https://github.com/mintopia/harmonic/issues/892)) ([c237f79](https://github.com/mintopia/harmonic/commit/c237f791d71b64c2bef0558f57cf209a79cbbd98))
* **routing:** Ticket page and board show the classifier's route and reason ([#896](https://github.com/mintopia/harmonic/issues/896)) ([594bbd5](https://github.com/mintopia/harmonic/commit/594bbd541f2842f4fdf574e4852c7fb9d3539d39))
* **routing:** TypeSafe decision model backend for the Route Classifier ([#895](https://github.com/mintopia/harmonic/issues/895)) ([6fe3961](https://github.com/mintopia/harmonic/commit/6fe3961c691e5f7d956a9a133f7b0fad09402f4a))
* run Tasks, Conversations and Critics on Antigravity ([#1065](https://github.com/mintopia/harmonic/issues/1065)) ([8dc4688](https://github.com/mintopia/harmonic/commit/8dc46884cca9723923bf8b3e7fcff2a8188bd01b))
* **settings:** [#967](https://github.com/mintopia/harmonic/issues/967) per-Workspace override fields for engine prompt text; amend ADR-0054 ([498c37c](https://github.com/mintopia/harmonic/commit/498c37c44e745b99f4617da5c62c0e742939b6ad))
* **settings:** Agent step as Routing Labels, Route Classifier with Model Options, Default agent ([#957](https://github.com/mintopia/harmonic/issues/957)) ([6266256](https://github.com/mintopia/harmonic/commit/62662564bf353120b49787445581f3846a759012))
* **settings:** Archive & Export lifecycle strip, Deliver table and delivery ledger ([#961](https://github.com/mintopia/harmonic/issues/961)) ([522eb56](https://github.com/mintopia/harmonic/commit/522eb56ad86b83be0bb4de2482dd04222c1afed6))
* **settings:** five tabs, step rail and resolution strip ([#955](https://github.com/mintopia/harmonic/issues/955)) ([2558967](https://github.com/mintopia/harmonic/commit/25589678c0adccf24fdda7b6171a28e39801de5d))
* **settings:** General tab Identity, Access, Chats, Files to match the mockup ([#959](https://github.com/mintopia/harmonic/issues/959)) ([9dea7a4](https://github.com/mintopia/harmonic/commit/9dea7a4731466273ec5d8f722d86c6c43ea49e18))
* **settings:** global excluded folders so the Files step shows at Global scope ([#959](https://github.com/mintopia/harmonic/issues/959)) ([ed1f408](https://github.com/mintopia/harmonic/commit/ed1f40854b77e896d98cf1707c08b481165d5413))
* **settings:** Global Workflow and Route classifier defaults ([#968](https://github.com/mintopia/harmonic/issues/968)) ([3fd6c5c](https://github.com/mintopia/harmonic/commit/3fd6c5c4b5285ab3f3121bdc6e71a4a8ac3d6f3c))
* **settings:** Integrations Code, Work, Agents and Updates steps ([#960](https://github.com/mintopia/harmonic/issues/960)) ([5b590ea](https://github.com/mintopia/harmonic/commit/5b590ea05fe2458f833b09ce21eb45e5f66492e3))
* **settings:** Prompts tab Find, Edit and Check impact steps ([#962](https://github.com/mintopia/harmonic/issues/962)) ([936e420](https://github.com/mintopia/harmonic/commit/936e420b48a7dce9de27e6de5c0d1629d1a4b923))
* **settings:** Running Tickets Workflow step matches the Main artboard ([#956](https://github.com/mintopia/harmonic/issues/956)) ([87e0997](https://github.com/mintopia/harmonic/commit/87e0997f37789b819dd08ed421827877ea234b13))
* **settings:** Where and Limits steps match the artboards ([#958](https://github.com/mintopia/harmonic/issues/958)) ([c408ff0](https://github.com/mintopia/harmonic/commit/c408ff0cc0d56714d655a19071bc8399c3626def))
* show Antigravity transcripts, Usage and Subagents ([#1066](https://github.com/mintopia/harmonic/issues/1066)) ([070f33c](https://github.com/mintopia/harmonic/commit/070f33ce5076792299dfb4fc9a80fece89954d16))
* show the full prompt a step sends in the Prompt Library ([def62b8](https://github.com/mintopia/harmonic/commit/def62b8903f1a10c7415773d6f046a60e16b5a2a))
* **step-runs:** record Attempt, Session, harness, model and usage on step runs; close orphans on boot; per-step-run archive ([99ecdc8](https://github.com/mintopia/harmonic/commit/99ecdc822fc9d378cc29669fc42652ed6f43f3a8))
* **tickets:** show changed files grouped by repo ([#1049](https://github.com/mintopia/harmonic/issues/1049)) ([89bce32](https://github.com/mintopia/harmonic/commit/89bce328fb8cc2f02528d958c3fde76a1f40a751))
* **ui:** inline divided property row for pod-run Tickets ([#936](https://github.com/mintopia/harmonic/issues/936)) ([ada5b59](https://github.com/mintopia/harmonic/commit/ada5b5909389a1ac1f3948f8bf4355d79285e042))
* **ui:** numbered step list, inline status pill and file count for pod-run Tickets ([#936](https://github.com/mintopia/harmonic/issues/936)) ([6c381ec](https://github.com/mintopia/harmonic/commit/6c381ec96c00d8b6320bdc7a310b5444cc279443))
* **ui:** show execution target, pod and step checkpoints on the Ticket page ([#936](https://github.com/mintopia/harmonic/issues/936)) ([a8afb51](https://github.com/mintopia/harmonic/commit/a8afb51c630b990cdc183e9ac61679f39a6a2c9a))
* **web:** Attempt view from step runs (Pass selector, expandable step rows, outline pending rows); remove TaskProgressBar and legacy Step types ([92f264e](https://github.com/mintopia/harmonic/commit/92f264e37fe1ed1d19376b889fd28c52dd1c70b9))
* **web:** Epic Attempt view, board/rail/timeline surfaces from step runs; remove WorkflowSteps and legacy Verification ([5891092](https://github.com/mintopia/harmonic/commit/5891092f164cb88ce2e08d4b969ff4becf6728b0))
* **web:** label Issue Workflow, drop old workflow field (ADR-0053, [#899](https://github.com/mintopia/harmonic/issues/899)) ([37c1e38](https://github.com/mintopia/harmonic/commit/37c1e3801da609b469b92353b38ffde0e940a309))
* **web:** match Prompt Library page to the signed-off mockup ([#902](https://github.com/mintopia/harmonic/issues/902)) ([c3ef7bd](https://github.com/mintopia/harmonic/commit/c3ef7bd31741b953e6ce89aa4dc90fa00ea117ba))
* **web:** offer every Harness in the workflow builder and give OpenCode a glyph ([37b9c71](https://github.com/mintopia/harmonic/commit/37b9c71d79016a44f6b3d63c940b57da063017ea))
* **web:** Prompt Library page in Settings > Prompts ([#902](https://github.com/mintopia/harmonic/issues/902)) ([f7525e2](https://github.com/mintopia/harmonic/commit/f7525e2747a1e288f5f08736afd9782a7fa8576c))
* **web:** Workflows page with YAML editing ([#908](https://github.com/mintopia/harmonic/issues/908)) ([3d20328](https://github.com/mintopia/harmonic/commit/3d20328b8b66d35cccde52df9616f313f8fb9925))
* **workflows:** a Kubernetes workflow runs its shell steps in one pod with checkpoint pushes ([#936](https://github.com/mintopia/harmonic/issues/936)) ([671e6c2](https://github.com/mintopia/harmonic/commit/671e6c2707715d9ee610f3a38ce545b608d82743))
* **workflows:** a workflow classifier can choose a Ticket's workflow ([#930](https://github.com/mintopia/harmonic/issues/930)) ([5d76452](https://github.com/mintopia/harmonic/commit/5d76452054dc08fdacd074d1501dfbdddae949ec))
* **workflows:** agent and critic steps reference Model Options by code ([#946](https://github.com/mintopia/harmonic/issues/946)) ([8d59b36](https://github.com/mintopia/harmonic/commit/8d59b36d7b80b211591c5739a172b14d17969800))
* **workflows:** agent and critic steps run a Harness in the pod over exec attach ([#937](https://github.com/mintopia/harmonic/issues/937)) ([b8558e8](https://github.com/mintopia/harmonic/commit/b8558e8d1f95f9d10087021ed10577824d110566))
* **workflows:** agent steps drive a Harness with a Library or literal prompt ([#912](https://github.com/mintopia/harmonic/issues/912)) ([2f08631](https://github.com/mintopia/harmonic/commit/2f08631d1d55539fdd07ca76a1fa4499d9a545eb))
* **workflows:** agent-turn seam, legacy resume plan, drop merge-orphan recovery ([#923](https://github.com/mintopia/harmonic/issues/923)) ([139478c](https://github.com/mintopia/harmonic/commit/139478c96998a057976e1ad0d3ed8a20fadc64bd))
* **workflows:** block builder with drag-and-drop on the same YAML ([#929](https://github.com/mintopia/harmonic/issues/929)) ([03b0c9d](https://github.com/mintopia/harmonic/commit/03b0c9d47bf2cf45bb29e52953ce3528b89318bc))
* **workflows:** bundled epic workflow and Epic workflow selection ([#950](https://github.com/mintopia/harmonic/issues/950)) ([caeceef](https://github.com/mintopia/harmonic/commit/caeceef0db922fca1f292e744c1e7b7530b56977))
* **workflows:** bundled implement and research workflows reproduce today's execution ([#921](https://github.com/mintopia/harmonic/issues/921)) ([00f72a2](https://github.com/mintopia/harmonic/commit/00f72a2af04cd2fb33477bc05ad516eaab8d8cb8))
* **workflows:** camelCase var names, in-card Workspace Save/Cancel and scope row to match [#919](https://github.com/mintopia/harmonic/issues/919) mockup ([8f2fc2b](https://github.com/mintopia/harmonic/commit/8f2fc2b86bae4716c647cde12ac2a738ad03b459))
* **workflows:** critic steps and parallel groups ([#913](https://github.com/mintopia/harmonic/issues/913)) ([17d4774](https://github.com/mintopia/harmonic/commit/17d4774a53e400470a7c55343d770fc15b8a6221))
* **workflows:** delete, mockup diagram geometry and did-you-mean hints ([#920](https://github.com/mintopia/harmonic/issues/920)) ([5ce4aff](https://github.com/mintopia/harmonic/commit/5ce4aff50ec707bd875d64848ecf74cde2d303f2))
* **workflows:** editor completes Model Option codes; builder offers a picker ([#947](https://github.com/mintopia/harmonic/issues/947)) ([5a1aad0](https://github.com/mintopia/harmonic/commit/5a1aad098a2fa4270f0d5e9a15b5615d8345e3c1))
* **workflows:** editor completes, validates and draws a live diagram ([#920](https://github.com/mintopia/harmonic/issues/920)) ([fcb8be4](https://github.com/mintopia/harmonic/commit/fcb8be4e7d56708614ea5c6d72884133ab6f2f85))
* **workflows:** editor gets Blocks/YAML/Variables tabs with the live diagram beside them ([#964](https://github.com/mintopia/harmonic/issues/964)) ([83d0f99](https://github.com/mintopia/harmonic/commit/83d0f998e436ee6f55e56f39fe38122d19e6c525))
* **workflows:** escalation Accept, Retry, Close and Pause/Resume resume workflow runs generically ([#917](https://github.com/mintopia/harmonic/issues/917)) ([3a9ad5c](https://github.com/mintopia/harmonic/commit/3a9ad5c8228705ba26b13cc3bfe2c14752d0c91a))
* **workflows:** every Ticket runs through its workflow; drop the legacy pipeline ([#923](https://github.com/mintopia/harmonic/issues/923)) ([b3e96e1](https://github.com/mintopia/harmonic/commit/b3e96e1364a2783610e1c085d351deb18e4ed75b))
* **workflows:** first boot migrates execution settings into workflows ([#922](https://github.com/mintopia/harmonic/issues/922)) ([a355907](https://github.com/mintopia/harmonic/commit/a35590781356e4c930389d8f1c7d92c813c07195))
* **workflows:** footer links to Settings > Execution and add the [#963](https://github.com/mintopia/harmonic/issues/963) implementation screenshot ([7c8c89a](https://github.com/mintopia/harmonic/commit/7c8c89a76ad961d2ae0248aa31c87820ac07f434))
* **workflows:** if: expressions, vars and secrets with a safe evaluator ([#910](https://github.com/mintopia/harmonic/issues/910)) ([9a44a21](https://github.com/mintopia/harmonic/commit/9a44a2111e431f47903064a810d74c03b7307734))
* **workflows:** merge, open-pr and artifact actions ([#915](https://github.com/mintopia/harmonic/issues/915)) ([8505234](https://github.com/mintopia/harmonic/commit/8505234bce394881c631d919909cbbd3c65a9f06))
* **workflows:** mirror pod session files live and copy out at step end for transcripts, Usage and Archive ([#938](https://github.com/mintopia/harmonic/issues/938)) ([9d76763](https://github.com/mintopia/harmonic/commit/9d7676364dbc3fbb22479f508e81c3b3cc0c7c38))
* **workflows:** mix local and Kubernetes steps in one workflow, handing over through the Ticket branch ([#943](https://github.com/mintopia/harmonic/issues/943)) ([c663b35](https://github.com/mintopia/harmonic/commit/c663b3544b55c77a7c69e1ab7fb0869ccc08b899))
* **workflows:** mount the editor on a Workflows page and match the [#920](https://github.com/mintopia/harmonic/issues/920) mockup ([#920](https://github.com/mintopia/harmonic/issues/920)) ([8feaa15](https://github.com/mintopia/harmonic/commit/8feaa159bf1b036bd1a080c8940137e3e54f2886))
* **workflows:** New from template creates an editable workflow from a bundled template ([#979](https://github.com/mintopia/harmonic/issues/979)) ([e3a5412](https://github.com/mintopia/harmonic/commit/e3a5412d7dee7701c6f06f7ea0a898a2c7d3c310))
* **workflows:** open one linked PR per changed repo ([#1056](https://github.com/mintopia/harmonic/issues/1056)) ([2134eb3](https://github.com/mintopia/harmonic/commit/2134eb3841bff5d65f159f2d23abecdeede4dcdd))
* **workflows:** override workflow vars per Workspace and per Ticket ([#919](https://github.com/mintopia/harmonic/issues/919)) ([49c46cd](https://github.com/mintopia/harmonic/commit/49c46cdfd264f8fcec48076e3244a8ad06958f67))
* **workflows:** per-Harness credential Secrets on Kubernetes targets with a settings section ([#937](https://github.com/mintopia/harmonic/issues/937)) ([81f7c30](https://github.com/mintopia/harmonic/commit/81f7c303d29ed6a7ab039a2bc1966357043f30ef))
* **workflows:** populate Assigned as chips and block delete of assigned workflows ([#963](https://github.com/mintopia/harmonic/issues/963)) ([9de64ad](https://github.com/mintopia/harmonic/commit/9de64adec3a0f69f00ce45acf01b95b9e29ab2b7))
* **workflows:** post-merge-check, close-ticket, comment and cleanup actions ([#916](https://github.com/mintopia/harmonic/issues/916)) ([5f25450](https://github.com/mintopia/harmonic/commit/5f25450a4a5e1e216044cd111cbe6af181ee98df))
* **workflows:** recover a lost pod once from the last checkpoint, then escalate ([#940](https://github.com/mintopia/harmonic/issues/940)) ([8057e60](https://github.com/mintopia/harmonic/commit/8057e603a68e7de80436513a38bf41aec6fe549a))
* **workflows:** refuse Kubernetes workflows for direct Tickets on every path ([#935](https://github.com/mintopia/harmonic/issues/935)) ([1f961cf](https://github.com/mintopia/harmonic/commit/1f961cfd5476c43b6ce2677025c2ea4ce32d65c3))
* **workflows:** report files changed in the pod checkpoint ([#936](https://github.com/mintopia/harmonic/issues/936)) ([4971e9f](https://github.com/mintopia/harmonic/commit/4971e9f3cc0dc9bc3e0cead67294e0a1040a4d99))
* **workflows:** retry inside a bounded attempts: block and escalate when exhausted ([#911](https://github.com/mintopia/harmonic/issues/911)) ([99aa8bf](https://github.com/mintopia/harmonic/commit/99aa8bfb90ae49d882bfe22b8e6b5b97d11628e8))
* **workflows:** reuse the warm Session on Retry and name next step and cleanup count in the escalation panel ([#917](https://github.com/mintopia/harmonic/issues/917)) ([30169db](https://github.com/mintopia/harmonic/commit/30169db94b985eb404c837d849d54ada4a433cef))
* **workflows:** run an operator-chosen workflow's run: and command steps on a Ticket ([#909](https://github.com/mintopia/harmonic/issues/909)) ([90d4e0a](https://github.com/mintopia/harmonic/commit/90d4e0ad75fd2204e58c6fb11f43be19e94fa299))
* **workflows:** runs_on and image keys with save-time target refusals ([#935](https://github.com/mintopia/harmonic/issues/935)) ([a3ed869](https://github.com/mintopia/harmonic/commit/a3ed8699e08a1f492959a78c9ae8130be762a725))
* **workflows:** seed editable copies of bundled workflows on boot; bundled entries leave the library ([#978](https://github.com/mintopia/harmonic/issues/978)) ([3acdcc4](https://github.com/mintopia/harmonic/commit/3acdcc44292cfbbae3be89cfbb6bda0a6e859cf3))
* **workflows:** step-level runs_on starts a fresh pod per step ([#942](https://github.com/mintopia/harmonic/issues/942)) ([758b716](https://github.com/mintopia/harmonic/commit/758b7160d2c9780587e6638c82b1b678798b6431))
* **workflows:** TurnDriver.runAgentTurn replaces Ticket drive orchestration ([#923](https://github.com/mintopia/harmonic/issues/923)) ([e7ba541](https://github.com/mintopia/harmonic/commit/e7ba5413ca9c2433ecab560e56e0ebbc691ae500))
* **workflows:** uses: rebase rebases the Ticket branch with a conflict outcome ([#914](https://github.com/mintopia/harmonic/issues/914)) ([458da29](https://github.com/mintopia/harmonic/commit/458da295f2421fa0b0e95451b68b01fa0338bf9b))
* **workflows:** Workflow Labels and Workspace/global defaults assign workflows ([#918](https://github.com/mintopia/harmonic/issues/918)) ([0e93f0a](https://github.com/mintopia/harmonic/commit/0e93f0aab4941fc7ddab19e66ad2b7d2fe0349e1))
* **workflows:** workflow library API with validation, versioning, import and export ([#907](https://github.com/mintopia/harmonic/issues/907)) ([5aaa25f](https://github.com/mintopia/harmonic/commit/5aaa25f2d7826677b13eebbdc75e559c165003b6))
* **workspaces:** find Child Repos and switch them on or off ([#1047](https://github.com/mintopia/harmonic/issues/1047)) ([fb6fd41](https://github.com/mintopia/harmonic/commit/fb6fd41678ff553bd34f9c2203685a88e50baf95))


### Bug Fixes

* **a11y:** axe colour-contrast and unnamed read-only prompt textbox ([#973](https://github.com/mintopia/harmonic/issues/973)) ([0f4b958](https://github.com/mintopia/harmonic/commit/0f4b958a341e5fbcd4efb52803203323f3c02f4c))
* **attempt:** show whole-Attempt transcript for pre-step-run Attempts; label first export 'Export' ([d5956dc](https://github.com/mintopia/harmonic/commit/d5956dc13cf3fd79ae303b19fcfd8ba502355d1c))
* close a local-markdown spec when its Epic integrates ([#1071](https://github.com/mintopia/harmonic/issues/1071)) ([d8b46ef](https://github.com/mintopia/harmonic/commit/d8b46ef04a9307e73888a282b0cb7cb06212f4f8))
* close tickets in a gitignored tracker folder without a commit ([#1071](https://github.com/mintopia/harmonic/issues/1071)) ([203df99](https://github.com/mintopia/harmonic/commit/203df99e942329908a69132dac8cb3a5c294a18c))
* **daemon:** stop two servers claiming the same data dir when they start together ([d8dc463](https://github.com/mintopia/harmonic/commit/d8dc463ffd5260d52388ca1fd0b465bbae2be736))
* **db:** attach workspace-less legacy tasks on schema-sync; skip them in GET /tasks ([#976](https://github.com/mintopia/harmonic/issues/976)) ([aa9020e](https://github.com/mintopia/harmonic/commit/aa9020e29c15cc8ab4fa4d220f462977d90a4c46))
* **db:** backfill is per-row and constraint-safe; amend ADR-0004 for working_dir attach ([#976](https://github.com/mintopia/harmonic/issues/976)) ([336fe4e](https://github.com/mintopia/harmonic/commit/336fe4ed56b4bcaff863313adf4c60634a188ef4))
* **diff:** never emit empty changed-file names (renames, binary files, quoted paths) ([a0b5d5a](https://github.com/mintopia/harmonic/commit/a0b5d5a7115c987ad9cd1d4f7bfe0cf0a911adad))
* direct Tickets expose Accept candidate; drop dead guardrail stepType path ([9c8b0d0](https://github.com/mintopia/harmonic/commit/9c8b0d008f79cc15cd499c9d7420c2cdae27c9df))
* **epics:** cut and assign integration branch for human-only ready members so Run now works ([0544216](https://github.com/mintopia/harmonic/commit/0544216ce632ee00024ad763046a181e61f13e94))
* **execution:** close data-loss and crash gaps in multi-repo worktree cleanup ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([1ee2785](https://github.com/mintopia/harmonic/commit/1ee2785b4e39a7e5c9c0ffc41d1900d7265e7757))
* **execution:** keep a Child Repo candidate across a pause ([#1048](https://github.com/mintopia/harmonic/issues/1048)) ([5e5179a](https://github.com/mintopia/harmonic/commit/5e5179ad789e4cfbf6b1e86dbcc563abfe5a59c3))
* **execution:** keep Child Repo worktrees git cannot read or an operator locked ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([b59ae6e](https://github.com/mintopia/harmonic/commit/b59ae6edcd5bebc31a72fde7666353a7f904aa3e))
* **execution:** keep detached commits and operator-locked worktrees on cleanup ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([302e2ba](https://github.com/mintopia/harmonic/commit/302e2ba3f627e9e1e880a417dbd5fa73c1d73c34))
* **execution:** keep every repo in an Epic's diff after an interrupted publish ([#1057](https://github.com/mintopia/harmonic/issues/1057)) ([ab18eca](https://github.com/mintopia/harmonic/commit/ab18eca3a972a02510ad3e72fd864199e3551b4a))
* **execution:** keep multi-repo merge reruns accurate ([#1053](https://github.com/mintopia/harmonic/issues/1053)) ([68bfd40](https://github.com/mintopia/harmonic/commit/68bfd4051008b9c62c674f8435b08269b7f35e68))
* **execution:** local row shows running over Host Ceiling with mockup note; drop narrating doc comment ([#941](https://github.com/mintopia/harmonic/issues/941)) ([f1ef2af](https://github.com/mintopia/harmonic/commit/f1ef2af0ad773d30b80d309702edf589436a8548))
* **execution:** match the [#941](https://github.com/mintopia/harmonic/issues/941) mockup and drop per-target ticket rescans ([#941](https://github.com/mintopia/harmonic/issues/941)) ([67f59bf](https://github.com/mintopia/harmonic/commit/67f59bf57caa7b2bdd2b93bc5132d4eaa3b7bffd))
* **execution:** never adopt or half-publish an Epic's branch on origin ([#1072](https://github.com/mintopia/harmonic/issues/1072)) ([d55da8d](https://github.com/mintopia/harmonic/commit/d55da8da420c913e039c4245f6e00a0334cb3730))
* **execution:** never let worktree cleanup reach live clones through symlinks ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([bc7fd73](https://github.com/mintopia/harmonic/commit/bc7fd73b4913751b9686018328001ff6be4b2da3))
* **execution:** never overwrite a Child Repo checkpoint after a missed sync ([#1058](https://github.com/mintopia/harmonic/issues/1058)) ([1cfe37b](https://github.com/mintopia/harmonic/commit/1cfe37b44be3720a394c3f5cb9bcac09fa588989))
* **execution:** never undo an operator's staged revert on a merge rerun ([#1053](https://github.com/mintopia/harmonic/issues/1053)) ([91ce45d](https://github.com/mintopia/harmonic/commit/91ce45d8ff5e6b695825d4b61842dab491b78ef7))
* **execution:** publish an Epic's branch so Kubernetes Members can fetch it ([#1072](https://github.com/mintopia/harmonic/issues/1072)) ([a18e10f](https://github.com/mintopia/harmonic/commit/a18e10ff24a57fe58821e69c585410957e235a8d))
* **execution:** report an unreadable checkout index on a merge rerun ([#1053](https://github.com/mintopia/harmonic/issues/1053)) ([e0666bf](https://github.com/mintopia/harmonic/commit/e0666bfa155b1c3785d47ee161a894c8a2a9af41))
* **execution:** stop an integrated Epic re-cutting its branches while finished Members stay open ([#1062](https://github.com/mintopia/harmonic/issues/1062)) ([003c316](https://github.com/mintopia/harmonic/commit/003c3167e40d39cd075108294cd52a84463fb2e5))
* **execution:** stop the symlink guard on unreadable paths and correct cleanup docs ([#1050](https://github.com/mintopia/harmonic/issues/1050)) ([db8ca78](https://github.com/mintopia/harmonic/commit/db8ca78fea48f198db546fcf1eae0718d20ad5dc))
* fail the turn when Antigravity reports an error as a reply ([#1068](https://github.com/mintopia/harmonic/issues/1068)) ([9edccff](https://github.com/mintopia/harmonic/commit/9edccff1416aed6da9eeae6c981612e3febfeffe))
* **files:** keep early edits and Child Repos when the file watcher starts ([#1060](https://github.com/mintopia/harmonic/issues/1060)) ([08c3f0d](https://github.com/mintopia/harmonic/commit/08c3f0dde78e12dc34178aff9f6650b69511f826))
* **files:** keep one unreadable repo from hiding every other repo's git status ([#1060](https://github.com/mintopia/harmonic/issues/1060)) ([c9cad5a](https://github.com/mintopia/harmonic/commit/c9cad5aff6661d4aade911db40be88d025cb8aed))
* **git:** retire the branch even when the worktree is already gone ([bd234ed](https://github.com/mintopia/harmonic/commit/bd234ed8e2ee2b531e697d457e79bd7735decc38))
* give the Epic workflow critic the Epic spec to judge against ([6c02394](https://github.com/mintopia/harmonic/commit/6c023944cfee9d215cb7fd429b9b117207211526))
* hold Epic integration while its refresh conflict is being resolved ([#1073](https://github.com/mintopia/harmonic/issues/1073)) ([d159337](https://github.com/mintopia/harmonic/commit/d15933756b18c05e2ada1e8a8c7c33c37c4c6fab))
* join Antigravity Subagents to their exact call, and yield at turn end ([#1066](https://github.com/mintopia/harmonic/issues/1066)) ([9b93cc1](https://github.com/mintopia/harmonic/commit/9b93cc19abb9a6c805808d0af4836fba54aab5a5))
* keep Subagent only refusals out of the boot-time config parse ([#1067](https://github.com/mintopia/harmonic/issues/1067)) ([4d80a9d](https://github.com/mintopia/harmonic/commit/4d80a9dba22ed86a5c8fe44d5a112225a69112b5))
* let escalation and pause win over an Antigravity error ([#1068](https://github.com/mintopia/harmonic/issues/1068)) ([fca1a4c](https://github.com/mintopia/harmonic/commit/fca1a4cab96f23d43a23961aa8f4e69c6031ca4e))
* load a step's engine parts once per kind and refresh the Epic golden ([333dbd5](https://github.com/mintopia/harmonic/commit/333dbd566b68ff0708367d6378a53b29662e193a))
* log unreadable Antigravity descriptors and walk Subagents level by level ([#1066](https://github.com/mintopia/harmonic/issues/1066)) ([8817f99](https://github.com/mintopia/harmonic/commit/8817f99a80462c5c30ba1887b2771c6f60bb581e))
* make the full test suite pass on macOS; hide empty Model Option overrides ([4b99335](https://github.com/mintopia/harmonic/commit/4b99335b88f0341fd946f90480cb636c2e5cf6bf))
* **merge:** restore interruptedAttempt docstring, report remote push failure as stale-base ([#939](https://github.com/mintopia/harmonic/issues/939)) ([1be467a](https://github.com/mintopia/harmonic/commit/1be467af2bb6ef34f0f6c15ee2a0e6df409a1084))
* **migration:** describe Workspace Epic workflows as Migrated Epic (&lt;Workspace&gt;) ([#951](https://github.com/mintopia/harmonic/issues/951)) ([b81e120](https://github.com/mintopia/harmonic/commit/b81e120a152df3afe5e8bf42d4c2e4e5a2079476))
* **model-options:** sync drizzle snapshot, rename shadow test, add override panel to route-classifier mockup ([#945](https://github.com/mintopia/harmonic/issues/945)) ([a50fa0a](https://github.com/mintopia/harmonic/commit/a50fa0a91b41216fbe3e5f196e5240ff95c59aaa))
* name Harnesses in workflow autocomplete and agent step summaries ([#1064](https://github.com/mintopia/harmonic/issues/1064)) ([27db792](https://github.com/mintopia/harmonic/commit/27db792a33a86a0295c115eee61f2106a6a58859))
* **prompts:** count a running Ticket only under its pinned workflow ([#962](https://github.com/mintopia/harmonic/issues/962)) ([ad3c3a9](https://github.com/mintopia/harmonic/commit/ad3c3a92b9e934513083ae76ecabc6e02fe41a35))
* **prompts:** Epic fix cards tell operators to duplicate as &lt;code&gt;-edited ([8e02d1e](https://github.com/mintopia/harmonic/commit/8e02d1eb53ea65c286201d642927770f1b4ec7fa))
* **prompts:** keep codeChip's doc on codeChip and name the stacked-panel query ([#989](https://github.com/mintopia/harmonic/issues/989)) ([1a348ad](https://github.com/mintopia/harmonic/commit/1a348ad971383f79237e282e6fff2cf0c32b6752))
* **prompts:** keep the save-blocked hint visible in As sent and label the editor panel ([#987](https://github.com/mintopia/harmonic/issues/987)) ([3a4b32d](https://github.com/mintopia/harmonic/commit/3a4b32d14fe84bea251952b98e1cb4d74985c874))
* **prompts:** running chip uses running tokens and counts include chains ([#962](https://github.com/mintopia/harmonic/issues/962)) ([074f5b0](https://github.com/mintopia/harmonic/commit/074f5b0444d84317f459a1eb2bb3ba494c59b356))
* **prompts:** serve Library prompts to every critic and keep Settings edits in step with the Library ([#905](https://github.com/mintopia/harmonic/issues/905)) ([b0d55cd](https://github.com/mintopia/harmonic/commit/b0d55cd75648736eca0d400d8089cd07bd6943e9))
* **prompts:** show selfHeal and operatorMessage as Library entries in the Prompts tab ([#904](https://github.com/mintopia/harmonic/issues/904)) ([d196989](https://github.com/mintopia/harmonic/commit/d1969897042d6489b80819c0f168aadcd5d7e54a))
* **routing:** OpenAI-compatible and TypeSafe classifier backends send the resolved fragment prompt ([#893](https://github.com/mintopia/harmonic/issues/893)) ([e15cb16](https://github.com/mintopia/harmonic/commit/e15cb167b88e7e3b2ae1cde56dae6bd3a46e68d5))
* **routing:** show the routing cost line on the Attempt and cover remaining [#892](https://github.com/mintopia/harmonic/issues/892) criteria ([bff6b1b](https://github.com/mintopia/harmonic/commit/bff6b1bdf4099220f95ff172d7e0c95fb183278f))
* **settings:** [#967](https://github.com/mintopia/harmonic/issues/967) provide PromptsFlow on Workspace settings so the Prompts tab renders ([1d03826](https://github.com/mintopia/harmonic/commit/1d0382626af9d8d361ff8bccd6c154ec79d3415a))
* **settings:** [#967](https://github.com/mintopia/harmonic/issues/967) render the prompt library steps on the Workspace Prompts tab; re-take ws-prompts-find 1440 light ([ba569f8](https://github.com/mintopia/harmonic/commit/ba569f8829ec506fb81d1a2b3dff20d23eb0fc50))
* **settings:** [#967](https://github.com/mintopia/harmonic/issues/967) workspace prompts layout test expects the overrides step ([e7d7df7](https://github.com/mintopia/harmonic/commit/e7d7df772be1e2371aedda8f8fa176bb142afa3e))
* **settings:** [#970](https://github.com/mintopia/harmonic/issues/970) Agent Messages inline row; recompose full pair-Limits screenshot ([1c3bbb3](https://github.com/mintopia/harmonic/commit/1c3bbb3f3a95eafd9926929b44d321c1d2d7bfc0))
* **settings:** [#970](https://github.com/mintopia/harmonic/issues/970) Limits toggles read On/Off, values show units, budget is one row ([47b2d3a](https://github.com/mintopia/harmonic/commit/47b2d3a160f23b4705ba8c8e1301ff9956d7376b))
* **settings:** Add target sits beside the Execution Targets title; refresh [#958](https://github.com/mintopia/harmonic/issues/958) screenshots ([fa25abd](https://github.com/mintopia/harmonic/commit/fa25abddefefffb61ce8fe434aa2065c36161bc9))
* **settings:** built-in Execution Target note spans the empty Actions column ([2e6ec24](https://github.com/mintopia/harmonic/commit/2e6ec24a95360c30f3b0d7db0c410a6f72ab9fe7))
* **settings:** Code, Agents and Updates cards drop the heading the step already shows ([#960](https://github.com/mintopia/harmonic/issues/960)) ([0b1a63d](https://github.com/mintopia/harmonic/commit/0b1a63d49049019c9445b68b7379a6ff0c05d927))
* **settings:** harness table is the only list; editor opens on Edit ([#960](https://github.com/mintopia/harmonic/issues/960)) ([a3a15ce](https://github.com/mintopia/harmonic/commit/a3a15cee231e0061556fa0c3386b1b9282d4a9ee))
* **settings:** match Epic workflow select width to the [#928](https://github.com/mintopia/harmonic/issues/928) mockup and add comparison screenshots ([#950](https://github.com/mintopia/harmonic/issues/950)) ([0c17931](https://github.com/mintopia/harmonic/commit/0c17931eff4253a934811e3603ff79b3b926f2b9))
* **settings:** match the Main artboard header, step heading and footer ([#955](https://github.com/mintopia/harmonic/issues/955)) ([6521672](https://github.com/mintopia/harmonic/commit/652167295c1da9ad52ace7086f0db70dd9b7a100))
* **settings:** triage Source waits for detection, Token reads as text, errored harness editor stays open ([#960](https://github.com/mintopia/harmonic/issues/960)) ([4c93335](https://github.com/mintopia/harmonic/commit/4c9333547a8abba99feff0037a9febfbca8861b0))
* **settings:** validate global excluded folders as canonical paths ([#959](https://github.com/mintopia/harmonic/issues/959)) ([174009c](https://github.com/mintopia/harmonic/commit/174009c2534221c8f581e80a655f839d9ddef033))
* **settings:** Where and Limits copy matches the artboards ([#958](https://github.com/mintopia/harmonic/issues/958)) ([3e858f5](https://github.com/mintopia/harmonic/commit/3e858f5bd426e5a21ddd3de212a83e5811c3b8d5))
* **stats:** build command/critic verdicts from workflow step runs ([d48284f](https://github.com/mintopia/harmonic/commit/d48284ff2cf59d48661c88149f4a1e4aba95e71f))
* **ticket:** refetch Attempt list on step_run_changed so a starting run streams without reload ([3bf89d9](https://github.com/mintopia/harmonic/commit/3bf89d9ba5c314c9f48a236117c3a2f7da3ca2e3))
* **ticket:** show the live transcript while Implementation runs; distill the Task page ([7ca1c03](https://github.com/mintopia/harmonic/commit/7ca1c03fefe087862e2bd80f657160b109ee536b))
* **tickets:** refresh a resumed Attempt's repo diffs when it settles again ([#1049](https://github.com/mintopia/harmonic/issues/1049)) ([aff73e9](https://github.com/mintopia/harmonic/commit/aff73e9483bc602cf8f5b2b6d7192cf55c8a2e35))
* **tracker:** [#975](https://github.com/mintopia/harmonic/issues/975) report an outdated gh CLI as an actionable 409 instead of a 500 ([ea69f42](https://github.com/mintopia/harmonic/commit/ea69f421558537814dc93b7fd81b91239046c4bd))
* **ui:** only offer Epic/Ticket escalation actions the server will act on ([c93d715](https://github.com/mintopia/harmonic/commit/c93d715757d310946f577f315042ddbea5d661b0))
* **ui:** read the checkpoint unchanged flag the engine writes ([#936](https://github.com/mintopia/harmonic/issues/936)) ([621f4a1](https://github.com/mintopia/harmonic/commit/621f4a1c72c50fd5bab94721e5ed757487d27399))
* **upgrade:** do not let npm's audit call stall an upgrade ([2cfe385](https://github.com/mintopia/harmonic/commit/2cfe385d48eea9e549c634135a592662cc1b9de6))
* **usage:** record canonical step-run usage; normalise legacy/malformed rows on read ([cb0c556](https://github.com/mintopia/harmonic/commit/cb0c5561ef60aa58b9e21a4a809c7781152a8384))
* **watcher:** adopt new directories reported without a filename ([0291ac3](https://github.com/mintopia/harmonic/commit/0291ac345bf26087fd0f934fff14c7769fae43ef))
* **watcher:** release a removed directory on its own null-filename event ([f7e8453](https://github.com/mintopia/harmonic/commit/f7e8453731f1e684a34ac9a791cb567305b43e94))
* **web:** Execution Targets table uses the [#941](https://github.com/mintopia/harmonic/issues/941) mockup columns (Target, Running, Waiting, Note) ([#941](https://github.com/mintopia/harmonic/issues/941)) ([11f26e2](https://github.com/mintopia/harmonic/commit/11f26e27dca3e8eb030638d358e75c8d15d54f40))
* **web:** name Harnesses in every picker, inherited value and message ([87580d7](https://github.com/mintopia/harmonic/commit/87580d7426c266e6ddd4d938f2c77687af19b192))
* **web:** neutral interrupted state, h/d durations, collapsed scoped prompt disclosure, tighter rows, no duplicate no-attempt block, drop pending word ([7b5d201](https://github.com/mintopia/harmonic/commit/7b5d201cbd5e8ee221734cfbb34635c575a68e8b))
* **web:** refresh the open diff after a git action on the Files page ([#1062](https://github.com/mintopia/harmonic/issues/1062)) ([fbca54e](https://github.com/mintopia/harmonic/commit/fbca54ee9f9be9be2a49118a0ff79111a6ed295a))
* **web:** scope token tooltips and disclosure chevrons to their own Tailwind group ([16bf0cc](https://github.com/mintopia/harmonic/commit/16bf0cce77d2826f9f8264b7822cd0fd7165096f))
* **workflows:** accumulate classifier routing spend across Retries; dedupe record constant ([#930](https://github.com/mintopia/harmonic/issues/930)) ([f9c5583](https://github.com/mintopia/harmonic/commit/f9c5583cf2c992dc462a974349c120258d27d128))
* **workflows:** bind the pod Session and step log when the live mirror attaches, not at step end ([#938](https://github.com/mintopia/harmonic/issues/938)) ([14514e1](https://github.com/mintopia/harmonic/commit/14514e17c3336139dc66f8f74f710c3823148b1d))
* **workflows:** builder full-width above the YAML to match the [#929](https://github.com/mintopia/harmonic/issues/929) mockup; e2e no longer writes into docs ([55dc761](https://github.com/mintopia/harmonic/commit/55dc7618dea93ddb4b0acc79eca99f256689fec0))
* **workflows:** check mixed workflows on Workspace and default-workflow routes, refuse split parallel groups ([#943](https://github.com/mintopia/harmonic/issues/943)) ([d902d89](https://github.com/mintopia/harmonic/commit/d902d89af4f62a8bda65cd5139775dcb8f294477))
* **workflows:** close orphaned step runs without an outcome so crash resume stays in the same Pass ([53a87e6](https://github.com/mintopia/harmonic/commit/53a87e63b3fb377bcd6ce562852a1367441fb8c7))
* **workflows:** diagram at natural size, critic prompt line, mockup completion order ([#920](https://github.com/mintopia/harmonic/issues/920)) ([c03b16a](https://github.com/mintopia/harmonic/commit/c03b16a96f8406e4be81bec05c86da2136388a86))
* **workflows:** discard a version file orphaned by a failed save and tidy a comment ([#907](https://github.com/mintopia/harmonic/issues/907)) ([f08a983](https://github.com/mintopia/harmonic/commit/f08a983860747d70920dfaed94c86829b988c64c))
* **workflows:** drop dead editor exports and async layout wrapper, render error chips, refresh [#920](https://github.com/mintopia/harmonic/issues/920) screenshots ([6df1210](https://github.com/mintopia/harmonic/commit/6df1210f831f67d2f9888392d6180f7760a1e6f7))
* **workflows:** drop template wrapper and restating docblocks, restore formatting, add screenshot ([#979](https://github.com/mintopia/harmonic/issues/979)) ([a62643e](https://github.com/mintopia/harmonic/commit/a62643e62a7b34a379b7668ec6ccd65dea5772a9))
* **workflows:** Epic workflow line in header card, real bundled default shown, unconditional epic critic ([#950](https://github.com/mintopia/harmonic/issues/950)) ([5badb50](https://github.com/mintopia/harmonic/commit/5badb502881f69f309089f1fd996ad73dd2eca64))
* **workflows:** error list, schema/server source tags and red line numbers in the editor ([#920](https://github.com/mintopia/harmonic/issues/920)) ([3eb5b4b](https://github.com/mintopia/harmonic/commit/3eb5b4b23ceb0b69bb879b5f161e07206c7085d2))
* **workflows:** guardrail supervisor treats a Stepless turn as the agent step ([#923](https://github.com/mintopia/harmonic/issues/923)) ([db16833](https://github.com/mintopia/harmonic/commit/db1683313df5e0a68dce122a3dabfac699069ae0))
* **workflows:** library intro fills its column; add [#965](https://github.com/mintopia/harmonic/issues/965) verification screenshots ([a128ff7](https://github.com/mintopia/harmonic/commit/a128ff72b0f867dcdd9d5d5bd011bb54c2aaa582))
* **workflows:** lock the builder on bundled workflows, self-contained e2e specs, [#929](https://github.com/mintopia/harmonic/issues/929) implementation screenshot ([164478c](https://github.com/mintopia/harmonic/commit/164478c1356acf5459ef3904b304649240810989))
* **workflows:** mask the pod pass and tidy the pod step dispatch ([#936](https://github.com/mintopia/harmonic/issues/936)) ([896778a](https://github.com/mintopia/harmonic/commit/896778a4969d2a6db5161d9a14c5f47cde77d08f))
* **workflows:** match [#920](https://github.com/mintopia/harmonic/issues/920) mockup in diagram labels, clipping and did-you-mean hint; refresh screenshots ([bef3474](https://github.com/mintopia/harmonic/commit/bef34745d4b4c3bfe92cac931c7658641dbdd7a0))
* **workflows:** match the Editor.dc.html header, segmented tabs, sync status and Variables table ([#964](https://github.com/mintopia/harmonic/issues/964)) ([de399dc](https://github.com/mintopia/harmonic/commit/de399dcfd33e5f69a2ba96aa6c9d467535b7583b))
* **workflows:** name the bundled attempts var maxAttempts per [#919](https://github.com/mintopia/harmonic/issues/919) camelCase convention ([#921](https://github.com/mintopia/harmonic/issues/921)) ([31ea6b3](https://github.com/mintopia/harmonic/commit/31ea6b39450e5e016472ab746753eda99b4e214e))
* **workflows:** never discard a Ticket-pinned version at boot and serialise saves ([#907](https://github.com/mintopia/harmonic/issues/907)) ([0b0fcc1](https://github.com/mintopia/harmonic/commit/0b0fcc174de2bab11b96bd6060d2156bf0c15354))
* **workflows:** popup footer says Model Options for option codes; [#947](https://github.com/mintopia/harmonic/issues/947) mockup and implementation screenshots ([2301990](https://github.com/mintopia/harmonic/commit/23019907289712ed4175abb3a5b064954f1e6276))
* **workflows:** re-sync the workflow pod after a step-level pod checkpoints ([#942](https://github.com/mintopia/harmonic/issues/942)) ([dc3ec43](https://github.com/mintopia/harmonic/commit/dc3ec43905ca04388933fcb34fa541c935508d15))
* **workflows:** refuse to delete the implicit fallback workflows implement, research and epic ([#978](https://github.com/mintopia/harmonic/issues/978)) ([07dae05](https://github.com/mintopia/harmonic/commit/07dae050de54df195c211ce5d29cf0c35636d078))
* **workflows:** resume the attempts: counter from recorded runs, unique Attempt group keys, drop narrating comments ([#911](https://github.com/mintopia/harmonic/issues/911)) ([6abdf6c](https://github.com/mintopia/harmonic/commit/6abdf6cddda6e95b41d63443a14f2663db10cdb4))
* **workflows:** scale the diagram SVG to its card so the Escalation node is not clipped ([#964](https://github.com/mintopia/harmonic/issues/964)) ([0c5f30b](https://github.com/mintopia/harmonic/commit/0c5f30b244c3f4bba0ce6f80254959fea1463e58))
* **workflows:** share the bundled Epic workflow name with the settings UI and retake settings screenshots ([#950](https://github.com/mintopia/harmonic/issues/950)) ([f9a57da](https://github.com/mintopia/harmonic/commit/f9a57dab4225802669bd767117368a4c1c4359bc))
* **workflows:** show parallel-group if: in the diagram and test real bundled workflows ([#920](https://github.com/mintopia/harmonic/issues/920)) ([e5aa628](https://github.com/mintopia/harmonic/commit/e5aa6288ed3c388d309a3b1498f3a602adb9480d))
* **workflows:** style the completion popup and disabled Save to the Paper mockup ([#920](https://github.com/mintopia/harmonic/issues/920)) ([826117d](https://github.com/mintopia/harmonic/commit/826117d2bef0e57dcbabcbc388525c4c8b619acf))
* **workflows:** unique step row keys after a re-run, correct the workflows option comment, add Ticket page screenshot ([#909](https://github.com/mintopia/harmonic/issues/909)) ([60959f5](https://github.com/mintopia/harmonic/commit/60959f533fc32313926f9f75e8ca54c741b51906))
* **worktrees:** keep a worktree that holds a clone with unsaved work ([8791497](https://github.com/mintopia/harmonic/commit/87914979527c63a53bd22f7a5f35fa1572b01e90))
* **worktrees:** let an Epic run again when its worktree holds unsaved clones ([597417f](https://github.com/mintopia/harmonic/commit/597417ff63db995747b5bec24a8f019faa3b019d))

## [2.27.1](https://github.com/mintopia/harmonic/compare/v2.27.0...v2.27.1) (2026-11-27)


### Bug Fixes

* critic reply on missing verdict; 2.x-only self-upgrade; DB lock wait ([e77eade](https://github.com/mintopia/harmonic/commit/e77eade5d19495b6e41d3f5e636e7cb3b082da2e))
* **critic:** quote the reply when a critic returns no JSON verdict ([d58bdae](https://github.com/mintopia/harmonic/commit/d58bdae00c069c5bbb867858e3e8535fc3c97644)), closes [#1040](https://github.com/mintopia/harmonic/issues/1040)
* **db:** wait up to 250 ms for a held lock instead of failing SQLITE_BUSY ([1b507b4](https://github.com/mintopia/harmonic/commit/1b507b475751873c865013006c1484c27510577c))
* **upgrade:** only offer updates within the running major version ([1e65f6d](https://github.com/mintopia/harmonic/commit/1e65f6dc6d37a413eb18260c142a6762527c8578))

## [2.27.0](https://github.com/mintopia/harmonic/compare/v2.26.1...v2.27.0) (2026-10-10)


### Features

* **epics:** hold an Epic's Members while its blocked-by links are unsatisfied ([76de8dd](https://github.com/mintopia/harmonic/commit/76de8dd926cbefa7f4dcc6bb2cea1faa02785223))
* **web:** show Epic Hold blockers as chips on the Board ([8b0132c](https://github.com/mintopia/harmonic/commit/8b0132c99ee636eeac3bed56a7957970f06f8b30))


### Bug Fixes

* **board:** explain a cyclic Epic Hold blocker chip with a tooltip ([6c60df3](https://github.com/mintopia/harmonic/commit/6c60df334b08ad2e00ef1a3bf4eac75d81c4f581))
* **epics:** cache the Epic Hold index and stale checks, notify spine-held Members, tidy comments ([fbf7a6a](https://github.com/mintopia/harmonic/commit/fbf7a6a0a01bf40df0860392c50ae6d8bdec55a6))
* **epics:** log in-flight and backing-off refreshes at debug and report removal failures ([2660f64](https://github.com/mintopia/harmonic/commit/2660f64abc5b4884cd15b77af64bfcf49e9b70a7))
* **epics:** reclaim orphaned epic-refresh worktrees, back off failed refreshes, and stop polls failing in-flight turns ([c7fdd99](https://github.com/mintopia/harmonic/commit/c7fdd99cc57cd07666c367fc2c50c23af037c6ac))
* **execution:** sweep orphaned epic-refresh worktrees at boot ([c11ba1e](https://github.com/mintopia/harmonic/commit/c11ba1e94e4170f956364b680d654fc6be78f5d5))
* **watcher:** track new-directory walks in an InFlight and fold queue cleanup into the chain ([ad18a84](https://github.com/mintopia/harmonic/commit/ad18a84c1a899962c575546c773b5d539ec14732))
* **watcher:** watch a Workspace only while its Files page is open ([9bdcebe](https://github.com/mintopia/harmonic/commit/9bdcebe0b0e18e633becbb68a6cdcaab45d29457))
* **watcher:** watch directories only instead of every file ([#880](https://github.com/mintopia/harmonic/issues/880)) ([1183f81](https://github.com/mintopia/harmonic/commit/1183f81f3ed1bd2cbdc922f3c44961cd35776d55))
* **web:** move the escalated action bar into the Ticket main column to match the mockup ([41fe2e2](https://github.com/mintopia/harmonic/commit/41fe2e20891a175da1a23ea1eb0d62419c361637))

## [2.26.1](https://github.com/mintopia/harmonic/compare/v2.26.0...v2.26.1) (2026-10-09)


### Bug Fixes

* **acp:** bound the ACP handshake so a hung agent start fails the Run ([22019a5](https://github.com/mintopia/harmonic/commit/22019a58676bf7a6a27e9ada2f82476afaf438ec))
* **auth:** accept X-Forwarded-Host in the Origin check, decay login back-off, create env files 0600 ([3d614bf](https://github.com/mintopia/harmonic/commit/3d614bf9b18bbfeebb6e96c0616c1e03ac5119de))
* **auth:** also block export/download for Attempt and read keys ([5e74587](https://github.com/mintopia/harmonic/commit/5e745878ffec6628b2919250195c7655b5eba6e4))
* **auth:** async scrypt and global login back-off ([#860](https://github.com/mintopia/harmonic/issues/860)) ([f4d492d](https://github.com/mintopia/harmonic/commit/f4d492dc99a9d6cdc4d3ab133c556064e20b4fc6))
* **auth:** block extend-guardrail and export for Attempt and read keys ([9255678](https://github.com/mintopia/harmonic/commit/9255678f66109777cdf234b8e467cd94739302f6))
* **auth:** reject concurrent logins during back-off with 429 ([#860](https://github.com/mintopia/harmonic/issues/860)) ([623d996](https://github.com/mintopia/harmonic/commit/623d996e02d9945fe02fea8a4abbf8c93b27204f))
* **auth:** reject cookie-authenticated requests whose Origin host differs from Host ([950001a](https://github.com/mintopia/harmonic/commit/950001a44735cad4fba73ef211d06c784bca4e4c))
* **bus:** cancel pending replay-buffer clear when an escalated Attempt resumes ([10ca423](https://github.com/mintopia/harmonic/commit/10ca4232ab62d1916eb22efa5278b6ddfa887ed6))
* **bus:** free live-log replay buffers shortly after an Attempt ends ([7bc48b4](https://github.com/mintopia/harmonic/commit/7bc48b48ecbd46eadf0e0928223c678e0fa27884)), closes [#858](https://github.com/mintopia/harmonic/issues/858)
* **epic:** raise the Epic operation timeout above two resolution turns ([b596336](https://github.com/mintopia/harmonic/commit/b5963367cb9c807ec40e4400d8fc8daf668f09c1))
* **execution:** detect no-op runs by commits ahead of base, not HEAD != base tip ([e66a5c3](https://github.com/mintopia/harmonic/commit/e66a5c328198c19fd2ae5a943a64ccbcc40a9e64))
* **fs:** destroy the file stream when a /api/fs/raw client aborts ([f7b8f93](https://github.com/mintopia/harmonic/commit/f7b8f93d8ab8663fe860482d5c4f27966b890f51))
* **git:** repair checkoutPathsFromRev doc comment after dead-code removal ([996f598](https://github.com/mintopia/harmonic/commit/996f5983864bf03f0888e85bc3567fd6452b6b5e))
* **mirror:** a tracker poll no longer flips a paused Task to done ([d924d26](https://github.com/mintopia/harmonic/commit/d924d267adb05e435b66921d9132706403c96385))
* **runner:** log and escalate an Attempt when the background agent loop crashes ([a995eb3](https://github.com/mintopia/harmonic/commit/a995eb345977e4781d99f8fefa3014718b486344))
* **runtime:** kill the agent on handshake timeout, dedupe events before the unique index, keep a streaming critic's log ([50b567f](https://github.com/mintopia/harmonic/commit/50b567f780d19582eb223bb892bb09ffa48fd572))
* **service:** escape % and $ in systemd ExecStart so telemetry headers keep the unit loadable ([0341bd2](https://github.com/mintopia/harmonic/commit/0341bd2724211114e8e46dc20801f54e7f165e38))
* **service:** pass --host/--port/--password to the init.d start line ([efacaba](https://github.com/mintopia/harmonic/commit/efacaba4c35d5a29766752c65cccecf70cfd4901))
* **service:** refuse install from a CLI older than the installed service version ([8b13371](https://github.com/mintopia/harmonic/commit/8b13371892ea6ea6b6785ff2bc748f5be4524db7))
* **tasks:** serialize Task delete on the Task lock and refuse while merging ([84da9f1](https://github.com/mintopia/harmonic/commit/84da9f198753cee45845f7e3eed091b20afd10d2))
* **tracker:** GitLab readTicket swallows only 404 on blocker lookups ([3d124b5](https://github.com/mintopia/harmonic/commit/3d124b5947fb94601d82848798e8f65d3bcf974e))
* **tracker:** GitLab scan resolves closed blockers missing from the open-only scan ([40c1941](https://github.com/mintopia/harmonic/commit/40c19417517b7f9c785ae6b4e08f95d2a9653a12))
* **tracker:** GitLab treats only an HTTP 404 in stderr as not-found; bound blocker lookups ([b0c7a50](https://github.com/mintopia/harmonic/commit/b0c7a50a3da72dd85d1978545e3ba72e07dc3cd4))
* **tracker:** scan only open issues on Forgejo and GitLab; read closed refs on demand ([a38cbd1](https://github.com/mintopia/harmonic/commit/a38cbd10d02176aba38f67a7602a4baba12609e4))
* wait out a transient index.lock when merging so Accept does not 500 ([88bc67b](https://github.com/mintopia/harmonic/commit/88bc67b68c3b7489d1448a7188804694106cb0db))
* **web:** cap the live-log buffer and dedupe by seq ([7414b41](https://github.com/mintopia/harmonic/commit/7414b4127316b3c491b31f079192bce724dd3f5f))
* **web:** confirm before deleting a channel or revoking a permission rule, toast on failure ([5e9f8d2](https://github.com/mintopia/harmonic/commit/5e9f8d2eecdfdfe00b0d1048349b455c69b31eb6))
* **web:** dedupe the live log by id, not seq ([625be40](https://github.com/mintopia/harmonic/commit/625be40943504997c95577087f8e1276f8614284))
* **web:** keep Retry and Accept together in the escalated footer ([690f565](https://github.com/mintopia/harmonic/commit/690f565e0118d378836a70edf852b8ec4ddccd93))
* **web:** show the rule's working directory in mono and wrap long paths in the revoke dialog ([e451876](https://github.com/mintopia/harmonic/commit/e451876d2ff0f5f2c88ab461a0f1d15b78f617cb))
* **workspaces:** delete Epic-owned Attempts and their child rows with the Workspace ([9c88e84](https://github.com/mintopia/harmonic/commit/9c88e84516fa69d1b2ff38e75af2798d5f37cb48))


### Performance Improvements

* **auto-runner:** query only ready/working Tasks per tick and gate Epics only when a slot is free ([3ac659c](https://github.com/mintopia/harmonic/commit/3ac659cf53cce30ea8f4f74637e7582110d18d4a))
* **db:** index attempt_events on (attempt_id, seq) ([53f24e7](https://github.com/mintopia/harmonic/commit/53f24e73604705439284c23b69449b05f933107a))
* **server:** slice list rows before serializing in /api/tasks and /api/conversations ([8197c84](https://github.com/mintopia/harmonic/commit/8197c841ea9d00c8e6b2eb34808aba8a7e049168))
* **server:** throttle worktree re-measure to one per 30s trailing window ([46bfe79](https://github.com/mintopia/harmonic/commit/46bfe79ed531151f644e51b2df529b7efd743c7f))

## [2.26.0](https://github.com/mintopia/harmonic/compare/v2.25.0...v2.26.0) (2026-10-08)


### Features

* add anatomy-driven compiled preview model ([ef9007d](https://github.com/mintopia/harmonic/commit/ef9007d6e3e8e6501d9e14218b6cc1e2f42dfa69))
* add Claude Haiku 5.5 to the model catalog; correct Sonnet 5.5 cache-read price ([2f863cd](https://github.com/mintopia/harmonic/commit/2f863cd41fd29b3965efca2eb29e49ea63f1b292))
* add Model picker to Reject dialog, saved as operator setting on the Ticket ([#817](https://github.com/mintopia/harmonic/issues/817)) ([4af067a](https://github.com/mintopia/harmonic/commit/4af067a62f37673cebf4f26b65f877b57239cacb))
* add prompt anatomy data and pure prompt assembly ([9cd990a](https://github.com/mintopia/harmonic/commit/9cd990a1a1e122cf64d2123f53caf6755954dbd7))
* add Prompts tab organised by Prompt Anatomy ([c9640b4](https://github.com/mintopia/harmonic/commit/c9640b419686c411425512a86778d5f6162641af))
* Epic-level turns route by the Epic's own Routing Label ([#824](https://github.com/mintopia/harmonic/issues/824)) ([593e779](https://github.com/mintopia/harmonic/commit/593e77902ccfdb18563f62332821c408a03f2a4c))
* escalate Tickets whose routed Harness is unconfigured, with Set Harness and Retry ([#822](https://github.com/mintopia/harmonic/issues/822)) ([e04f3c9](https://github.com/mintopia/harmonic/commit/e04f3c9c522591c6768d2675aafdddaae3a1dd71))
* global Routing Labels route a mirrored Ticket's Harness and Model ([#820](https://github.com/mintopia/harmonic/issues/820)) ([dfa9ae1](https://github.com/mintopia/harmonic/commit/dfa9ae1ba9a1ab9f024b72f81620e70dab9e4dae))
* record a route-changed Activity event when a relabel moves an Attempt's Harness/Model ([#823](https://github.com/mintopia/harmonic/issues/823)) ([5c7dcf8](https://github.com/mintopia/harmonic/commit/5c7dcf88c73dd6476850ed45d4a2b55b8daf23df))
* rename Reject to Retry with Harness/Model picker and separate Session re-use ([#817](https://github.com/mintopia/harmonic/issues/817)) ([4dac808](https://github.com/mintopia/harmonic/commit/4dac808d661d8cfa9c841f725a476f36a3c48afa))
* require a Harness on every Critic and remove the default-Harness fallback ([403aa05](https://github.com/mintopia/harmonic/commit/403aa05dd41028c4fd4e9cd3f8046d8df45fda94))
* warn when the running server and installed web bundle disagree on version ([6817f1a](https://github.com/mintopia/harmonic/commit/6817f1a5053d4867d9f4ceae04dd4b1a70d88a61))
* **web:** show friendly model names, raw id otherwise ([#828](https://github.com/mintopia/harmonic/issues/828)) ([4522020](https://github.com/mintopia/harmonic/commit/4522020e1077859fc60ba0007eba9a6cee92bc2f))
* Workspace overlay for Routing Labels ([#821](https://github.com/mintopia/harmonic/issues/821)) ([c5f68b9](https://github.com/mintopia/harmonic/commit/c5f68b9a2ee585a6ee8a7cd16aa3766272c7fbec))


### Bug Fixes

* **api:** require harness and model together on Task retry ([d3f8eaf](https://github.com/mintopia/harmonic/commit/d3f8eafeffee26a86e77c365524cd2372b2967cd))
* clamp collapsed prompt excerpts, shorten search placeholder, wrap sample pills ([80d770a](https://github.com/mintopia/harmonic/commit/80d770a99946746e86ee6786b61d380cb493509f))
* **cli:** restart reuses port and host only from a running server ([26a34b2](https://github.com/mintopia/harmonic/commit/26a34b2d06ced326fb705629ae7e6b080ee9410e))
* color Modified and cleartext-token labels with the Paper running token ([f29f100](https://github.com/mintopia/harmonic/commit/f29f100bf8496ca0918255a8a0d6d4e4ae3026c9))
* compare route against the last Attempt that recorded one, skipping null-route placeholders ([#823](https://github.com/mintopia/harmonic/issues/823)) ([e55123a](https://github.com/mintopia/harmonic/commit/e55123a0dd7209497a4f5a1989be0f9eb9ad20d8))
* Critic without a Harness falls back to the Workspace/global default, not the Task's ([#818](https://github.com/mintopia/harmonic/issues/818)) ([be90afd](https://github.com/mintopia/harmonic/commit/be90afd684ee9713ceb5ae6861f4cabaae4a7289))
* drop lint suppressions and redundant comments, match Retry dialog to mockup ([#817](https://github.com/mintopia/harmonic/issues/817)) ([ba5b132](https://github.com/mintopia/harmonic/commit/ba5b132747b227221428866910d792017be1c3f1))
* keep an in-flight Attempt's route when its Routing Label stops matching ([eda8623](https://github.com/mintopia/harmonic/commit/eda8623d69c44d5a7d91154c1275615e8a3d95b5))
* keep file names visible in transcript tool rows ([2675fae](https://github.com/mintopia/harmonic/commit/2675fae68418cd9f99fed5c670d93d043462a8ad))
* keep the full Auto-runner label until the strip is truly narrow ([f03b878](https://github.com/mintopia/harmonic/commit/f03b87815b06bdf8c78f7c7bc4da411a85f61b9c))
* keep the header status strip on one row at narrow desktop widths ([4eae1be](https://github.com/mintopia/harmonic/commit/4eae1be7b87209cd8d96552731671bd2f94e7a32))
* label Critic default Harness as Workspace default in UI and docs ([#818](https://github.com/mintopia/harmonic/issues/818)) ([3983cc8](https://github.com/mintopia/harmonic/commit/3983cc865605f53d15cf9b4860d2fb02a71450e7))
* make `harmonic restart` work for background processes off Linux ([cde8a40](https://github.com/mintopia/harmonic/commit/cde8a409354fe8c82517ad641a0c2c7944484047))
* match Routing Label escalation UI to mockup section 4; repair epicRoute after overlay merge ([#822](https://github.com/mintopia/harmonic/issues/822)) ([c82e39f](https://github.com/mintopia/harmonic/commit/c82e39fed90d13467e6aaf6e51ebe5d3d8c98712))
* point Harness configuration at Global settings and test label-routed escalation ([#822](https://github.com/mintopia/harmonic/issues/822)) ([319a9b6](https://github.com/mintopia/harmonic/commit/319a9b6a07b5280879a160379f690ebb897b4a26))
* polish Routing Labels editors, Agent fact and escalation gate to the mockup ([39ff17e](https://github.com/mintopia/harmonic/commit/39ff17ea1687cafeb17ea6b4a578a21546e04be2))
* pre-release review fixes for Routing Labels and key scopes ([063460e](https://github.com/mintopia/harmonic/commit/063460e82c90c55a8d74a30d4d92b6649654b06a))
* queued Retry re-uses a warm Session only on an unchanged route ([#831](https://github.com/mintopia/harmonic/issues/831)) ([8379a55](https://github.com/mintopia/harmonic/commit/8379a55b663d7d4a574a2eb8ee598c4711299b24))
* route remaining raw model ids through formatModelLabel and map provider-prefixed ids ([d69827e](https://github.com/mintopia/harmonic/commit/d69827e8483f7ab594904eb03fec8aad300b0a93))
* route timeline, composer, critic list and chat transcript model ids through formatModelLabel ([2ad45f2](https://github.com/mintopia/harmonic/commit/2ad45f2cddd7de4267acfa07a42662721df2eb49))
* **routing:** Epic route falls through Task row to container row; override Harness takes its own default Model ([32f802c](https://github.com/mintopia/harmonic/commit/32f802c0cdac520c2bb1c91d9688d314fdf6e5a0))
* **routing:** Epic route prefers operator override, then Task row label, then container row label ([411af55](https://github.com/mintopia/harmonic/commit/411af55bb37f3e5732ede498e39a0a99b36a6254))
* shorten transcript paths relative to the Attempt's managed worktree ([2d295db](https://github.com/mintopia/harmonic/commit/2d295db9d5dfebba81df100409ac3b102c10a8b3))
* show transcript tool paths relative to the working directory ([24e7f8b](https://github.com/mintopia/harmonic/commit/24e7f8b16b3f55a4d24f5d7a63969e31b1a52979))
* stop index.html revalidating to a previous release's bundle ([b1d70be](https://github.com/mintopia/harmonic/commit/b1d70beb30b25a2295b0eaf1e5b19c0f320730f9))
* unwrap fenced tool output in transcripts ([bab398a](https://github.com/mintopia/harmonic/commit/bab398aa7419246a9c8e44161f4e3997f0aa9142))
* use the Paper running token for LayerField's Modified label ([eae07a4](https://github.com/mintopia/harmonic/commit/eae07a42c4fc7a464324f60d4e42890126fd55a9))
* **web:** detect lost sessions on rejected WebSocket upgrades and routed list fetches ([31e7e0a](https://github.com/mintopia/harmonic/commit/31e7e0ad3c76a8ec7ec417890f8cc7837504a467))
* **web:** keep self-upgrade banners over the version-skew notice ([ba96921](https://github.com/mintopia/harmonic/commit/ba969210ff4de95214fea8173f892c00c762f543))
* **web:** keep the Retry route picker's accent border while its list is open ([edbe11b](https://github.com/mintopia/harmonic/commit/edbe11bc4cc6177ca9cc1d05f94e0095083b604f))
* **web:** make the Retry dialog route picker a keyboard-accessible listbox ([a263df3](https://github.com/mintopia/harmonic/commit/a263df3f5fdbc6935982cf57c13ef3c6e9cff7c5))
* **web:** move transcript rows from px font sizes onto type tokens ([f70af8d](https://github.com/mintopia/harmonic/commit/f70af8da1ed57dd9974b3191ac6de1bf9160a44f))
* **web:** Retry dialog title reads "Retry #id" to match the mockup ([9ba9c31](https://github.com/mintopia/harmonic/commit/9ba9c31a4cf70784c8d08969e2051ca42feb8afc))
* **web:** Retry route picker returns focus on Tab, guards empty catalog, focuses list only on open, owns native cancel ([7fb56fb](https://github.com/mintopia/harmonic/commit/7fb56fb269f102bbea79f4c93786da8495ca1ad3))
* **web:** show friendly model name in closed Model picker input ([#828](https://github.com/mintopia/harmonic/issues/828)) ([d73c296](https://github.com/mintopia/harmonic/commit/d73c29645948b2457d78a363b9138263e6f780b3))
* **web:** stabilise RoutePicker effect dependencies ([66de9e7](https://github.com/mintopia/harmonic/commit/66de9e7b97661a2410534e8780ccc25d08250ced))

## [2.25.0](https://github.com/mintopia/harmonic/compare/v2.24.0...v2.25.0) (2026-10-06)


### Features

* **api:** CORS allow-list, Read Key Workspace/Epic listing, WS heartbeat ([#812](https://github.com/mintopia/harmonic/issues/812)) ([e3fe656](https://github.com/mintopia/harmonic/commit/e3fe656128648f68c1c2220341db7ecab3e130d2))

## [2.24.0](https://github.com/mintopia/harmonic/compare/v2.23.0...v2.24.0) (2026-10-05)


### Features

* Activity "Agent Messages" tab with Thread list, read-only transcript and Threads API ([d27d418](https://github.com/mintopia/harmonic/commit/d27d418a04e2ff854521092d5e5f1bbdec6347c6))
* add agentMessagesEnabled and agentMessagesSendCap Setting Overrides ([7dbbe97](https://github.com/mintopia/harmonic/commit/7dbbe973a2fd2126530427dd3a36cd02afadddc5))
* Agent Message rows on both Tasks' Lifecycle timelines ([7dd7c4f](https://github.com/mintopia/harmonic/commit/7dd7c4f925576171d0fc656bb17086c6018a1406))
* Agent Messages Agents drawer, Global Workspace filter and badges, mobile overlay ([b50b943](https://github.com/mintopia/harmonic/commit/b50b9436d98e069bf784b1791296bbf6030c584e))
* **api:** serve archived Resolved Prompts by locator, read off the event loop ([9c107a0](https://github.com/mintopia/harmonic/commit/9c107a0a78048a6780be7456d022f7ee5fe1381c))
* archive and show every turn's Resolved Prompt, plus the epic refresh resolver's ([4c8e9c4](https://github.com/mintopia/harmonic/commit/4c8e9c425d845db8028a2e8a1a27ced710592117))
* **critic:** editable Prompt Fragments and verdict-contract save gate ([#798](https://github.com/mintopia/harmonic/issues/798)) ([415d1a2](https://github.com/mintopia/harmonic/commit/415d1a2ea566f7906616c3abafd6f51a169332f5))
* **critic:** show every critic attempt's Resolved Prompt inline, task and epic ([#799](https://github.com/mintopia/harmonic/issues/799)) ([dabe1c1](https://github.com/mintopia/harmonic/commit/dabe1c15ba02d7052b22fabe01880cb3ab358ffe))
* deliver Agent Messages over the steer channel, hold for next Attempt, record receipts ([95523f1](https://github.com/mintopia/harmonic/commit/95523f1bc5fbcb5c06b90f9daa3e46e811e42031))
* export Agent Messages in Task and Epic bundles; mark deleted participants ([cc101de](https://github.com/mintopia/harmonic/commit/cc101de8ac87c1faaeda504012803bafdf49b036))
* MCP server resolves the caller's Attempt Key and registers tools per caller ([ac42ed5](https://github.com/mintopia/harmonic/commit/ac42ed5620a7922009617994fd4f829e4d980aa6)), closes [#758](https://github.com/mintopia/harmonic/issues/758)
* **prompts:** editable, archived, visible nudges and conflict resolvers ([#802](https://github.com/mintopia/harmonic/issues/802)) ([a99670b](https://github.com/mintopia/harmonic/commit/a99670b85315f7bfac93dc562afdddb453cf542d))
* **prompts:** main-Attempt prompt fragments editable and wired ([#800](https://github.com/mintopia/harmonic/issues/800)) ([f7b58c5](https://github.com/mintopia/harmonic/commit/f7b58c56c0b6fc0e8ce2e14faf362d1c315157f5))
* **secrets:** encrypted per-Workspace Secrets store ([#768](https://github.com/mintopia/harmonic/issues/768)) ([2c204be](https://github.com/mintopia/harmonic/commit/2c204be3c722876ab95e4dcd888974cf46eb31e2))
* send_message, read_messages and list_peers with Agent Message storage ([d3fb003](https://github.com/mintopia/harmonic/commit/d3fb003411a9b12249d2721c99e7df0742cdaa2a))
* **settings:** Prompt Fragment primitive with shared read-only restraint ([#796](https://github.com/mintopia/harmonic/issues/796)) ([8ab992f](https://github.com/mintopia/harmonic/commit/8ab992f172791d59bba865ec7d2845246fd0b5d7))
* show tracker name and link on mirrored ticket detail page ([13504b9](https://github.com/mintopia/harmonic/commit/13504b97da3ed5c2fdff0fdad750fee43b59c4f3))
* **tracker:** tracker kind registry, shared relationship parser, Code Repository seam ([#774](https://github.com/mintopia/harmonic/issues/774)) ([7d097a5](https://github.com/mintopia/harmonic/commit/7d097a55c9af630037cc87b35f5d9458efa31014))


### Bug Fixes

* Accept ticket-close failure sets ticketClosePending and drop stale comment ([4f86b3b](https://github.com/mintopia/harmonic/commit/4f86b3b91789de0c60ec892b9287a614ef837f8e)), closes [#805](https://github.com/mintopia/harmonic/issues/805)
* align verification and stats with current architecture ([998aa5f](https://github.com/mintopia/harmonic/commit/998aa5f1af3a5bb03b4ea059564bde39537d0a1d))
* anchor per-turn Resolved Prompts on exact prompt_sent markers ([75253a7](https://github.com/mintopia/harmonic/commit/75253a79c6626d754150021b94fd52fe0c04bd06))
* **archive:** keep prompt-index write off the void allowlist ([2745794](https://github.com/mintopia/harmonic/commit/274579411f6193c574e31cdc7b1ffa992cfdcbb7))
* **critic:** remove false no-credentials claim from critic prompt ([da0935d](https://github.com/mintopia/harmonic/commit/da0935d1724ad6ce2dd7de17c2ebd09a0d1e931b))
* hide the Agent Messages tab per Workspace when the feature is off there ([e90a565](https://github.com/mintopia/harmonic/commit/e90a565c54fb09cd54ae371cb475a72a34b58459))
* improve operator actions and developer onboarding ([b24269b](https://github.com/mintopia/harmonic/commit/b24269b6b43b56ca6fa8b26de98c915ec3fae76f))
* match Agent Message timeline rows to the mockup copy ([a2ebc9a](https://github.com/mintopia/harmonic/commit/a2ebc9a72e5ffd344278332dce4f6efa44a87fa2))
* operator Accept ticket-close is best-effort so a failed close cannot re-strand merged work ([c0ddca7](https://github.com/mintopia/harmonic/commit/c0ddca7f7900aef79c8fa993689190583e77d1d7)), closes [#805](https://github.com/mintopia/harmonic/issues/805)
* resolve browser review usability and state issues ([13d6dc8](https://github.com/mintopia/harmonic/commit/13d6dc85c0eb3bbd4e18b9b2d33d88c1c8f80382))
* resolve overall review reliability and UX findings ([55961d7](https://github.com/mintopia/harmonic/commit/55961d7ed583d1b05a18ecbfddac04d83a7eb9df))
* resolve pre-release review findings for 2.23 ([f939a95](https://github.com/mintopia/harmonic/commit/f939a954305533110ff5fbc95ded9337fcdeffe1))
* segment archived prompts by sidecar offsets, not a text separator ([671adc1](https://github.com/mintopia/harmonic/commit/671adc1512ba559d7a4a932d4b0bc2f996dec551))
* **settings:** pack Prompts tab as masonry with full-width fragments ([#808](https://github.com/mintopia/harmonic/issues/808)) ([348d567](https://github.com/mintopia/harmonic/commit/348d567b251b6ec7c06a02a53fc3cfc36a110a7c))
* ticket-close failure after a successful merge settles done and is retried ([f8dbb28](https://github.com/mintopia/harmonic/commit/f8dbb28d8117ba86e5784e9f71c019351a543413)), closes [#803](https://github.com/mintopia/harmonic/issues/803)
* **tracker:** drop unused Ticket.comments and use a state-only read before ticket close ([980e7a9](https://github.com/mintopia/harmonic/commit/980e7a9ef08ef9b419ddfc543d5286754875a990))
* **tracker:** keep structural Epics derivable when all members are closed ([d9d54f7](https://github.com/mintopia/harmonic/commit/d9d54f7777cf14634ee8b23c673e1109966dc927))


### Performance Improvements

* **tracker:** scan open GitHub issues only, resolve closed refs on demand ([e8850c4](https://github.com/mintopia/harmonic/commit/e8850c487f029bc5a1058b2434ac4f9fdf4bf066))

## [2.23.0](https://github.com/mintopia/harmonic/compare/v2.22.0...v2.23.0) (2026-10-01)


### Features

* **archive:** Critic Archive label, full verify output, and the Epic Export panel ([b676763](https://github.com/mintopia/harmonic/commit/b6767632cafda3fa83777ea2fa09e06e62673580))
* **archive:** Epic export timeline rows and an export_failed toast that names Epics ([1a19058](https://github.com/mintopia/harmonic/commit/1a1905814c543f1386deef43b8ddd0171b9737c5))
* **web:** copy Critic summaries, verify results and agent messages ([2908d99](https://github.com/mintopia/harmonic/commit/2908d9967ca49cb17880b5ecd88cc070d37f896f))


### Bug Fixes

* **export:** deliver Epic Exports to every Destination and record them on the Epic timeline ([556d32b](https://github.com/mintopia/harmonic/commit/556d32b5b5d59a118adfdd9e83e9b0767aa3bf32))
* **export:** show retry times as clock times and label S3 consistently ([5222009](https://github.com/mintopia/harmonic/commit/5222009030160f58457eedc8aae49efbc04d7394))
* **lifecycle:** await Attempt and Conversation teardown, then close the DB ([2eab19a](https://github.com/mintopia/harmonic/commit/2eab19a3bba7101d8b0cd3289cce1bf9e5e0219b))
* **lifecycle:** drain in-flight background work on shutdown ([ce7d074](https://github.com/mintopia/harmonic/commit/ce7d074d9ffcee912db5a92de7e47235cb699852))
* **lifecycle:** track background writes so shutdown waits for them ([c999894](https://github.com/mintopia/harmonic/commit/c99989439995afa121d7f2d4ac86b39d7f8254b2))
* **merge:** escalate thrown merge failures and tolerate brief ref locks ([0dcdac8](https://github.com/mintopia/harmonic/commit/0dcdac899d146376edf5d279dbdf003c9149d33c))
* **process:** run every harness and verify child in its own process group ([6b1a421](https://github.com/mintopia/harmonic/commit/6b1a421cc1a3d9b993572583feeccecae48dbeb5))

## [2.22.0](https://github.com/mintopia/harmonic/compare/v2.21.0...v2.22.0) (2026-10-01)


### Features

* **export:** record git provenance in the Task export manifest ([dda2722](https://github.com/mintopia/harmonic/commit/dda2722fa09b73d1580620d475ab027bb5fee7a3))


### Bug Fixes

* **export:** record baseBranch for direct-mode Tasks in export provenance ([4ef8467](https://github.com/mintopia/harmonic/commit/4ef8467eecd98397c8d7640306aca1d1e1964b11))
* **export:** write the retry sidecar before recording the failed export Fact ([33223fa](https://github.com/mintopia/harmonic/commit/33223fa113d5c4d82c6379bb0f320e378da86ccf))
* **merge:** remove merge-deleted files from the base checkout ([c73e72e](https://github.com/mintopia/harmonic/commit/c73e72ef66e43f5e8d681dfdb83f7b49381ca80c))

## [2.21.0](https://github.com/mintopia/harmonic/compare/v2.20.0...v2.21.0) (2026-09-30)


### Features

* **archive:** Attempt and Critic logs fall back to the Archive copy ([#733](https://github.com/mintopia/harmonic/issues/733)) ([ada1dc2](https://github.com/mintopia/harmonic/commit/ada1dc272c44f7069b52b80697601436ae42d709))
* **archive:** capture Critic Step transcripts in the Archive ([dcf69a7](https://github.com/mintopia/harmonic/commit/dcf69a7fb3856039ce4f3fe1c8f8b0973c1c2aba))
* **archive:** optional retention prune Scheduled Job ([da47340](https://github.com/mintopia/harmonic/commit/da4734049a748cb5b92e1f441ac834c3b04070e5))
* **archive:** per-Task Archive identity and implementation transcripts ([0c5d6c5](https://github.com/mintopia/harmonic/commit/0c5d6c55dfdf2fd7fef45c275587d690730c1111)), closes [#728](https://github.com/mintopia/harmonic/issues/728)
* **archive:** record every operator input and keep Archives past Delete ([01da277](https://github.com/mintopia/harmonic/commit/01da27745d74087094ab31b29b12fd78177f8b7a)), closes [#732](https://github.com/mintopia/harmonic/issues/732)
* **archive:** stream full verify-command output to the Archive ([6fb5d78](https://github.com/mintopia/harmonic/commit/6fb5d78e5da7cbda07a4cbbd30516d3371b48a0a)), closes [#731](https://github.com/mintopia/harmonic/issues/731)
* **export:** deliver Exports to an S3-compatible Destination ([ac1f75c](https://github.com/mintopia/harmonic/commit/ac1f75cbd6afdbcf9ac7cca50e7260dd704376ae)), closes [#737](https://github.com/mintopia/harmonic/issues/737)
* **export:** export a Task's Archive on cancelled and Delete ([72ccb9e](https://github.com/mintopia/harmonic/commit/72ccb9ea8438b957203a089c515be7c09008aceb)), closes [#735](https://github.com/mintopia/harmonic/issues/735)
* **export:** export a Task's Archive to a directory on done ([e75d570](https://github.com/mintopia/harmonic/commit/e75d570f21a3dd82809aa666e32ecd0500e365a0)), closes [#734](https://github.com/mintopia/harmonic/issues/734)
* **export:** export an Epic's Archive when it reaches done ([a06ec50](https://github.com/mintopia/harmonic/commit/a06ec50229e39b66e4197605339875ba379865a8)), closes [#739](https://github.com/mintopia/harmonic/issues/739)
* **export:** redact secrets while building an Export ([1e947df](https://github.com/mintopia/harmonic/commit/1e947df40b49867b9640f12154a3b9951a6e93a9)), closes [#736](https://github.com/mintopia/harmonic/issues/736)
* **export:** retry failed Export Destinations and surface failures ([78df6cf](https://github.com/mintopia/harmonic/commit/78df6cfc48451460352f4be4e5c46777562d5edd)), closes [#738](https://github.com/mintopia/harmonic/issues/738)
* **export:** Ticket-page Export panel with Export again and Download ([a690218](https://github.com/mintopia/harmonic/commit/a690218a715e7279d30f8077ca147436476ce785))
* **notifications:** bell dropdown and Notifications page ([da896c4](https://github.com/mintopia/harmonic/commit/da896c4f872975a661d8608ae8a2903a37f675be)), closes [#745](https://github.com/mintopia/harmonic/issues/745)
* **notifications:** store Notifications with list/read API, live push and retention ([63296c3](https://github.com/mintopia/harmonic/commit/63296c31e851aa954b6796eb24448ef378c6dac4)), closes [#744](https://github.com/mintopia/harmonic/issues/744)
* **settings:** Archive & Export tab with Test Destination ([84f72ce](https://github.com/mintopia/harmonic/commit/84f72ceb327761f9d6e3d9a0cdd6f47584f9fb57))
* **settings:** per-Workspace override for Archive retention and export dispositions ([2813983](https://github.com/mintopia/harmonic/commit/281398392f1afaa3b17dac466b60208dcaa7197d))
* **toast:** auto-dismiss with draining bar, pause on hover/focus, drop sticky ([#746](https://github.com/mintopia/harmonic/issues/746)) ([d96993f](https://github.com/mintopia/harmonic/commit/d96993fe1e5e92f859972cc950ddb0926966f2dc))


### Bug Fixes

* **archive:** fail the Epic review Step when its critic run throws ([86e35e5](https://github.com/mintopia/harmonic/commit/86e35e5201a0b1352ac77e2fcace06b64cff1682))
* **archive:** harden append streams against unhandled errors ([ec71f5a](https://github.com/mintopia/harmonic/commit/ec71f5a5df7b293458504f024791a20bfa7e036e)), closes [#728](https://github.com/mintopia/harmonic/issues/728)
* **build:** drop duplicate archive declarations left by task merges ([1494d94](https://github.com/mintopia/harmonic/commit/1494d9411cb4843d50e9097b35a3906c4bf8d063))
* clear typecheck errors (export test deps, export.failed label) ([8f57c69](https://github.com/mintopia/harmonic/commit/8f57c694e23f7524283da38e8f894c9cdb63be92))
* drop duplicate archive deps left by merge ([4cc58e8](https://github.com/mintopia/harmonic/commit/4cc58e8e0b5885324d6aefd0d9a5eed0ee12f813))
* **export:** harden Export retry against corrupt sidecars and boot races ([a222c5b](https://github.com/mintopia/harmonic/commit/a222c5bf8d82ee1e4527da625e63811f4fc958c4)), closes [#738](https://github.com/mintopia/harmonic/issues/738)
* **export:** resolve S3 key pair as a unit and reject credentialed endpoints ([331749d](https://github.com/mintopia/harmonic/commit/331749d3f0e99e8f52d56860db65375cb65f2990)), closes [#737](https://github.com/mintopia/harmonic/issues/737)
* **test:** wait for the export retry sidecar before asserting staging ([6c22d84](https://github.com/mintopia/harmonic/commit/6c22d84b7de8173a2d330cf4781940d61fe533ae))
* **web:** keep Ticket-page actions in view on long transcripts ([b01575c](https://github.com/mintopia/harmonic/commit/b01575c4dc1f2a4db66acca6a1a005d508725ab6))
* **web:** pin app shell to viewport height so Ticket actions stay in view ([82e2119](https://github.com/mintopia/harmonic/commit/82e21190678c068bd7fe89eb60b48553d54b7722))

## [2.20.0](https://github.com/mintopia/harmonic/compare/v2.19.4...v2.20.0) (2026-09-29)


### Features

* **config:** add Claude Sonnet 5.5 and GPT-6.1 Sol, default to Sonnet 5.5 ([2a94aaa](https://github.com/mintopia/harmonic/commit/2a94aaa69e1e46fe23ad9936de6a41f12645ea65))


### Bug Fixes

* **config:** match Anthropic's current Claude Sonnet 5 price ([cfe4274](https://github.com/mintopia/harmonic/commit/cfe427449cb2da432d997929dda3677c325d65cb))

## [2.19.4](https://github.com/mintopia/harmonic/compare/v2.19.3...v2.19.4) (2026-09-29)


### Bug Fixes

* **steer:** record a pre-turn seeded steer as delivered ([873154e](https://github.com/mintopia/harmonic/commit/873154eda0db73ff6f0f364e59b42d7e80e89fff))
* **steer:** stop losing a pending operator seed to a pre-prompt pause or a warm-Session opening turn ([a241d7a](https://github.com/mintopia/harmonic/commit/a241d7a3e84e84b12ca11aff384908cba73c86f6))
* **test:** cap the fork pool so a loaded box can't OOM it mid-run ([a69b689](https://github.com/mintopia/harmonic/commit/a69b689c46906b5d096228c471750621dfbc25c3))
* **test:** match the firehose 'scheduled-jobs' event by payload, not just type ([74182b8](https://github.com/mintopia/harmonic/commit/74182b8227deab0b62c7ce0655f20241fb278638))
* **tests:** resolve @opentelemetry/api via Node's resolver, not a hardcoded node_modules path ([ee5ec20](https://github.com/mintopia/harmonic/commit/ee5ec20947e3fe321f76643ad197cc92b7e497b1))
* **test:** stop guessing worker survival from a 300ms silence window ([489003a](https://github.com/mintopia/harmonic/commit/489003a0459ea4f5d2477b734b1f0b62597a0d97))
* **test:** stub the harness for the Task/Conversation scoping server ([49bc402](https://github.com/mintopia/harmonic/commit/49bc40276b9decf7930e8dffee1726667089f5d5))
* **test:** use vitest 4's top-level maxWorkers, not the removed poolOptions ([65a7601](https://github.com/mintopia/harmonic/commit/65a7601aca5df0410f9f076023ead86f5706caee))
* **test:** widen the startup-watchdog progress-touch margin ([eab9108](https://github.com/mintopia/harmonic/commit/eab910872ec3e03e0d093431545b025adcdb66e1))
* **tracker:** single-flight TrackerPollerManager.sync to stop a real double-register race ([e0c99a5](https://github.com/mintopia/harmonic/commit/e0c99a5a63ad867c9ffcad5998307808391e10ea))
* **web:** add missing error surfaces — crash boundary, not-found, WS status ([cf1114f](https://github.com/mintopia/harmonic/commit/cf1114ffaca443d545ccf6703ab4bdbcccfeb914))
* **web:** fix review findings on the connection banner, not-found link, and crash copy ([0ad9b49](https://github.com/mintopia/harmonic/commit/0ad9b490aa31ae768902c81a71a1eb4cb6656d7d))
* **web:** fix the connection banner to a top bar, not a sidebar-height column ([c2031f5](https://github.com/mintopia/harmonic/commit/c2031f5ae1cf07cb9f85a579ab628ab0a2929e86))
* **web:** give every dialog/panel error message an accessible alert role ([2c5259b](https://github.com/mintopia/harmonic/commit/2c5259b2a3f1a886d1271c56d94ca94fbf343afe))
* **worktrees:** stop worktree inventory exhausting the heap on large trees ([fc9a105](https://github.com/mintopia/harmonic/commit/fc9a10508025290896c6e11488477b158a65c146))

## [2.19.3](https://github.com/mintopia/harmonic/compare/v2.19.2...v2.19.3) (2026-09-25)


### Bug Fixes

* **release:** pin npm 11 in the publish job so npm 12 stops blocking publishing ([2b5f81a](https://github.com/mintopia/harmonic/commit/2b5f81a94f98dce3a07018688e43507727cc32d3))
* **upgrade:** read the latest dist-tag from npm 12's array-wrapped npm view output ([4da8feb](https://github.com/mintopia/harmonic/commit/4da8feb15d90cf86103255d0a40b8f350e49d6ae))

## [2.19.2](https://github.com/mintopia/harmonic/compare/v2.19.1...v2.19.2) (2026-09-25)


### Bug Fixes

* claim the driving marker synchronously to close a concurrent-launch race ([ca93d2a](https://github.com/mintopia/harmonic/commit/ca93d2ad07bd2b6ab12ac20b32d164903b9fd497))
* never refuse a steer on paused/working/escalated tasks with an incompatible or missing Session ([26bc475](https://github.com/mintopia/harmonic/commit/26bc475d751f3a2da3131d5022d49d65f107a0c8))
* never silently lose an operator steer seeded while a Task's drive loop is in flight ([66830b3](https://github.com/mintopia/harmonic/commit/66830b33938a238d6575b3baac677c1af1573c76))
* prevent duplicate drive loops and orphaned Attempts on stranded/paused Task resume ([d91837c](https://github.com/mintopia/harmonic/commit/d91837ca0acba163faecbf6d0f4adcebc83e08f8))
* read "Overdue" and announce the wall-clock deadline once it passes ([f457f15](https://github.com/mintopia/harmonic/commit/f457f158e7fdb9430c49205ed55a19cafed5ad34))

## [2.19.1](https://github.com/mintopia/harmonic/compare/v2.19.0...v2.19.1) (2026-09-24)


### Bug Fixes

* autostash a dirty worktree at Attempt-start rebase instead of auto-committing leftovers ([587088c](https://github.com/mintopia/harmonic/commit/587088c0c343ea09c3dea6ff6c5ccfb27702f3a9))
* broadcast task_changed when a Task's skip reason changes ([17fcd4d](https://github.com/mintopia/harmonic/commit/17fcd4d428860e2761443488c62d7fac0a3f7af5))
* commit leftover worktree work only after verification passes, just before merge ([98a4406](https://github.com/mintopia/harmonic/commit/98a44067ee861a71da457f32257843c8059a9867))
* extend a working Task's wall-clock budget between turns ([f3bf169](https://github.com/mintopia/harmonic/commit/f3bf1692e3c4602b8268b2b791ecefa91e1e850e))
* report unresolved autostash conflicts as a conflict on the next rebase ([a3e6890](https://github.com/mintopia/harmonic/commit/a3e689040a69fae2be38e5254262c2df53631b18))

## [2.19.0](https://github.com/mintopia/harmonic/compare/v2.18.1...v2.19.0) (2026-09-23)


### Features

* **upgrade:** boot guard, DB snapshot/restore, and version pruning (ADR-0042) ([04b9a0e](https://github.com/mintopia/harmonic/commit/04b9a0edf727e66f2f2615871e2232f5819aa9a3))
* **upgrade:** init.d boot guard, wire rollback reasons, and guardMissing banner (ADR-0042) ([4f82c89](https://github.com/mintopia/harmonic/commit/4f82c8924e4446f14b10ad2ae1ae2cf59970b287))
* **upgrade:** resolve install modes and settle upgrades on boot (ADR-0042 W1/W6) ([9232f9d](https://github.com/mintopia/harmonic/commit/9232f9d4b66892045f9ce57a24de021886b7b914))
* **upgrade:** round-based initd relauncher with boot-guard integration (W5) ([bfd8b85](https://github.com/mintopia/harmonic/commit/bfd8b85fd232c08fefa0f1858e51f5c389347a44))
* **upgrade:** swap commit order — install, verify, commit, then flip (W3) ([6c93cba](https://github.com/mintopia/harmonic/commit/6c93cba1419a59accb8c9d43b8a1e48d9db38c05))


### Bug Fixes

* age-gate the merge-worktree sweep and prune dangling registrations ([e692531](https://github.com/mintopia/harmonic/commit/e692531cd9313ed444605aac21d9b44bb3d45e53))
* block startup on an incomplete live database, deflake real-convergence test ([197d606](https://github.com/mintopia/harmonic/commit/197d60623d9932830732bc05daf0dc1d637ce5d3))
* **boot:** sync the workspace watcher from a fresh list, not the pre-sweep snapshot ([d093a56](https://github.com/mintopia/harmonic/commit/d093a563bd41be7fef0bab41742a4f14ec165200))
* log why the merge-worktree sweep's git worktree remove failed ([2212a45](https://github.com/mintopia/harmonic/commit/2212a45680787314afa8f88ac1c2d2318c320d9e))
* merge-worktree sweep prunes registrations whose temp dir is already gone ([acb03fd](https://github.com/mintopia/harmonic/commit/acb03fd6848700c1136888ff8daa876dfbe27222))
* **service:** guard init.d start, --flag=value units, and rescue-layout installs ([bf53c3e](https://github.com/mintopia/harmonic/commit/bf53c3ee8a34efc1c68f43fdb3b99d80fc749ea1))
* **service:** reuse existing systemd unit settings on reinstall ([f8bcfd9](https://github.com/mintopia/harmonic/commit/f8bcfd916c1a528fb8ad10525d83b8d2f69f67da))
* **startup:** touch progress throughout boot, not just around phases ([62ac2fd](https://github.com/mintopia/harmonic/commit/62ac2fd196a6db4468012783df73b7d603fb68db))
* **startup:** watch boot with an out-of-process watcher, not a relauncher timeout ([98aeb1f](https://github.com/mintopia/harmonic/commit/98aeb1f4c949c0cfa307df252d6b8574c8276f93))
* sweep stale harmonic-merge-* worktrees at boot ([d55143f](https://github.com/mintopia/harmonic/commit/d55143f970b26722adb572bbb51cd7c7a13ae43c))
* **test:** harden conversation_changed ordering test against a leaked listener ([3774cd2](https://github.com/mintopia/harmonic/commit/3774cd262dc3eaacf17dabb5cee62f3ef208e2cc))
* unreadable unit reports guardMissing, surface blocked rollback on matching-version boot, and fix docs (review 3, finding 5) ([167c7b1](https://github.com/mintopia/harmonic/commit/167c7b1734623c0877168863aa86da3735e3ae02))
* **upgrade:** block rollback instead of flipping when the database can't be restored ([df44ae9](https://github.com/mintopia/harmonic/commit/df44ae90ccd05b6422161f6f578bbd541064beac))
* **upgrade:** boot guard clears the WAL before restoring, reports restore failures ([e4245d3](https://github.com/mintopia/harmonic/commit/e4245d3be3555308019f9f33e6397a1c08c6cc04))
* **upgrade:** fix relauncher entry guard and add data-dir logging ([49f31b6](https://github.com/mintopia/harmonic/commit/49f31b635983502ccfa4568f70dedabbe21348dc))
* **upgrade:** gate the tracker's scheduled epic reconcile on the upgrade coordinator ([ba20a24](https://github.com/mintopia/harmonic/commit/ba20a24d223a51a0274a88734eb3b46159ceee37))
* **upgrade:** give Cancel a step-boundary token and make waitForIdle timeouts abort before commit ([20b5e68](https://github.com/mintopia/harmonic/commit/20b5e684dc79d7a50de2bfc8cfd4a041ba6508ff))
* **upgrade:** honour cancel over idle-timeout, surface failed guard self-heal, sync installed tree ([40d422d](https://github.com/mintopia/harmonic/commit/40d422db3db7ba9bdf6f669c7fac018523b25390))
* **upgrade:** install systemd self-upgrades into app/versions layout ([630364c](https://github.com/mintopia/harmonic/commit/630364cf47f31927b56e198011bffed3e385333a))
* **upgrade:** key guardMissing off which systemd unit exists, not process uid ([4710086](https://github.com/mintopia/harmonic/commit/47100862dc9329067819999d519e44b7e264e7c7))
* **upgrade:** let installVersion replace an invalid install even under app/current ([b83cfad](https://github.com/mintopia/harmonic/commit/b83cfad5a5c7233b32596a6ebc25b6e53157461d))
* **upgrade:** make update-check's version write atomic against arm/cancel ([412dc00](https://github.com/mintopia/harmonic/commit/412dc00912b2acbb2ed81a27cfe79ad072430aaa))
* **upgrade:** markHealthy uses the running process's own version, not current ([bfd8b85](https://github.com/mintopia/harmonic/commit/bfd8b85fd232c08fefa0f1858e51f5c389347a44))
* **upgrade:** preserve rollback database on failure, fsync durable writes ([180359c](https://github.com/mintopia/harmonic/commit/180359cf334cb6e355116c99c53d6cbd590df480))
* **upgrade:** recover boot-guard db preservation from fsync failures ([6c7ed06](https://github.com/mintopia/harmonic/commit/6c7ed067e6827ac52e93ddad30117ea711b8246c))
* **upgrade:** report verify import errors without console ([01a6570](https://github.com/mintopia/harmonic/commit/01a6570aa5cfda6b1d84d91e85bc4c3ddfff1630))
* **upgrade:** rescue broken 2.18.0/2.18.1 systemd self-upgrades on install ([cfa1b43](https://github.com/mintopia/harmonic/commit/cfa1b4329e447ac009d96572aab4d048593a95ea))
* **upgrade:** self-heal partial move-aside, preserve DB on same filesystem, order fsyncs, cap rolled-back retention ([7377e8b](https://github.com/mintopia/harmonic/commit/7377e8b314fbb1270f3cd9359313fd63632ad999))
* **upgrade:** startup watchdog and relauncher round-timeout kill for hung boots ([#6](https://github.com/mintopia/harmonic/issues/6)) ([ac0ab34](https://github.com/mintopia/harmonic/commit/ac0ab348e0876ca8fdd9a3368a55a9768da308a0))
* **upgrade:** stop the coordinator lock deadlocking around the swap ([70142f0](https://github.com/mintopia/harmonic/commit/70142f0ac1408ac7c61de0f566bb4a4bc3c15833))
* **upgrade:** update check follows the host's npm registry ([339d56f](https://github.com/mintopia/harmonic/commit/339d56fa36907802ab4b365c7f7c7c3d2ecc38c7))
* **web:** don't offer a copy-command button for prose upgrade instructions ([4378838](https://github.com/mintopia/harmonic/commit/4378838c8e730b7a97091cd1211f0f1cc3e4394d))
* **web:** give CopyCommandButton the app's 44px touch-target floor ([6b3b1fc](https://github.com/mintopia/harmonic/commit/6b3b1fce63a1c4f8c91c4e21801677320d896a44))
* **ws:** never send a stale task_changed after a newer one or a removal ([d64d3c3](https://github.com/mintopia/harmonic/commit/d64d3c34bcd666fb70da214c1c8435e055d8572c))
* **ws:** newest attempt_changed/conversation_changed wins per connection ([5eb1604](https://github.com/mintopia/harmonic/commit/5eb1604644457191d7de88940497818a4fd78e9b))

## [2.18.1](https://github.com/mintopia/harmonic/compare/v2.18.0...v2.18.1) (2026-09-23)


### Bug Fixes

* **service:** strip dev manifest before installing a systemd version ([e84172a](https://github.com/mintopia/harmonic/commit/e84172a8592fd02cb8282d52c605afb97373a7b4))

## [2.18.0](https://github.com/mintopia/harmonic/compare/v2.17.0...v2.18.0) (2026-09-22)


### Features

* add epic detail timeline ([062785a](https://github.com/mintopia/harmonic/commit/062785a63627f310faa0afa854ac1b68be3ff600))
* **config:** add Claude Opus 5.5 to the Claude harness catalog ([ae1c286](https://github.com/mintopia/harmonic/commit/ae1c286e0696a7676f78d45ae7bda6ab4ef8f078))
* **config:** add GPT-6 Sol and GPT-6 Luna to the Codex harness catalog ([b0fb44e](https://github.com/mintopia/harmonic/commit/b0fb44e2640cfdcd094697f78c1900ae343bf20e))
* **epics:** complete all-direct epics in place without an integration branch ([31c4bfc](https://github.com/mintopia/harmonic/commit/31c4bfce96173fbc6e893a851ebd62c420d71336))
* **escalation:** step-aware Accept and fresh-Attempt Reject (ADR-0038) ([4299984](https://github.com/mintopia/harmonic/commit/4299984de9b2faaead77a8b95ac314fb7689f4b4))
* **git-visibility:** re-enable branch retirement visibly + task-level events for no-Attempt actions ([941e9dd](https://github.com/mintopia/harmonic/commit/941e9dde675f4a1d02c6374ce72e87388a1ef240))
* **git-visibility:** record every worktree/branch/commit side effect as a lifecycle row ([8d56129](https://github.com/mintopia/harmonic/commit/8d561299d932af84824052fd62b2514af6846332))
* **merge:** reconcile a moved base instead of asserting its SHA (ADR-0040) ([3069ecb](https://github.com/mintopia/harmonic/commit/3069ecb38a4fd17a2d20e115040aeffcd3c661b8))
* show integrating epic board bands ([18ac5c1](https://github.com/mintopia/harmonic/commit/18ac5c1edbc9c38e4ec64d28d1d3fba9558e4f4c))
* surface epic integration lifecycle events ([dc1692e](https://github.com/mintopia/harmonic/commit/dc1692edc5dab81268ad5c5e1e5ad6917c9f8f02))
* **web:** filter the graph by epic ([58b2bcc](https://github.com/mintopia/harmonic/commit/58b2bccdd30a8c2deb38f688aa1bb75882255edd))


### Bug Fixes

* avoid chown in user systemd installs ([f2194ca](https://github.com/mintopia/harmonic/commit/f2194cafeb623d386ab6c622ab668b88cdd9f86b))
* **build:** accept undefined taskEvents under exactOptionalPropertyTypes ([5b82c94](https://github.com/mintopia/harmonic/commit/5b82c94c3858745657f622a214069cfd720bc6a2))
* **config:** match OpenAI's current API prices and context windows ([d7dc202](https://github.com/mintopia/harmonic/commit/d7dc202fec664954a0d672b4f74a34cb85cbe3db))
* **epics:** in-place build stage sublabel says done, not merged ([18afd93](https://github.com/mintopia/harmonic/commit/18afd93562c5c60e12b7424eab7131eaa19a9e75))
* **epics:** in-place status keys off member modes, not branch existence ([0e830f5](https://github.com/mintopia/harmonic/commit/0e830f5c87f52fa81db1d9b08e68703b91bd8ae0))
* **epics:** recheck branch retirement when an Epic integration succeeds ([2960d76](https://github.com/mintopia/harmonic/commit/2960d76ea8cdda8185668b3cc3b2343e760f2437))
* **epics:** scope isInPlace to its own Workspace's tracker refs ([82534a6](https://github.com/mintopia/harmonic/commit/82534a678db972a215b1741387c63683b99f5624))
* **epics:** scope isInPlace's caller by workspace id, not task workingDir ([2b79b86](https://github.com/mintopia/harmonic/commit/2b79b861ab6f15774e40787dca1199bb6cbd3342))
* **git:** keep the leading status column when parsing porcelain output ([a2916e9](https://github.com/mintopia/harmonic/commit/a2916e945dba80b366678352897d528dc55eda1b))
* green the test failures the build error had masked ([8d46111](https://github.com/mintopia/harmonic/commit/8d46111d3932f438b276ee68f985410facb52457))
* install systemd code through current symlink ([c468387](https://github.com/mintopia/harmonic/commit/c468387c87ea627c1ecfc89b435d13b2dde277ae))
* install versioned service package root ([d017520](https://github.com/mintopia/harmonic/commit/d0175204533078bf9e17b3a077bb4b5a7e5ce484))
* isolate epic branch retirement ([3fdd835](https://github.com/mintopia/harmonic/commit/3fdd8357e20ca7c57ca1520209aa168c4514a7eb))
* isolate merge policy worktrees ([b92f670](https://github.com/mintopia/harmonic/commit/b92f6702b29a21d45d966974a946e4646ca4aec0))
* isolate merge policy worktrees ([13eb9c3](https://github.com/mintopia/harmonic/commit/13eb9c32ebd11906fd770d1ffc5daf0c0ef7a40c))
* **merge:** escalate instead of spinning on a non-race ref-write failure ([b211b4f](https://github.com/mintopia/harmonic/commit/b211b4f193afe5ed006bf86027e7195227c6ad60))
* **merge:** fall back to keeping a path when its checkout sync fails ([9ffab2d](https://github.com/mintopia/harmonic/commit/9ffab2dbe39cbeadf6221c217c77026c1944f586))
* **merge:** sync a dirty base checkout without clobbering or blocking ([905ab56](https://github.com/mintopia/harmonic/commit/905ab564a2ebea9e2122b3811a4030fa4c3b4ac4))
* omit undefined detail in isolated merge conflict result ([a9a025b](https://github.com/mintopia/harmonic/commit/a9a025b2330856c1a53bb7582489ba3e9d26a2ed))
* preserve systemd current path detection ([0c2eee4](https://github.com/mintopia/harmonic/commit/0c2eee43a03abf6f82f0cce9fc205899bccafd3e))
* report upgrade progress from server state ([d21a5c0](https://github.com/mintopia/harmonic/commit/d21a5c08f56d16c2ff55fc06932302d2df9fa5f4))

## [2.17.0](https://github.com/mintopia/harmonic/compare/v2.16.0...v2.17.0) (2026-09-21)


### Features

* **about:** reveal a scrolling musical stave on hover ([f6c09c2](https://github.com/mintopia/harmonic/commit/f6c09c28765222ad7a80e232cb7c714a8bba80d0))
* **about:** swap easter-egg melodies to Dies Irae and Toccata ([806f383](https://github.com/mintopia/harmonic/commit/806f383be93298d93e6a93f7a937e0d8454c2a4e))


### Bug Fixes

* **execution:** keep a failed attempt's implementation step failed ([fbdb704](https://github.com/mintopia/harmonic/commit/fbdb70415ad070dc89687c80222152c4e995056b))
* **execution:** snapshot a reused worktree before rebasing ([861dc0d](https://github.com/mintopia/harmonic/commit/861dc0dd669a8c7b1e8b25102aad91e989b517ea))
* **web:** show an attempt's pinned model, not the token-dominant one ([eedacea](https://github.com/mintopia/harmonic/commit/eedacea1552783c3688bc43788f089f7a5bb6d10))

## [2.16.0](https://github.com/mintopia/harmonic/compare/v2.15.0...v2.16.0) (2026-09-20)


### Features

* **about:** float muted note motes behind the treble clef ([c6913c8](https://github.com/mintopia/harmonic/commit/c6913c846ee3f8600c6a82441f3e91b7e6d9bc2b)), closes [#680](https://github.com/mintopia/harmonic/issues/680)


### Bug Fixes

* **jev-gate:** accept a pre-joined --mode value in parseArgs ([4dbf186](https://github.com/mintopia/harmonic/commit/4dbf1861c153a1035840d77ce64b49b82992cb80))

## [2.15.0](https://github.com/mintopia/harmonic/compare/v2.14.0...v2.15.0) (2026-09-20)


### Features

* add ai_slop as a 9th Jev rubric category ([cbc8421](https://github.com/mintopia/harmonic/commit/cbc8421c2467bb1184b07b996932f046c0dccb04))
* add Jev quality gate script for the verify stage ([98337bb](https://github.com/mintopia/harmonic/commit/98337bbd92e7a453875cc2986b7a746c00c3d3dc))
* fail/warn/pass zone bands behind Jev report graphs ([dc45ad7](https://github.com/mintopia/harmonic/commit/dc45ad7c50a82986b17a4b8b83c17ebce3e57cc0))
* **jev-gate:** drop duplication, decouple confidence from scoring, redesign report ([290a505](https://github.com/mintopia/harmonic/commit/290a5054d7e0800cdd2c68ff9a054c2de557ed93))
* **jev-gate:** rewrite rubrics as single-dimension in-file questions ([ad6576a](https://github.com/mintopia/harmonic/commit/ad6576a0c64be37a58d314507df5e544128ce9c7))
* **jev-gate:** sharpen rubrics to what a single file can answer ([bcfb6f6](https://github.com/mintopia/harmonic/commit/bcfb6f698b941e84f3eab01505cb5e40e869c97c))
* **jev-gate:** split categories into sub-questions with min/mean aggregation ([7491fe2](https://github.com/mintopia/harmonic/commit/7491fe2fb20e1bd2c1d5decffe411d3f38f3ea65))
* **jev-gate:** write the HTML report by default ([71bef5b](https://github.com/mintopia/harmonic/commit/71bef5beb2608a03515e2249753b21747c203cde))
* per-metric change graphs — colour the change, grey the project ([46f3282](https://github.com/mintopia/harmonic/commit/46f3282421b78884ceaeb473bad96c0bfdb91d09))
* render Jev report scatter charts with Chart.js (CDN) ([6311aa8](https://github.com/mintopia/harmonic/commit/6311aa835d03399453ecd3b96e536272c2e28ab3))
* replace confidence weighting with an Unsure zone ([babf533](https://github.com/mintopia/harmonic/commit/babf533dc3a3a1dcdb4a602d3160b5530c393a1b))
* shared async-resource hook, migrate swallowed-fetch sites ([#654](https://github.com/mintopia/harmonic/issues/654)) ([50b0c11](https://github.com/mintopia/harmonic/commit/50b0c112e0d2caf4bb01cbde681a4f4a25c1c740))
* verifier overlays, configurable critic timeout, and Jev gate upgrades ([fd8b017](https://github.com/mintopia/harmonic/commit/fd8b0170a85f4d7fd6e53bdc9635dd6d8c6643ba))


### Bug Fixes

* bound event-loop and memory use in execution I/O ([3a0237d](https://github.com/mintopia/harmonic/commit/3a0237d66728ab97296ba8d3dea9238ea27d6e92)), closes [#652](https://github.com/mintopia/harmonic/issues/652)
* deny WebSocket write access by default, drop token-in-query-string ([3023e33](https://github.com/mintopia/harmonic/commit/3023e3351d1640b94a19651f85c1d35a621f7dc5)), closes [#648](https://github.com/mintopia/harmonic/issues/648)
* drop narration comment and correct a false doc claim ([#677](https://github.com/mintopia/harmonic/issues/677)) ([27ea2e3](https://github.com/mintopia/harmonic/commit/27ea2e3176cb020a97a62388aa9bf6da0350947d))
* drop narration comments flagged by comment-check on [#665](https://github.com/mintopia/harmonic/issues/665) refactor ([ccca1fa](https://github.com/mintopia/harmonic/commit/ccca1fad8cbc1ae955d93788936eff47f9c99304))
* eliminate silent catch blocks with a shared log-then-flag helper ([9e526ea](https://github.com/mintopia/harmonic/commit/9e526eabadc96671942758eed70c598c8d00120a)), closes [#655](https://github.com/mintopia/harmonic/issues/655)
* gate schema-sync clean-break on a real constraint violation, not any error ([1e6060d](https://github.com/mintopia/harmonic/commit/1e6060d6cce28d3dccdac4e1e13a35d3fa42df90)), closes [#650](https://github.com/mintopia/harmonic/issues/650)
* harden untrusted values reaching the filesystem and subprocesses ([7176f14](https://github.com/mintopia/harmonic/commit/7176f1434dd586cbe450804bc38d65262fa04e8f)), closes [#649](https://github.com/mintopia/harmonic/issues/649)
* human-readable settings save errors in the save bar ([adaedda](https://github.com/mintopia/harmonic/commit/adaedda21ce0c4da340bcfaea4b3c42cf4c6b430))
* Jev report uses full browser width, graphs cap at 4 per row ([2fcf381](https://github.com/mintopia/harmonic/commit/2fcf381f6fefce3f81f7aa6b0d2866583febf408))
* **jev-gate:** remediate failing baseline files and teach testability rubric production roles ([3975dc0](https://github.com/mintopia/harmonic/commit/3975dc0f52abeaf39ad49295584cfb09e6508b14))
* **jev-gate:** work the baseline warnings — logging, retry backoff, targeted refactors ([48f3543](https://github.com/mintopia/harmonic/commit/48f35431d8267dfe6b37554efbcc09531a1440ef))
* keep stats worker alive on malformed input, cap heavy-read probe ([5ba5fb1](https://github.com/mintopia/harmonic/commit/5ba5fb1b610d460b1a4b0032d921b3586bdd7dbb)), closes [#651](https://github.com/mintopia/harmonic/issues/651)
* **openapi:** make the snapshot deterministic by pinning UUID-valued defaults ([f59f365](https://github.com/mintopia/harmonic/commit/f59f36533df23db765676052134e903f1cc08cb4))
* roll back optimistic steering turns and surface fetch failures correctly ([a29c1af](https://github.com/mintopia/harmonic/commit/a29c1afbaf3270cab4479aa243091ec49bf416c5))
* stop dropping spaces in verification command args ([#677](https://github.com/mintopia/harmonic/issues/677)) ([2f8214c](https://github.com/mintopia/harmonic/commit/2f8214c341599c7c419b9ee6706063bf975f50f2))
* surface oversized files in Jev gate instead of dropping them ([#675](https://github.com/mintopia/harmonic/issues/675)) ([4be003f](https://github.com/mintopia/harmonic/commit/4be003fd5bfad25bdbb0923cf44d5d8549b2dd5f))
* surface oversized files in Jev gate instead of dropping them ([#675](https://github.com/mintopia/harmonic/issues/675)) ([7155f0f](https://github.com/mintopia/harmonic/commit/7155f0f0f3e7db422c563434d0665857caa65be5))
* tidy critic runtime-field layout (harness/model/timeout in one row) ([29e7a39](https://github.com/mintopia/harmonic/commit/29e7a39fc46ce990de70668e360d56981c93f3b5))
* type-check story API stub against the real API surface ([6357500](https://github.com/mintopia/harmonic/commit/635750025cf0e6d0200fc4e5edeff8d75e408d6d)), closes [#666](https://github.com/mintopia/harmonic/issues/666)
* update docs site logo and favicon to treble clef ([4977d05](https://github.com/mintopia/harmonic/commit/4977d0562b0ae837668d7f17d19ca710360f1517))
* update workspace verification intro copy for additive overlays (ADR-0037) ([c301b40](https://github.com/mintopia/harmonic/commit/c301b4002433dca9b86ecf3ef0577c27738ea8ce))
* zone bands follow the weighted (confidence×score) zones, not raw score ([5774f3f](https://github.com/mintopia/harmonic/commit/5774f3f6a7185e20e425f2cd552795330e0b6ef7))

## [2.14.0](https://github.com/mintopia/harmonic/compare/v2.13.0...v2.14.0) (2026-09-17)


### Features

* treble-clef logo and redesigned About dialog ([1b3b5b4](https://github.com/mintopia/harmonic/commit/1b3b5b446943125502e25fc01fde31919d7a155e))


### Bug Fixes

* correct conversation start, systemd PATH, and global running count ([d231b0d](https://github.com/mintopia/harmonic/commit/d231b0d3ae25128d5cb5e022bdc80f42d9aad155))
* operator Accept merges the candidate as-is without re-verifying ([a798997](https://github.com/mintopia/harmonic/commit/a798997d1ca4019c86fefc5d764d537087428b7a))

## [2.13.0](https://github.com/mintopia/harmonic/compare/v2.12.2...v2.13.0) (2026-09-17)


### Features

* add About overlay behind the top bar's ? icon ([a83b685](https://github.com/mintopia/harmonic/commit/a83b6851106686feec67f6163b592bcbd439e58d))


### Bug Fixes

* always offer the About overlay's upgrade regardless of banner dismissal ([bc6a92d](https://github.com/mintopia/harmonic/commit/bc6a92d9fd8c0933f10218ff35e6d50fe148b423))
* keep the global dashboard reachable with a single workspace ([832a71b](https://github.com/mintopia/harmonic/commit/832a71b0b3b3dfe9efd83f6b3eb2bdcebf030a31)), closes [#635](https://github.com/mintopia/harmonic/issues/635)
* opencode contextTokens ignores in-flight zero-token message ([da833be](https://github.com/mintopia/harmonic/commit/da833be35d7148c06b46f4476274f5400258b94a))
* put the ticket ref on the Drive Prompt's skill invocation line ([a5cf9c5](https://github.com/mintopia/harmonic/commit/a5cf9c595974951a8146ca705140d44fd067bc0e))
* restore global settings icon to the top bar ([f90b888](https://github.com/mintopia/harmonic/commit/f90b888ed2384047464437696af0b208f382f79c)), closes [#636](https://github.com/mintopia/harmonic/issues/636)

## [2.12.2](https://github.com/mintopia/harmonic/compare/v2.12.1...v2.12.2) (2026-09-16)


### Bug Fixes

* create and chown the service data directory before install ([a4fc106](https://github.com/mintopia/harmonic/commit/a4fc1062814d1d9627b4fad0257cdcd1d9085c99))
* default the homepage to the sole workspace, link dashboard workspaces ([fa9f96e](https://github.com/mintopia/harmonic/commit/fa9f96eaac53404d1b98b20e02247cade6b070c6))

## [2.12.1](https://github.com/mintopia/harmonic/compare/v2.12.0...v2.12.1) (2026-09-16)


### Bug Fixes

* don't watch the filesystem root on a fresh service install ([50538a5](https://github.com/mintopia/harmonic/commit/50538a52c3f976dd239006938e7322ff84d709eb))
* seed no Workspace on a fresh install, anchor the service cwd ([d68b8cf](https://github.com/mintopia/harmonic/commit/d68b8cf7f5f5eb12a88b1bc2de0845bf96615bad))

## [2.12.0](https://github.com/mintopia/harmonic/compare/v2.11.0...v2.12.0) (2026-09-16)


### Features

* add conversation command picker ([fb7ac2b](https://github.com/mintopia/harmonic/commit/fb7ac2b605d41851d4564224a29cb1aa8e37dde0))
* add per-harness permission mode settings ([7fd48fc](https://github.com/mintopia/harmonic/commit/7fd48fcde2dfd77ec9f08444dfa44832f3b942a0))
* audit unattended permission mode selection ([326b090](https://github.com/mintopia/harmonic/commit/326b090b6b302215751a52c402fe9c99b4134d7a))
* configure harness permission modes ([264a6a4](https://github.com/mintopia/harmonic/commit/264a6a4c4c5cc564e0764a9ea385f76f73363b44))
* expose advertised conversation commands ([72512d9](https://github.com/mintopia/harmonic/commit/72512d9c559354e66cb60dcb86cc711d4d4e1362))
* fold requeue into reject ([e59300c](https://github.com/mintopia/harmonic/commit/e59300c6c55252e77fbd44f42a36d8ce257ec5d9))
* rework workspace colour control, nav groups, and docs link ([97dfe3f](https://github.com/mintopia/harmonic/commit/97dfe3f77f0212bfaffb6cf2be6488c4b393caa7))
* warm conversation session when composer opens ([f719e20](https://github.com/mintopia/harmonic/commit/f719e203d56fc212cdab4681a13897471b32398a))


### Bug Fixes

* correct commandPrefix REST exposure, Copilot mode order, resume query ([2d7512c](https://github.com/mintopia/harmonic/commit/2d7512ca3ad8acb1f8398544f69a2528c17e6d4d))
* distinguish permission mode fallback in timeline ([656a48e](https://github.com/mintopia/harmonic/commit/656a48e98ed191cf392d17d1af7ab51e0aa506ec))
* honor install user for systemd ([a3df9ed](https://github.com/mintopia/harmonic/commit/a3df9ed79ddb36f65dd84304b58d9338442e107b))
* map Copilot ACP permission modes ([90596b9](https://github.com/mintopia/harmonic/commit/90596b97ea7ac120a96f048f51423e369f45f1d6))
* record default permission mode fallback ([ee4892b](https://github.com/mintopia/harmonic/commit/ee4892b4acaeae963cdf96bc40f5dd4ca7c2864c))
* scope activity task attempts by workspace ([696ca78](https://github.com/mintopia/harmonic/commit/696ca7834d0d5e24c6c8cef5ed43bd44d718d2e7))
* share pending conversation creation ([2e07c2f](https://github.com/mintopia/harmonic/commit/2e07c2f9f72579dcb760d32afe2dbcf3c8293a3e))

## [2.11.0](https://github.com/mintopia/harmonic/compare/v2.10.0...v2.11.0) (2026-09-15)


### Features

* add global dashboard ([c9c2b8b](https://github.com/mintopia/harmonic/commit/c9c2b8ba19af07771f89cbbcaec87c7cdc87ea63))
* add global stats workspace breakdown ([3f07daa](https://github.com/mintopia/harmonic/commit/3f07daa255724b28acbd030a67c1048eb883e952))
* add global tickets table ([d39bc1f](https://github.com/mintopia/harmonic/commit/d39bc1f55f3279e0c17fc060eafb3ed0a993e6d7))
* add global timeline view ([576ab30](https://github.com/mintopia/harmonic/commit/576ab30f9bf32f7539435ed83babcfd46f30af4e))
* add init.d service backend ([52e7772](https://github.com/mintopia/harmonic/commit/52e7772421d99fb402337ca5b25a583ce52dc596))
* add no-guidance Requeue and fix escalated-task accept UX ([4be9d22](https://github.com/mintopia/harmonic/commit/4be9d2221f6ed2e35385ecfd62ce5123c8a729e4))
* add scope path routing foundation ([831cc21](https://github.com/mintopia/harmonic/commit/831cc214ee0f1fd266c3c8e8b52c949ae3e6b9e2))
* add service manager CLI seam ([356ad04](https://github.com/mintopia/harmonic/commit/356ad04231838a47270ea4759f92c19585761646))
* add service manager CLI seam ([3a9166c](https://github.com/mintopia/harmonic/commit/3a9166c9483521bf82735e83a308d600757ae60c))
* add systemd service backend ([f478779](https://github.com/mintopia/harmonic/commit/f478779cecfb4d01dc1199a482686821b82f5e6b))
* add workspace colors and switcher badges ([0f02f0c](https://github.com/mintopia/harmonic/commit/0f02f0ca02db65e6448815e3b4258af63a953a37))
* extend the wall-clock guardrail of a running task ([9144d85](https://github.com/mintopia/harmonic/commit/9144d85ad1dfa9a6d201e18151389834f015d932))
* hand upgrades to systemd ([c66b76a](https://github.com/mintopia/harmonic/commit/c66b76abf9ce3d3e45f30888a2575657d03d3297))
* reset wall-clock guardrail on resume and allow steering a paused task ([11a9e0e](https://github.com/mintopia/harmonic/commit/11a9e0e71757e053680488073afd1c89ddb21702))
* scope activity and operations by workspace ([b7a9aa2](https://github.com/mintopia/harmonic/commit/b7a9aa2ca046cc575561a730f89b7be0c291cd0b))


### Bug Fixes

* add workspace HSL color picker ([d04fab5](https://github.com/mintopia/harmonic/commit/d04fab5d9078958c328053f32bc733831e471e05))
* await chokidar ready so the workspace watcher is live before sync returns ([10db38c](https://github.com/mintopia/harmonic/commit/10db38ca16fbc034265fab5d037e870c6ed34093))
* converge workspace color schema ([8f28cd6](https://github.com/mintopia/harmonic/commit/8f28cd6408935a8958aede7f37b3efd849e2e0a7))
* log discarded git-status and workspace-diff failures ([665b240](https://github.com/mintopia/harmonic/commit/665b2407dae5898afaee7ab28c66838bc7091c50))
* nudge dark status color collisions ([af614e3](https://github.com/mintopia/harmonic/commit/af614e383820458500bbf20942fd24ce8923fa8f))
* regenerate workspace color OpenAPI schema ([af4382e](https://github.com/mintopia/harmonic/commit/af4382e00b995170502d247408d6626b42239c32))
* serialize logged git error to a string attribute ([6263423](https://github.com/mintopia/harmonic/commit/6263423d9bf208a2293dd417cd149b4c0fa4365b))
* show onboarding empty state when a fresh instance has no workspaces ([3e2eb79](https://github.com/mintopia/harmonic/commit/3e2eb798174d7e2c0f812a04d68293349925bb4d))
* show workspace color accessibility feedback ([c6caaa2](https://github.com/mintopia/harmonic/commit/c6caaa2cd2f77b8a14dc9e6a76bfc12d80867f31))
* stabilize firehose tests against races from earlier same-type messages ([7c9aded](https://github.com/mintopia/harmonic/commit/7c9adedf9650aee99fc61e7cac50c508499a1243))
* stop UI overflow on Files and guardrail dialog at narrow widths ([da9bf09](https://github.com/mintopia/harmonic/commit/da9bf096d9909ff6360ff4a4f3f94e697d7184e4))

## [2.10.0](https://github.com/mintopia/harmonic/compare/v2.9.2...v2.10.0) (2026-09-14)


### Features

* add source control panel actions ([5787faa](https://github.com/mintopia/harmonic/commit/5787faaf51e3ed15bd7597d1f5a25b97bc712303))
* add workspace files browser ([2a91cc1](https://github.com/mintopia/harmonic/commit/2a91cc189890954a11028d92089e121932fb3549))
* colour workspace files by git status ([ace3e38](https://github.com/mintopia/harmonic/commit/ace3e38c96d28cbf4395b52fb92db8153e46678d))
* exclude workspace directories from file tree ([bee4e9c](https://github.com/mintopia/harmonic/commit/bee4e9c8ed7ee8a544aa8c196a468f7cb2e3cf87))
* make workspace files editable ([9b4c360](https://github.com/mintopia/harmonic/commit/9b4c360da8915d29625b7cdbd4e4e6f057e7d71b))
* preview workspace media files ([987c3f3](https://github.com/mintopia/harmonic/commit/987c3f38171479b2a7e60264b184ce3e6b80dba1))
* rework the Files view into a keyboard-navigable in-app IDE ([a1b5a40](https://github.com/mintopia/harmonic/commit/a1b5a40258ad1c6113df2f43a30b88ffdc20a0a1))
* watch workspace files live ([da92f25](https://github.com/mintopia/harmonic/commit/da92f25c346b59d9d16cd91ee5000b2689dc895e))


### Bug Fixes

* allow mobile pages to scroll ([ca99c7a](https://github.com/mintopia/harmonic/commit/ca99c7ac114b42bb053a2f94fe1448de066fcce7))
* harden workspace file writes ([e5150ea](https://github.com/mintopia/harmonic/commit/e5150ea8f1fd8799819048bbdd7fab5d63b7a3f5))

## [2.9.2](https://github.com/mintopia/harmonic/compare/v2.9.1...v2.9.2) (2026-09-14)


### Bug Fixes

* **timeline:** anchor zoom on the readout so live runs stay in view ([aa38fd2](https://github.com/mintopia/harmonic/commit/aa38fd27479587973dfde9e078507e7e93efa4ec))
* **timeline:** anchor zoom on the readout so live runs stay in view ([bac037a](https://github.com/mintopia/harmonic/commit/bac037a457473d4fa6d4c9ec1a1cd3427dcd096f))

## [2.9.1](https://github.com/mintopia/harmonic/compare/v2.9.0...v2.9.1) (2026-09-13)


### Bug Fixes

* **timeline:** keep the scrub surface alive when a window is empty ([ce193f0](https://github.com/mintopia/harmonic/commit/ce193f01e077a62c0aa33253278564bf26ab263c))

## [2.9.0](https://github.com/mintopia/harmonic/compare/v2.8.0...v2.9.0) (2026-09-13)


### Features

* **skills:** add /pre-release prep checklist ([d87f68f](https://github.com/mintopia/harmonic/commit/d87f68f34fb7abb684e81874e92785b923b5e1ea))
* **timeline:** zoom + pan the fleet timeline instead of fixed ranges ([887d0a8](https://github.com/mintopia/harmonic/commit/887d0a8a36b7f8607bb572de0eb973683ace11a9))
* **upgrade:** settle an armed upgrade after relaunch onto the new version ([028ccbd](https://github.com/mintopia/harmonic/commit/028ccbde5b67536c42c55a9e0aeba3d2dd2957f8))
* **web:** make the operator console usable on mobile ([be623ec](https://github.com/mintopia/harmonic/commit/be623ec139377fd75c37225f737a13a03e6c9d98))


### Bug Fixes

* **board:** decay session warmth from lastActiveAt, not now ([2a82132](https://github.com/mintopia/harmonic/commit/2a8213204ae96931ff1357b6c298f6dc9cbd4a8a))
* **conversations:** reach the resumable-ended composer, plus pre-release polish ([0ca193a](https://github.com/mintopia/harmonic/commit/0ca193a1ca227975002d301c0ef23d8a45024fb9))
* **conversations:** resume an ended conversation from its stored session ([1b28c5f](https://github.com/mintopia/harmonic/commit/1b28c5f101ff7566428ee9a53543dd661cb22fc9))
* **conversations:** show selected harness in prompt ([3b6ea81](https://github.com/mintopia/harmonic/commit/3b6ea81158ecb4519e21b17979103ead79753446))
* retain pending permission prompts for late subscribers ([cc9c13c](https://github.com/mintopia/harmonic/commit/cc9c13c966bbdf338764c4279204986cfc8c3377))
* **test:** restore COMPOSER source read dropped in epic/571 merge ([4a6eb24](https://github.com/mintopia/harmonic/commit/4a6eb248516b9945ecf41079a32f1e7b1a15f30b))
* **ui:** improve mobile conversations ([7b33b01](https://github.com/mintopia/harmonic/commit/7b33b010b3f082c33a8bfb7c063a85bf9093e319))

## [2.8.0](https://github.com/mintopia/harmonic/compare/v2.7.0...v2.8.0) (2026-09-12)


### Features

* **conversations:** match the Conversation Experience mockups ([13c45b2](https://github.com/mintopia/harmonic/commit/13c45b2c7d1cf6e98c7ff9ab754ffa212090678a))
* **settings:** ordered, named, drag-reorderable verifier lists ([046aa84](https://github.com/mintopia/harmonic/commit/046aa845aa569ed9dc341f707534a44c83e458ee))
* **ui:** add fleet Timeline, unify page headers, reorder rail ([849e232](https://github.com/mintopia/harmonic/commit/849e232ec7c8c46ce646ff95d99a58c89a440d29))
* **ui:** drop breadcrumb bar, slim conversation header ([5400733](https://github.com/mintopia/harmonic/commit/54007334beb8ab50aabf66dcaef573cfd774204e))
* **ui:** split ready hue to azure, add subtle depth, refine board cards ([437fe27](https://github.com/mintopia/harmonic/commit/437fe27bddd118ba6be3b876e1db3a2fa0824501))


### Bug Fixes

* **conversations:** tidy the new-conversation compose form ([2df5eba](https://github.com/mintopia/harmonic/commit/2df5eba3c40d8fcad5869d41339e8fbec7f42560))
* **settings:** address review of the verifier-list editors ([c24693d](https://github.com/mintopia/harmonic/commit/c24693dd5115f6273d147c3f10ae6c4761618a0e))
* **ui:** repair mobile layouts, guard verifier removal, fix stale critic test ([40c5534](https://github.com/mintopia/harmonic/commit/40c55341df383e0d0b24a3ae96f2a4979b4d5baa))

## [2.7.0](https://github.com/mintopia/harmonic/compare/v2.6.0...v2.7.0) (2026-09-11)


### Features

* add automatic conversation permissions ([2afdd4c](https://github.com/mintopia/harmonic/commit/2afdd4c810eb1cb0b007f938e31742007f759208))
* add conversations workspace view ([7d2e258](https://github.com/mintopia/harmonic/commit/7d2e258e385a8561fa7f76fb4c55d519777f39cd))
* add rich transcript tool cards ([413ff89](https://github.com/mintopia/harmonic/commit/413ff890c7ce9d75350c068eb68db8fdb965bd14))
* add scheduled npm update checks ([0116719](https://github.com/mintopia/harmonic/commit/011671901e0e79e9fe2085079dfbca6d376c871d))
* add update banner ([a6e1131](https://github.com/mintopia/harmonic/commit/a6e1131dda0dbf323d32b8f6310405011f4efe65))
* **config:** add Fable 5.1, GPT Astra, Muse Spark, DeepSeek V4.1 Flash ([3a7fcaf](https://github.com/mintopia/harmonic/commit/3a7fcaffa3064f1706d1864c1621a7439279231c))
* detect distribution mode at boot ([fdbc6f4](https://github.com/mintopia/harmonic/commit/fdbc6f428079b7ad8c5f2bab5ea4c0f095f81eec))
* perform armed in-place upgrade swap ([8388f5f](https://github.com/mintopia/harmonic/commit/8388f5f554f54207317c8dc5dca2b1df4c7fd0d4))
* render ACP edit diffs in transcripts ([ad8e400](https://github.com/mintopia/harmonic/commit/ad8e4003143e083d90253382ee72724b970f4c89))
* **resume:** move the continue-vs-fresh choice into a resume dialog ([957cd41](https://github.com/mintopia/harmonic/commit/957cd41b6ccb24f865829cc533bf1284bdd2f6df))
* **upgrade:** arm and quiesce updates ([ef6e57c](https://github.com/mintopia/harmonic/commit/ef6e57cbad4d5c851d0b8654d6d12eb16c6f9f11))
* **web:** add conversation context drawer ([d581e66](https://github.com/mintopia/harmonic/commit/d581e661fafb767a68ebad470e83d1b384ab5795))
* **web:** add favicon using the Harmonic mark ([0c6282c](https://github.com/mintopia/harmonic/commit/0c6282cd323f2f7b8eee5e70f6d2787548b7b62c))
* **web:** highlight markdown and diffs ([36ff40e](https://github.com/mintopia/harmonic/commit/36ff40e3979c6716870e21b3692e9af1ddcb8a63))


### Bug Fixes

* cold-resume conversations after restart ([3fc2509](https://github.com/mintopia/harmonic/commit/3fc25098463fcfd800ea669c1ccb98b8949403ee))
* **conversation:** use responder names in copy ([2bd6242](https://github.com/mintopia/harmonic/commit/2bd6242b5c1583954bd36d88b4129042c408684c))
* make conversation transcripts follow smartly ([660f34d](https://github.com/mintopia/harmonic/commit/660f34d509867aad5b3de3d8890c2042b38c02a8))
* **resume:** key the preview fetch on the task, not the loader identity ([f7d44a0](https://github.com/mintopia/harmonic/commit/f7d44a08afbaba6b0d4561675badd66b89d699e0))
* retain closed unintegrated epics on board ([0f18f28](https://github.com/mintopia/harmonic/commit/0f18f285cfee7c596c3b7f5c6880bd028bb89cef))
* scope conversation deep links to workspace ([25a1fc3](https://github.com/mintopia/harmonic/commit/25a1fc35298957ca5ee222abee1e3ef1c48c65d3))
* **tracker:** demote structural epic mirrors ([f2acfd1](https://github.com/mintopia/harmonic/commit/f2acfd1ef81a955b2d69c06629d4491b86a83747))
* **upgrade:** keep Update Check tests independent of the release version ([3c52a84](https://github.com/mintopia/harmonic/commit/3c52a84866adc677c0bd76fb154c1cb3835ab131))
* **upgrade:** satisfy build and OpenAPI checks ([25a3888](https://github.com/mintopia/harmonic/commit/25a38880cfcb1b91e0e9c0eabcac2ca01fae8e07))
* widen verification settings ([d50dcf5](https://github.com/mintopia/harmonic/commit/d50dcf546d4dd31931846636aa51807977f1204c))

## [2.6.0](https://github.com/mintopia/harmonic/compare/v2.5.0...v2.6.0) (2026-09-10)


### Features

* **conversation:** expose usage and command details ([f130ec0](https://github.com/mintopia/harmonic/commit/f130ec02c043c9d4856944d6094ac30b2067b4e4))


### Bug Fixes

* expose epic verification output ([f5653a1](https://github.com/mintopia/harmonic/commit/f5653a1af8e5f8bb400396bf6d7c9766ce153f3e))
* rebuild schema tables with definition drift ([3520ec0](https://github.com/mintopia/harmonic/commit/3520ec01ec212c505b3995016c1ae2da4a82e1a4))
* stream verification and steering updates ([49e8d53](https://github.com/mintopia/harmonic/commit/49e8d538fbcc3296d13d02fc226e9557d5943311))

## [2.5.0](https://github.com/mintopia/harmonic/compare/v2.4.0...v2.5.0) (2026-09-10)


### Features

* **settings:** restructure verification settings and unify prompt-editor placeholders ([5d3d258](https://github.com/mintopia/harmonic/commit/5d3d258f1a4a831e6c212d6386b17069c63449c8))


### Bug Fixes

* **test:** rename {body} to {description} in epic-resolve fixture and Drive doc ([b978e56](https://github.com/mintopia/harmonic/commit/b978e5608f1c8d6ed20f43fbc9f94362473c159d))

## [2.4.0](https://github.com/mintopia/harmonic/compare/v2.3.0...v2.4.0) (2026-09-09)


### Features

* add task critic prompt variants ([6f53546](https://github.com/mintopia/harmonic/commit/6f535466ef3e36063cb663b7b0a18c94202ecd5d))
* **epics:** add attempt ownership ([3c17d98](https://github.com/mintopia/harmonic/commit/3c17d985e35dbfe5b09738bedb1b4484f976a95b))
* **epics:** run and display epic attempts ([5a893f7](https://github.com/mintopia/harmonic/commit/5a893f7734aff69b4241d5b780520fac857481af))
* **epics:** verify and resolve in the epic worktree ([eb91bc8](https://github.com/mintopia/harmonic/commit/eb91bc85699c1d50b3672293832c3dd05c7037da))
* resume escalated epic attempts ([7980b9e](https://github.com/mintopia/harmonic/commit/7980b9e65dec49eae25ae4a9890d56d2a7218af8))
* run task verification stages in place ([ef6ee3e](https://github.com/mintopia/harmonic/commit/ef6ee3ecdc1d1c92bf6a3c770cae524dd4197efa))
* **settings:** add staged verification editors ([fe4b47c](https://github.com/mintopia/harmonic/commit/fe4b47c135b64456c4edb1da120d1d4cd4ad4044))
* show epic verifier stage status ([ef0850f](https://github.com/mintopia/harmonic/commit/ef0850f8b63f517030f6cd2a1ac76b64be72df22))
* show individual verifier steps ([3a262e9](https://github.com/mintopia/harmonic/commit/3a262e92171e1f8b507c202a489d185d2bc8ea99))
* **verification:** stage verifier configuration ([fa20b6f](https://github.com/mintopia/harmonic/commit/fa20b6fb7b004ccabba3533e22403b3bf36759bb))


### Bug Fixes

* approve conversation permissions via ACP outcome envelope ([159d3c6](https://github.com/mintopia/harmonic/commit/159d3c666ee06f21e6947a56c269a463741d5791))
* **epics:** omit absent prompt fields ([9d716b4](https://github.com/mintopia/harmonic/commit/9d716b428c59229d4a50876307f6054f6ef2a7af))
* green the staged-verification CI failures ([4f4bc76](https://github.com/mintopia/harmonic/commit/4f4bc7680c559487da363f85698dbe885b675353))
* keep single verifier tabs visible ([41a16f2](https://github.com/mintopia/harmonic/commit/41a16f2dd26acf03b41865b27d2776868beb731f))
* select verifier by step identity ([8d28693](https://github.com/mintopia/harmonic/commit/8d286932804a74ac93be3018575f2643c6a44f2c))
* **web:** close hairline gaps in lifecycle stepper connector line ([f24a66e](https://github.com/mintopia/harmonic/commit/f24a66e08f7cfd72528b3d5bc1d00dd6725783c8))
* **web:** stream attempt transcript live without a hard refresh ([06ca098](https://github.com/mintopia/harmonic/commit/06ca098f9817936fc0eb4a19b240d0296e2cb695))

## [2.3.0](https://github.com/mintopia/harmonic/compare/v2.2.0...v2.3.0) (2026-09-08)


### Features

* **cli:** add a version command ([6b8c7c4](https://github.com/mintopia/harmonic/commit/6b8c7c44a6d2b75bce27420b26023a3ea973eb7f))
* **tracker:** detect free-tier GitLab epics and blocked-by sections ([eef78c6](https://github.com/mintopia/harmonic/commit/eef78c6a0331eb91ecec7b3f02d30f0a6a3d0e8a))

## [2.2.0](https://github.com/mintopia/harmonic/compare/v2.1.0...v2.2.0) (2026-09-08)


### Features

* **conversation:** render markdown and answer agent questions in chat ([01146ba](https://github.com/mintopia/harmonic/commit/01146ba777704e8a6e7618d87e3ced6ae479ccc8))


### Bug Fixes

* **acp:** guard harness-exit promise against unhandled rejection on shutdown SIGKILL ([83da0f0](https://github.com/mintopia/harmonic/commit/83da0f0f48a7168094c22045620feb8810cce5ff))
* **conversation:** advertise elicitation form capability as an object ([5c2c3ea](https://github.com/mintopia/harmonic/commit/5c2c3ea32693aedc0b94debd0d108c128e2561db))
* **conversation:** scroll the question form body, pin its actions ([2276114](https://github.com/mintopia/harmonic/commit/2276114b18e03ce03db77ccdde2c4750b7286b6c))
* **settings:** don't dim baseline fields on the global settings surface ([5028960](https://github.com/mintopia/harmonic/commit/50289604e059bb92bf666f4c61bcec0e32b464d6))

## [2.1.0](https://github.com/mintopia/harmonic/compare/v2.0.0...v2.1.0) (2026-09-07)


### Features

* add harness discovery capabilities ([4895edf](https://github.com/mintopia/harmonic/commit/4895edf74a459c933ba46e03b465d71998e1dfeb))
* add resume warmth countdown UI ([914dd87](https://github.com/mintopia/harmonic/commit/914dd8786a443d6be8057345f84f0281174e6a8a))
* add worktree inventory API ([99c5f44](https://github.com/mintopia/harmonic/commit/99c5f444025fdcb1e87f8b6cf4757028235d0946))
* **api:** parent filter on GET /api/tasks for Epic children ([#411](https://github.com/mintopia/harmonic/issues/411)) ([f13cc07](https://github.com/mintopia/harmonic/commit/f13cc076b8a6de8345bf3dbc06e0afe96c78131e))
* **api:** resolve any epic (incl. closed) from GET /api/epics/:ref ([#409](https://github.com/mintopia/harmonic/issues/409)) ([6467e01](https://github.com/mintopia/harmonic/commit/6467e01544bf4ad1628e5b7ceb63e906f20aa3f6))
* collect OpenCode native usage ([287b04d](https://github.com/mintopia/harmonic/commit/287b04d3e82668d9b371f6e3b2c56a78b8f32170))
* **config:** add baseline config layering ([9c0cad1](https://github.com/mintopia/harmonic/commit/9c0cad1a20ccc4247953f25cc9d125fc76dc96d8))
* **config:** add per-harness model catalogs ([d46e648](https://github.com/mintopia/harmonic/commit/d46e648fbe8fbcb89dc4a08a4751fbef57557f78))
* **db,epics:** converge the schema on boot; finished Epics leave the Board ([2cad0a9](https://github.com/mintopia/harmonic/commit/2cad0a9a0b69a07729a8952bba92255c335a3304))
* **drive:** route Map-Epic children to /wayfinder {mapRef} ([#440](https://github.com/mintopia/harmonic/issues/440)) ([62a4200](https://github.com/mintopia/harmonic/commit/62a4200ebfe86fae8d90543c309d2e576dad46e3))
* **epics:** capture merge-commit + member snapshot at Epic integration ([#438](https://github.com/mintopia/harmonic/issues/438)) ([dc8072b](https://github.com/mintopia/harmonic/commit/dc8072b793550a04fa29bf89a47519fe6ee5a61b))
* **epics:** close the Epic's tracker issue on completion ([#442](https://github.com/mintopia/harmonic/issues/442)) ([60a4c2c](https://github.com/mintopia/harmonic/commit/60a4c2c8a48bdd2eb04e201606c885b1dbb781f4))
* **epics:** resolve historical Epics from the stored record ([#439](https://github.com/mintopia/harmonic/issues/439)) ([086b770](https://github.com/mintopia/harmonic/commit/086b7704414396311c1ee0c9cdca3dc9d98cec41))
* **epics:** stored Epic spine populated on scan ([#437](https://github.com/mintopia/harmonic/issues/437)) ([0958da6](https://github.com/mintopia/harmonic/commit/0958da6829f29816ed49052740191a6b8482fd28))
* **epics:** surface historical Epics on the Board and Tasks list ([#439](https://github.com/mintopia/harmonic/issues/439)) ([0613918](https://github.com/mintopia/harmonic/commit/0613918e739ac52896632828fb7e562b5c5eade3))
* **epics:** whole-Epic diff on the Epic surface ([#441](https://github.com/mintopia/harmonic/issues/441)) ([e56ab17](https://github.com/mintopia/harmonic/commit/e56ab175f024d4c22b262e1200db1bdbc722b078))
* lane subagent transcripts, name tool calls, surface verification live ([0940d53](https://github.com/mintopia/harmonic/commit/0940d53fcd4b15b898368b99a81c37c6096ef433))
* **opencode:** discover local providers and models ([ac39677](https://github.com/mintopia/harmonic/commit/ac39677af76b1afa26fc8f9e6869960da551ecfd))
* render activity as read-only fleet lanes ([744dcfe](https://github.com/mintopia/harmonic/commit/744dcfef52ded510f68d7bd12c6247084eafcf49))
* show direct subagent lanes on activity ([14c59f4](https://github.com/mintopia/harmonic/commit/14c59f47b092c59c4218e932ab6be416bc5a0e25))
* show host load average in the header ([3c5651e](https://github.com/mintopia/harmonic/commit/3c5651e3f45705c38c1112a46663364912a132b9))
* **skills:** add read-only comment-check for the critic ([4469470](https://github.com/mintopia/harmonic/commit/446947066824fae5fbfefc23a3d9ffbaa74ae3d1))
* **stats:** attempt-activity heatmap on the fleet Stats page ([1c7d746](https://github.com/mintopia/harmonic/commit/1c7d74639d801c290ee4e3efafb6be576b6db8bf))
* **stats:** epic-scoped stats aggregation ([#410](https://github.com/mintopia/harmonic/issues/410)) ([377d0b7](https://github.com/mintopia/harmonic/commit/377d0b7945c4285262ea1036e3d3db25b4d009b8))
* **stats:** flow & throughput cards on the fleet Stats page ([#402](https://github.com/mintopia/harmonic/issues/402)) ([fee23d1](https://github.com/mintopia/harmonic/commit/fee23d1659ce0dec0c0f802d344ef0db91d04ef6))
* **stats:** task-grain, verification, guardrail & per-workspace aggregates (ADR-0014) ([60486d6](https://github.com/mintopia/harmonic/commit/60486d62e7848785f1fc68ad46d34854f925fa5b)), closes [#401](https://github.com/mintopia/harmonic/issues/401)
* **stats:** Verification & escalation card on the fleet Stats page ([#403](https://github.com/mintopia/harmonic/issues/403)) ([87c3dee](https://github.com/mintopia/harmonic/commit/87c3dee3bf83e3b3b3b8d958d9fd585f68c42658))
* **stats:** warm categorical token-class colour ramp (ADR-0014, [#407](https://github.com/mintopia/harmonic/issues/407)) ([33e1653](https://github.com/mintopia/harmonic/commit/33e165378cc94c4e4f889d4f0ffe706e4f09e6ef))
* **stats:** where-the-spend-goes workspace leaderboard ([#404](https://github.com/mintopia/harmonic/issues/404)) ([04d1484](https://github.com/mintopia/harmonic/commit/04d1484dfc7772ae61e2430da1385ae5435c925f))
* surface merge status live, live-update detail pages, critic for native tasks ([4700e6e](https://github.com/mintopia/harmonic/commit/4700e6ef6da6b2ac4efdcd327fe20b2bd5b02c86))
* **tasks:** source Tasks-list epic rows from the derived-epic model ([#418](https://github.com/mintopia/harmonic/issues/418)) ([82a8689](https://github.com/mintopia/harmonic/commit/82a8689c898a8db7248088d4ee0309aa9babd8e9))
* **ticket:** add per-Attempt Output-tokens-by-tool card ([#406](https://github.com/mintopia/harmonic/issues/406)) ([3ea12eb](https://github.com/mintopia/harmonic/commit/3ea12ebcb8c8d67ffa31dc27016c097a9cab6897))
* **tracker:** epic identification = top-level container ([#416](https://github.com/mintopia/harmonic/issues/416)) ([4364778](https://github.com/mintopia/harmonic/commit/4364778c29d67729a35174af0644a2b809e5a8ab))
* **tracker:** non-tombstoning demotion of mirrored epic Tasks ([#417](https://github.com/mintopia/harmonic/issues/417)) ([f23410c](https://github.com/mintopia/harmonic/commit/f23410c4049a86b1ee023ac0980cfc566c01c88b))
* **tracker:** recognize the `epic` label as a mirror container ([#415](https://github.com/mintopia/harmonic/issues/415)) ([09da54a](https://github.com/mintopia/harmonic/commit/09da54a56991d51224c46fbc14cc32abecde7acc))
* unify manual session resume ([b088a2b](https://github.com/mintopia/harmonic/commit/b088a2bd99478a590743027cecdf5fef4d77e9a1))
* **web:** accessibility and honest-copy sweep ([#458](https://github.com/mintopia/harmonic/issues/458)) ([b4b4e4c](https://github.com/mintopia/harmonic/commit/b4b4e4c25d182fd90ec96b3c769791ff69abd6c4))
* **web:** add harness discovery model picker ([fffda9a](https://github.com/mintopia/harmonic/commit/fffda9a6a4585f9674d02b989f8c4c8dd0349f19))
* **web:** collapsible closed-tasks section in the main-board Epic band ([d13062c](https://github.com/mintopia/harmonic/commit/d13062c8496736f971fd43875b27e1b6f29a29e5))
* **web:** detail-page rails drive the URL; Epic page gets a rail ([c5ee7c8](https://github.com/mintopia/harmonic/commit/c5ee7c873e3c4a5e90096fc1ed0b7bca00f9f749))
* **web:** Epic summary page ([#412](https://github.com/mintopia/harmonic/issues/412)) ([820c6ed](https://github.com/mintopia/harmonic/commit/820c6ed1af1b2dfd93b50950ec8eaeb1a4839481))
* **web:** in-progress members + status pips inside the Epic board band ([3965c4f](https://github.com/mintopia/harmonic/commit/3965c4fab720b6fdc7074980d64a6112b7473fd7)), closes [#422](https://github.com/mintopia/harmonic/issues/422)
* **web:** keep integrating Epics on the board with integration progress bar ([e9f0885](https://github.com/mintopia/harmonic/commit/e9f08854d3d15147dd958e3761e3de6aeb18917f)), closes [#424](https://github.com/mintopia/harmonic/issues/424)
* **web:** preview the native-task critic variant in Settings ([0a907a6](https://github.com/mintopia/harmonic/commit/0a907a6d4f5336e03024d2751679fdaaa23c4093))
* **web:** rename Table→Tasks, fix Epic rows, warm Stats token breakdowns ([b55e79c](https://github.com/mintopia/harmonic/commit/b55e79c483e21e88b1b1b9b567cf27f104207cce))
* **web:** route epic navigation via a tested focusedSurface seam ([#413](https://github.com/mintopia/harmonic/issues/413)) ([228813a](https://github.com/mintopia/harmonic/commit/228813abcad2cc9617754dc0074d66ea4c1c8243))
* **web:** show the prompt sent on the Implementation and Review subpages ([2154e62](https://github.com/mintopia/harmonic/commit/2154e624a8263ea3a63f3528194a245e830fedc3))
* **web:** spanner/cog settings icons, Tasks multi-select filters + Updated column, graph fixes ([ddfbc09](https://github.com/mintopia/harmonic/commit/ddfbc09827eb2dab08ed769882ece070a14593fc))
* **web:** unify ticket identity across listing views ([#456](https://github.com/mintopia/harmonic/issues/456)) ([392e131](https://github.com/mintopia/harmonic/commit/392e131f1f4c7d1070bc37b96d48d4a6578d6874))


### Bug Fixes

* **a11y:** resolve WCAG 2.1 AA sweep from issue [#472](https://github.com/mintopia/harmonic/issues/472) ([f20f278](https://github.com/mintopia/harmonic/commit/f20f278f61e038252ee03581c9046fe5b8a535b4))
* **afk:** Accept verifies the candidate first; force-Accept as-is override ([aa4a335](https://github.com/mintopia/harmonic/commit/aa4a335741814e6b51ed0f92c9aafa11c4b9f6d1))
* **afk:** bound the ACP prompt turn so a lost response ends the turn ([1699bc3](https://github.com/mintopia/harmonic/commit/1699bc379036e1b4ec2129cee422233dffd78a4c))
* **afk:** review the candidate, not the base, in the agent critic ([3212c30](https://github.com/mintopia/harmonic/commit/3212c305288a68bf5411fdc335f88136dbdefa21))
* **afk:** settle a merged Task done at boot so it is never re-picked ([e270c27](https://github.com/mintopia/harmonic/commit/e270c270fd7444766a96e61147dde2fdf186ff38))
* clear Sessions and scheduled jobs when deleting a Workspace ([5245fde](https://github.com/mintopia/harmonic/commit/5245fdefbd97ec4a563acd36ca282bc599af041f))
* commit file-backed tracker closes to base instead of orphaning them ([35df4ef](https://github.com/mintopia/harmonic/commit/35df4ef297f0223996df64dcd3935beb5c9dde4b))
* **config:** complete model catalog migration ([caf3f5c](https://github.com/mintopia/harmonic/commit/caf3f5c6069c1592b89fbe870cc9f792c2de3bb5))
* **config:** derive session warmth from harness catalog ([e420331](https://github.com/mintopia/harmonic/commit/e420331bc245cfd630d9cb1d093f29656af8d843))
* **config:** harden per-harness model catalog ([49f9d43](https://github.com/mintopia/harmonic/commit/49f9d434b2f5282e1c6ef469146e10ab0dda5bec))
* **config:** make baseline the sole defaults source ([3323a44](https://github.com/mintopia/harmonic/commit/3323a44fc37d27d019fac7be413947439fc3803b))
* **config:** preserve Claude cache warmth ([a9beb0c](https://github.com/mintopia/harmonic/commit/a9beb0c2c2e61c8a55e2e709d3787cb8340e3638))
* **config:** read compatibility prompts from baseline ([3c2161b](https://github.com/mintopia/harmonic/commit/3c2161bc1c3adbeddf850f59eee1153f79656f8f))
* **config:** remove retired cache TTL compatibility ([02e44ef](https://github.com/mintopia/harmonic/commit/02e44ef551e799e9d9ca91a1ae23f9a26dce68c5))
* Epic 496 review follow-ups (permission alert, dock, dead code) ([34974d3](https://github.com/mintopia/harmonic/commit/34974d3a45b4d077eafbd0544eca8fd9e59add7e))
* **epic:** surface epic-refresh outcomes instead of discarding them ([5c777f3](https://github.com/mintopia/harmonic/commit/5c777f3347caf015372c84475ccdff2764de936f))
* **execution:** let the critic judge a no-change finish; show the real escalation reason ([be25c6a](https://github.com/mintopia/harmonic/commit/be25c6ae4b8e6939d0aaef1876d27d4bad818142))
* **execution:** make agent lifecycle signals terminal and prompt ([9b56a6a](https://github.com/mintopia/harmonic/commit/9b56a6aa78c0a5df751d23a8ccb538e697d24285))
* **execution:** resume a warm Session from the dispatch worktree, not task.workingDir ([4817575](https://github.com/mintopia/harmonic/commit/48175754259ba05efe3514c4ff728301b7867e8e))
* **honesty:** surface disabled verifier state, gate progress bar on attempt evidence, fire ungated warning ([#470](https://github.com/mintopia/harmonic/issues/470)) ([a0d35bf](https://github.com/mintopia/harmonic/commit/a0d35bf05f996cfc47f1d1a071d999aa5d575e74))
* include node types in web typecheck ([24cf3a0](https://github.com/mintopia/harmonic/commit/24cf3a04080120f71d177ed49d5b1d46452951f5))
* label the running critic by its own harness and weave merge steps into the timeline ([7c08650](https://github.com/mintopia/harmonic/commit/7c08650e76d39b7f94bb96877df1f2a8a61ce42c))
* launch ACP adapters via node to survive non-executable npx bins ([2203d69](https://github.com/mintopia/harmonic/commit/2203d69f155936cd5b94a34ddf20a0c16ef5e8e8))
* log unhandled 500s to the server log ([e39a96e](https://github.com/mintopia/harmonic/commit/e39a96e7f1ff20ea91016c42a9020be1c3e6b6d6))
* OpenCode unattended auto-approve and durable transcripts ([a7c406f](https://github.com/mintopia/harmonic/commit/a7c406f38f8e2f84c77b8eca4059b1b4b47a0450))
* pin compatible TypeScript compiler ([53a809e](https://github.com/mintopia/harmonic/commit/53a809e65c7c52da15b7d3cd057bc0a3a6a16ca5))
* **recovery:** finish a merged-but-`ready` Task on boot; record ADR-0020 ([9a12f3d](https://github.com/mintopia/harmonic/commit/9a12f3d04545cdca026449b9617692e7b2e21c4d))
* **reliability:** isolate harness process groups + transactional schema-sync ([#471](https://github.com/mintopia/harmonic/issues/471)) ([dadcd8d](https://github.com/mintopia/harmonic/commit/dadcd8d464407424a4b4f6ddb9bf7d4113413070))
* repair pricing import paths broken by the [#445](https://github.com/mintopia/harmonic/issues/445)/[#446](https://github.com/mintopia/harmonic/issues/446) merge ([96c4b67](https://github.com/mintopia/harmonic/commit/96c4b6761d5ab14151d43fb7c6d73372074fb8db))
* **runner:** pin resolved defaults onto a task when it is claimed ([16ccabc](https://github.com/mintopia/harmonic/commit/16ccabc40e3b6bf458c5ae4e5fb9c2fbe03adcfe)), closes [#480](https://github.com/mintopia/harmonic/issues/480)
* **ticket:** draw the agent-vs-subagent donut when no subagents ran ([fd308d4](https://github.com/mintopia/harmonic/commit/fd308d45f6722d1d16bebf737fcaab5f64f24688))
* **ticket:** show all planned Attempt Step tabs before they start ([f8ce9af](https://github.com/mintopia/harmonic/commit/f8ce9af6e113a0c78a2b7ba56dd2f5b1d6716ec2))
* **ticket:** show the critic session by default on the Review tab ([103e145](https://github.com/mintopia/harmonic/commit/103e1456c6772b343165c9318861c4104f8c21d9))
* **tracker:** stop mirrored re-polls firing a task_changed firehose ([44a6be7](https://github.com/mintopia/harmonic/commit/44a6be7e703dfe6e1bcc6a7643685ee213bed1c4))
* **ui:** unify state colour so done stops rendering two greens ([#454](https://github.com/mintopia/harmonic/issues/454)) ([e1bb9ca](https://github.com/mintopia/harmonic/commit/e1bb9cad391413cef867c3f0bab3264ea933ec2b))
* **verification:** critic reads the ticket first, judges a no-change finish on it ([5ebbc3a](https://github.com/mintopia/harmonic/commit/5ebbc3a8cf3e764713d151c897d72e180c98183a))
* **verify:** provision node_modules in the detached verify worktree ([0f76cd7](https://github.com/mintopia/harmonic/commit/0f76cd7176ecb73f170f160a072702724e5ddc59))
* **verify:** restore dependencies in disposable worktrees ([c860d1a](https://github.com/mintopia/harmonic/commit/c860d1adb35ab70639e9959ce7a8192439eb393e))
* **verify:** symlink node_modules in disposable worktrees ([36f1661](https://github.com/mintopia/harmonic/commit/36f166100d50e0110e630584716bab2a9a6fb71b))
* **web:** count changed lines from --numstat, not the --stat bar graph ([38543d2](https://github.com/mintopia/harmonic/commit/38543d230cf5ce347629a650ed8b3260de93a33e))
* **web:** don't present keyboard-unreachable Board cards as clickable ([5fa135f](https://github.com/mintopia/harmonic/commit/5fa135f43780def832ec35f6f3e3291f22dc3ad1))
* **web:** full closed-ticket cards, uniform Epic pips, ready≠merged colour ([372e6b2](https://github.com/mintopia/harmonic/commit/372e6b24398251780da3b6509b987674c18521d7))
* **web:** give the Tasks-list ID column room for the dual ticket identity ([c3749e7](https://github.com/mintopia/harmonic/commit/c3749e7716e4b83f480d3dacdb39eff244bf5928))
* **web:** render EpicIntegrationBar in the board Epic band, not a missing component ([fd0d61a](https://github.com/mintopia/harmonic/commit/fd0d61a8d245162c43f2c028efebfb5c899c0cb1)), closes [#424](https://github.com/mintopia/harmonic/issues/424)
* **web:** resume-offer gating, paused status colour, pause controls polish ([55b806c](https://github.com/mintopia/harmonic/commit/55b806cce1c9ad5bfd24253beb1709322a7a0426))
* **web:** retire board epic-focus, make the Epic summary page the one Epic surface (ADR-0017) ([2613c0b](https://github.com/mintopia/harmonic/commit/2613c0b098a4bec83f0942f804a332b75fd89f16))
* **web:** silence exhaustive-deps in useScrollToPanel ([3203870](https://github.com/mintopia/harmonic/commit/32038701cf8a0b180940c6fc976bf84cbd91c43d))
* **ws:** restore mount-time load for firehose subscribers ([3a69187](https://github.com/mintopia/harmonic/commit/3a691874dc2e5388753cf01a3a4cf074636bafd8))
