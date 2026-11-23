# OpsPilot — Roadmap

I built OpsPilot in eight phases: six for the system itself, a seventh for the console once
everything behind it worked, and an eighth for the engineering around it: CI, tests for
the agent loop and the executor, and DORA metrics. Each phase lists what it delivers and
its exit criteria, then a verification note with what was checked and what it showed. IDs
such as `DS-5` refer to [REQUIREMENTS.md](REQUIREMENTS.md), which defines what "done"
means.

| Phase | Theme | Status |
|-------|-------|--------|
| 1 | Foundation: demo system, Kubernetes, observability | Done |
| 2 | Incident core: ingestion, correlation, changes, timeline, topology, UI shell | Done |
| 3 | AI investigation and root-cause analysis | Done |
| 4 | Knowledge: runbook RAG and incident memory | Done |
| 5 | Remediation: approval, execution, verification | Done |
| 6 | Postmortems, hardening and public deployment | Done |
| 7 | Console: navigation, replay, insights, team, live notifications | Done |
| 8 | Engineering: CI, agent-loop and executor tests, action registry, DORA metrics | Done |

---

## Phase 1 — Foundation

**Goal:** a realistic production system to break, fully observable and running on local
Kubernetes.

- [x] Repository layout, root scripts and conventions
- [x] Demo shop with `gateway`, `checkout`, `payments`, `inventory` and `loadgen` — DS-1 to DS-4
- [x] Failure scenarios S1–S4 and `reset` — DS-5
- [x] minikube environment with one-command up and down — DS-6
- [x] OpenTelemetry Collector, Prometheus, Alertmanager, Loki, Tempo, Grafana and kube-state-metrics — OB-1, OB-2
- [x] Alert rules and the Grafana service-health dashboard — OB-3, OB-4

**Exit criteria:** every scenario fires its alert within 3 minutes, `reset` returns
everything to green within 5 minutes, and Grafana shows all four services.

**Verification (2026-09-25, minikube, Kubernetes 1.34):**

| Scenario | Root-cause alert firing after | Also firing | Back to green after `reset` |
|----------|-------------------------------|-------------|-----------------------------|
| S1 `bad-deploy` | `HighErrorRate` checkout, 124 s | `HighErrorRate` gateway | 59 s |
| S2 `memory-leak` | `MemoryNearLimit` inventory, 140 s | none | 43 s |
| S3 `payments-latency` | `HighLatency` payments, 107 s | `HighErrorRate` checkout and gateway, `HighLatency` checkout and gateway | 123 s |
| S4 `traffic-spike` | `WorkerPoolSaturated` payments, 134 s | `HighErrorRate` and `HighLatency` on payments, checkout and gateway | 144 s |

- DS-1 and DS-2: a checkout trace covers all four services in 11 spans, and the error log
  of a failed checkout is found again in Loki through its trace id.
- DS-4: 2 replicas per service, probes and limits on every container, and
  `revisionHistoryLimit: 10`. No pod restarted or was OOM-killed during the runs.
- OB-2: `traces_service_graph_request_total` has every edge, including `user → gateway`.
- OB-4: Grafana's Prometheus, Loki and Tempo datasources pass their health checks, and the
  dashboard is provisioned.

---

## Phase 2 — Incident core

**Goal:** alerts turn into incidents with full context, and the UI shows them live.

- [x] `apps/server`: Express API, config, MongoDB connection and data models (on MongoDB Atlas M0)
- [x] Sign-in with roles and a seeded admin — SE-1, SE-2
- [x] Alertmanager webhook with a shared secret — IN-1
- [x] Correlation engine and incident lifecycle — IN-2, IN-3
- [x] Kubernetes change tracker for Deployments and warning events — IN-4
- [x] Incident timeline — IN-5
- [x] Dependency graph and blast radius from service-graph metrics — IN-6
- [x] Live updates with Server-Sent Events — IN-7
- [x] `apps/web`: design system, app shell, overview, incident list and incident detail
  (timeline, topology, metrics) — UI-1 (partial), UI-2 to UI-5
- [x] Unit tests for correlation, blast radius and timeline merging — QA-1 (partial)

**Exit criteria:** S1 and S3 each produce exactly one incident whose timeline and blast
radius are correct, and the UI updates without a refresh.

**Verification (2026-09-25):**

- IN-1: a webhook call with a wrong token gets `401` and nothing is stored.
- IN-2: S1 produced one incident (checkout and gateway alerts). S3 produced one incident, INC-2,
  whose five alerts on payments, checkout and gateway arrived within the same second.
- IN-3: incidents move `open → investigating` when the AI starts and are resolved by responders
  or automatically after 5 quiet minutes. Illegal transitions are refused.
- IN-4: in S1 the timeline shows `checkout 1.4.1 → 1.4.2` (change-cause "release 1.4.2") at
  16:31:52 and the rollout finishing 9 s later, before the first alert at 16:33:46.
- IN-5: one timeline merges changes, Kubernetes events, alerts, status changes and AI runs.
  Repeated probe warnings fold into single entries with a count (×14, ×9…).
- IN-6: for INC-2 the map marks payments as the likely origin, with checkout and gateway
  impacted and the failing calls animated.
- IN-7: the new-incident banner, status line and service board updated live, without a refresh.
- UI: overview, incident list (with `j`/`k`/Enter) and incident detail, in dark and light themes
  and at 375 px. Every chart has a legend, a crosshair tooltip, keyboard reading and a table view.
- QA-1 (partial): 50 unit tests pass (`npm test`), and `npm run lint` is clean.
- Atlas (2026-09-26): the first runs used a local MongoDB. Moving to Atlas only took the connection
  string. On Atlas, S1 opened INC-1 after 132 s, and its timeline showed the deploy before the
  first alert. The AI named checkout / `bad_deploy` in 3 model calls.

---

## Phase 3 — AI investigation and RCA

**Goal:** every incident gets an evidence-backed root-cause analysis.

- [x] Gemini provider adapter with retries, backoff and a quota budget — C-4, AI-4
- [x] Telemetry tools: PromQL, LogQL, trace search, change history, workload status — AI-2
- [x] Investigator agent with a bounded loop and schema-validated output — AI-1, AI-3
- [x] Evidence model that links each claim to its query and result — AI-3
- [x] Streaming investigation view in the UI — AI-5
- [x] Scenario evaluation run recorded in `docs/evaluation.md` — AI-6, QA-5

**Exit criteria:** the correct root cause is ranked first for S1–S4 (at least 4 of 5 runs
each).

**Verification (2026-09-26, `gemini-3.5-flash-lite`):**

- AI-6: 18 of 20 runs ranked the right service and cause first: S1 5/5, S2 4/5, S3 4/5,
  S4 5/5. Both misses named the right service with the wrong cause type
  (`resource_saturation` instead of a leak or a slow dependency). [evaluation.md](evaluation.md)
  now holds the later run with the Phase 5 agent.
- AI-1: each incident was investigated automatically about a minute after it opened, and the
  incident moved to `investigating`. "Investigate again" starts a manual run.
- AI-2 and AI-3: findings cite evidence ids that the validator checks against what was actually
  queried. The UI opens each citation to show its tool, arguments and the exact result.
- AI-4: the 20 investigations used 98 model calls in total (5 on average, 12 at most) and took
  2–90 s each. When the primary model is overloaded or out of quota, the investigation hands
  over to the fallback model, and the new model starts with all the evidence collected so far.
- AI-5: steps stream into the incident page while the investigation runs.

---

## Phase 4 — Knowledge

**Goal:** OpsPilot uses runbooks and remembers past incidents.

- [x] Runbook corpus: 8 runbooks in [`runbooks/`](../runbooks) — KN-1
- [x] Chunking, local embeddings (transformers.js) and the Atlas vector index — KN-1, C-5
- [x] Runbook retrieval in the agent and on the incident page — KN-2
- [x] Incident memory and similar-incident search — KN-3, KN-4
- [x] Runbook browser page — KN-5

**Exit criteria:** incidents show relevant runbook sections, and a repeated S1 finds its
earlier occurrence.

**Verification (2026-09-26, MongoDB Atlas M0, `Xenova/all-MiniLM-L6-v2`):**

- KN-1: 8 runbooks cover every alert rule and every cause type. Unit tests check that each one
  parses, fits the embedding model's input, and only names alerts that exist in the Prometheus
  rules. They are split into 44 chunks, embedded on the server's CPU (the model loads in
  about 5 s, and a query takes about 7 ms), and stored with the `runbook_chunks` index. On
  restart only changed files are embedded again. Atlas built both indexes on the free tier
  in under 40 s.
- KN-2: an incident is described by the service it starts in and that service's own symptoms,
  the other services affected, and the net changes to it in the 30 minutes before. Once the
  root cause is known, it is added, and only runbooks written for that cause type are searched.
  Every investigation opens with this runbook search, and its findings can cite the result.
  On S3 the AI also searched the runbooks on its own and cited them (E9).
- Retrieval checks against the real incidents picked the wording. For chunks: title, heading
  and the section's prose put the right runbook first in 8 of 9 test queries, and adding the
  alert names dropped that to 6. For incidents: listing every symptom in firing order found
  the right runbook first for 7 of the 9 incidents, and missed both S4 ones. There the
  saturation alert fires last, behind the errors it causes upstream. Describing the starting
  service's own symptoms first finds it for all 9, and every incident page shows the
  runbook for its scenario.
- KN-3: every resolved incident is stored in `incident_memory` with its symptoms, the changes
  before it, the root cause, and what fixed it. The fix is the net change made while its
  alerts were firing, or else the resolver's note. Changes are netted, so a release rolled
  back inside the window counts as nothing. Only changes on the service where the incident
  starts describe it. Before that, leftover deploys and rollbacks from earlier scenarios made
  unrelated incidents look 70–80% alike. The postmortem is added in Phase 6 (PM-3).
- KN-4: S1 run a second time opened INC-2, which lists INC-1 first, with "bad deploy in
  checkout" as the cause and "checkout 1.4.2 → 1.4.1" as the fix. The AI saw it before its own
  conclusion and cited it (E5) next to the deploy (E4) and the error logs (E7), in 2 model
  calls. Across INC-1 to INC-9, every repeat lists its earlier occurrence first at 92–98%.
  Look-alikes with another cause (S3 and S4 both slow payments down) appear lower, at 77–83%.
  Unrelated incidents stay below the 0.65 cut-off: at most 0.57.
- KN-5: the Runbooks page searches by meaning ("pods keep dying" finds the crash-loop
  runbook, 63–77%). It keeps the search in the URL, highlights the linked section, and works
  at 375 px and in both themes. It loads separately, which keeps the main bundle at 398 kB.
- AI-6 still holds with the Phase 4 agent. A check of one run per scenario
  (`npm run evaluate -- --runs 1 --report …`) got 4 of 4 right, at 100% confidence, in 2 to 7
  model calls each (INC-10 to INC-13). The full five-run evaluation was repeated in Phase 5,
  after the agent changed again.

---

## Phase 5 — Remediation

**Goal:** approved fixes run safely against Kubernetes and are verified.

- [x] Action catalog (rollback, restart, scale) with parameter validation — RM-1
- [x] Action recommendation from the RCA and runbooks — RM-2
- [x] Approval workflow and audit log — RM-3, RM-5
- [x] Least-privilege executor service account — RM-4
- [x] Post-action verification against SLIs — RM-6
- [x] Approval, execution and verification UI, plus the audit log page — UI-1
- [x] Tests for action validation and verification — QA-1

**Exit criteria:** RM-7 passes for all four scenarios through the UI.

**Verification (2026-09-26):**

- RM-1: the catalog is the only way to change the cluster. Proposals are checked by a strict
  schema, which refuses any other action, extra parameters, service names that aren't
  Deployment names, and replica counts outside 1–6. Each proposal is then planned against the
  cluster as it is, so an unknown service is refused as well (422). Before an approved fix
  runs, the plan is worked out again: a rollback or scale-up whose Deployment has changed
  since the proposal is refused instead of run.
- RM-2: when an investigation finds the root cause, OpsPilot proposes the fix on its own. It
  gives the reason from the root-cause analysis and links the runbook section that explains
  the fix: runbooks now name that section in their front matter, and the tests check that it
  exists. The model sizes a scale-up itself (validated, 1–6). A cause the model suggests no
  fix for falls back to what its runbooks recommend.
- RM-3: only a responder can approve or reject, and a rejection needs a reason. Approving
  asks once more, spelling out what will happen. A second approval of the same fix gets 409.
  Approving moves the incident to `mitigating`.
- RM-4: `kubectl auth can-i --as=system:serviceaccount:shop:opspilot-executor` says yes only
  to get, list, watch and patch Deployments and patch their scale in `shop`. It says no to
  update, create or delete, to pods, exec, secrets and ReplicaSets, to other namespaces,
  and to anything cluster-wide. Reading what a rollback goes back to uses OpsPilot's separate
  read-only credentials. The executor's token comes from a service-account Secret that
  `npm run cluster:up` copies into `.env`.
- RM-5: every proposal, approval, rejection, start, rollout, verification and outcome is an
  audit record with who, when, parameters and outcome. Records are chained by SHA-256. The
  model refuses any update or delete, and the page shows whether the chain is intact. Tests
  show that an edited, removed or reordered record breaks the chain, and so does an edit
  whose own hash was recomputed.
- RM-6: after the rollout, OpsPilot measures the incident's services every 20 s for three
  minutes. Only the last minute decides: error rate at most 5%, p95 at most 1 s, memory at
  most 80% and processor connections at most 90% busy, the same limits as the alert rules.
  A failed check sends the incident back to `investigating`.
- RM-6 failing for real: the first S4 scale-up (INC-17, payments 2 → 4) failed its check at
  11% errors and a 2.4 s p95, and the incident went back to `investigating`. The two new pods
  took about 1 request/s each, while the two old ones took about 20 and rejected charges.
  Checkout kept its connections to payments open, and Kubernetes balances connections, not
  requests. The shop's services now close a connection after 50 requests
  (`demo/src/lib/service.js`), so callers reconnect and new pods get their share.
- RM-7, through the UI, approving as a responder in the browser. Every fix was verified:

  | Scenario | Incident | Fix | Rolled out | After the check |
  |----------|----------|-----|------------|-----------------|
  | S1 `bad-deploy` | INC-19 | roll back checkout 1.4.2 → 1.4.1 | 19 s | checkout and gateway 0% errors, p95 about 0.24 s |
  | S2 `memory-leak` | INC-15 | restart inventory | 17 s | inventory memory 12% of its limit, 0% errors |
  | S3 `payments-latency` | INC-16 | restart payments | 17 s | payments p95 from 2.4 s to 0.24 s, 0% errors |
  | S4 `traffic-spike` | INC-18 | scale payments 2 → 4 | 8 s | 0% errors and 72% of processor connections busy while the surge was still on |

  OpsPilot proposed each fix itself, with the runbook section for it. On S1 the proposal was
  rejected with a reason, and a responder proposed the same rollback from the form and
  approved it. That audit trail reads proposed → rejected → proposed → approved → started →
  rolled out → verifying → verified. Before these runs, S1 was also taken through the API
  (INC-14). That covered the refusals: an unknown service (422), 9 replicas (400), and a
  second approval (409). The audit chain was intact at 38 records afterwards.
- UI-1: the incident page has a remediation panel. It shows the proposal with its reason
  and runbook link, a confirmation that says what will happen, reject with a reason,
  "Propose a different fix", the rollout's progress, and a live table of measurements
  against their limits. The timeline has a "Fixes" filter, and the audit log is its own page
  (`g a`), with filters and the chain's status.
- QA-1: 94 unit tests pass, 22 of them new: action validation, choosing the revision to roll
  back to, when a rollout is finished, recommendations, the verification verdict, fixes on
  the timeline, and the audit chain.
- AI-6, with the Phase 5 agent, which now also sizes a scale-up. This is the full evaluation
  in [evaluation.md](evaluation.md): every scenario meets 4 of 5, and the AI was right
  every time it got to answer.
  - 17 of the 19 runs the script scored were right, all at 95–100% confidence (INC-20 to
    INC-38).
  - The other two were lost to a network outage on the laptop: DNS for the Atlas cluster
    failed for about ten minutes. INC-24's automatic investigation couldn't start, and
    INC-25's failed with "fetch failed".
  - The 20th run was stopped before the script scored it. Its incident, INC-39, finished
    anyway and was right (payments / `resource_saturation`, 95%, 2 model calls).
- The outage showed a gap: an automatic investigation that failed to start was never tried
  again, and neither was one whose wait was cut short by a server restart. A sweep every
  minute now starts an investigation for any open incident that has waited well past the
  delay without one.

---

## Phase 6 — Postmortems, hardening and deployment

**Goal:** close the incident loop and put OpsPilot on the internet.

- [x] Postmortem generation, editing and Markdown export — PM-1 to PM-3
- [x] Public demo mode with guest sessions, cooldowns and auto-reset — DP-4, SE-1
- [x] Security pass covering rate limits, headers, CORS, validation and exposure — SE-3 to SE-6
- [x] Container images for the server and web apps — DP-1
- [x] `cloud` Kustomize overlay with persistent volumes, ingress and TLS — DP-2, DP-3, DP-5
- [x] Deploy to a free VM running k3s — C-8, DP-2
- [x] README with architecture, screenshots and a walkthrough, plus final lint and tests — QA-2 to QA-4
- [x] Full acceptance run against REQUIREMENTS.md, locally — Definition of done ([acceptance.md](acceptance.md))

**Exit criteria:** the Definition of Done in REQUIREMENTS.md is met.

**Verification (2026-09-26, locally):** each requirement and its proof is listed in
[acceptance.md](acceptance.md). The main checks:

- PM-1 to PM-3: S1, started from the demo page by a guest, became INC-40. The guest approved
  the rollback, and it was verified. Once INC-40 resolved, `gemini-3.5-flash-lite` drafted
  its postmortem around the facts from its data. As a responder in the browser, the draft
  was edited, previewed, saved, exported as `INC-040-postmortem.md` and made final. Incident
  memory was rewritten within a second with the final text, and its summary joined the
  embedded description. Guests and viewers can read postmortems but not edit them (`403`).
- DP-4 and SE-1: guest sessions (2 h, one click) only exist with `DEMO_MODE=true`. With a
  1-minute timer: a second scenario while one ran got `409`, the shop reset itself after a
  minute, and a scenario during the cooldown got `409`. After a reset, checkout was back on
  1.4.1, leaked memory was restarted away, and the load generator was back to its
  baseline. Guests get `403` on postmortem edits, demo resets, the user list, and
  re-investigating resolved incidents.
- S3 ran from the demo page too (INC-41). The AI named payments / `slow_dependency` in 6
  model calls and proposed a restart, which a guest approved.
- The demo control acts through its own `opspilot-demo` service account. It may patch the
  shop's Deployments and reach shop and load-generator pods through the API proxy, and
  nothing else. The executor moved to the `opspilot` namespace next to it, and RM-4's
  `kubectl auth can-i` checks still hold.
- SE-3 to SE-6: no secret in the history. Rate limits count guests by address, and only
  requests that go through. Changes from another origin get `403`. The console runs under a
  strict CSP with no violations. The rendered cloud overlay exposes nothing but its Ingress.
- DP-1: both images are multi-stage and run as non-root users with a read-only root
  filesystem. The server image carries the embedding model and only the Linux CPU build of
  ONNX Runtime (719 MB instead of 1.7 GB).
- Found and fixed along the way: signing out didn't return to the sign-in page, because
  the whole query cache was cleared, including the query the auth provider watches. A
  postmortem draft could stay "being written" forever if the server restarted mid-draft.
  Drafts are now marked at once and picked up again on start. Pre-incident changes to
  unrelated services, or from more than 15 minutes before, are left out of postmortem
  timelines.
- QA: 108 unit tests pass (14 new), `npm run lint` is clean, and the console builds.

**Verification (2026-10-18, public):** https://opspilot-main.duckdns.org, on an Azure for
Students VM (Standard_B2als_v2 in East Asia, Hong Kong).

- C-8 and DP-3: a Let's Encrypt certificate from the first deploy, `http://` redirected to
  `https://`, and the security headers in place. From outside, only 22, 80 and 443 answer.
- The demo as a guest: S1 became INC-45. The AI named checkout 1.4.2's TypeError in 8 s
  with 2 model calls, and the guest approved the rollback. It rolled out in 15 s and was
  verified, and the incident resolved itself after 5 quiet minutes, with its postmortem
  drafted 3 s later. S4 became INC-47 and went the same way: payments saturated, scaled
  from 2 to 4 replicas, verified and written up. S2 and S3 ran locally (Phases 5 and 6),
  not here.
- DP-4: a second scenario while S1 ran and one during the cooldown both got `409`, and S1
  reset itself on time.
- DP-5: after a reboot the site answered again in 168 s, with nothing done by hand. The
  reboot showed up as INC-46 (TargetDown on three services while their pods restarted),
  which resolved itself. The certificate and Prometheus' data survived.
- Load: the stack idles at about 0.2 of a CPU and 2.6 GB of the VM's 4 GB. During S4's
  fivefold traffic it uses about 0.85 of a CPU, above the B2als_v2's 30% baseline. The
  CPU credits saved while idle cover that.
- Found and fixed along the way: Gemini refuses Hong Kong ("User location is not supported
  for the API use"), so every investigation failed. The server can now reach Gemini
  through a relay on Vercel (`deploy/gemini-relay`, `GEMINI_RELAY_URL`), which needs its
  token and stores no key. The server's pod didn't start at first, because Kubernetes can't
  verify that a named user (`node`) isn't root, so it now runs as uid 1000. Docker's
  provenance attestations gave unchanged shop images a new ID on every build, so every
  deploy restarted the shop. They're built without them now.

---

## Phase 7 — Console

**Goal:** a console as capable as the backend behind it: easier to find your way around,
more to see, and more to do with what the server already knows.

- [x] Sidebar navigation with open-incident count, breadcrumbs, and a command palette — UI-6
- [x] A detail panel for every service, with its own metrics endpoint — UI-7
- [x] Incident replay — UI-8
- [x] Insights page and its endpoint — UI-9
- [x] Live notifications, in the console and optionally in the browser — UI-10
- [x] Guided tour for first-time guests — UI-11
- [x] Team page, with role changes that reach sessions already open — SE-7
- [x] A bolder layout: headline numbers, each incident's path from detection to postmortem,
      a service map with moving traffic, a demo page that follows the running scenario
- [x] README screenshots taken again

**Verification (2026-10-17, locally):**

- S1, started from the demo page as a guest, became INC-42. Every step reached the console
  as it happened: "INC-042 opened" with the first alert, then "Root cause for INC-042" and
  "Fix waiting for approval" when the investigation finished, 5 s after it started. The
  incident's path, the Fix tab's badge and the demo page's steps followed along. The guest
  approved the rollback ("Fix rolling out"), it was verified, and INC-42 resolved itself at
  17:14 with its postmortem drafted 2 s later.
- Replays of INC-40 and INC-42: the map, the alerts firing, the story and the charts'
  playhead follow the clock, and stepping with ← and → stops at every event, including the
  moment the fix waited for approval.
- Team changes were checked against a scratch database, so the real audit log didn't get
  test records: a responder added from the page was demoted to viewer while signed in
  elsewhere, and their next request already had the viewer role and was refused a fix
  rejection (`403`). Removed, their session got `401`. An admin changing or removing
  themselves gets `409`. The audit log recorded all three changes by name and role, and
  the chain verified. The scratch database was dropped afterwards.
- Insights over the real history: 42 incidents in 30 days, a median of 1 m 23 s to the
  root cause, 5 m 19 s to a verified fix and 2 m 22 s to resolution, and 8 of 9 fixes that
  ran worked.
- The tour went through its seven steps over four pages, each with its element lit. At
  375 px no page scrolls sideways and the sidebar opens as a drawer. The overview,
  insights, replay and postmortem were checked in both themes.
- Found and fixed along the way: typing quickly into the runbook search lost characters,
  because every key rewrote the address; the box now keeps the text and the address follows
  300 ms later. Dialogs closed again right after opening in development, where React runs
  effects twice. The main bundle passed 500 kB; insights, the replay and the team page now
  load on first use (478 kB, 150 kB gzipped).
- Not checked here: browser notifications need the browser's permission, which the
  automated test browser couldn't grant. The permission request and the "blocked" message
  are in place; the notification itself was not seen.
- QA: 120 unit tests pass (12 new: insights statistics, team rules and incident progress),
  `npm run lint` is clean, Prettier has formatted every file, and the console builds.

---

## Phase 8 — Engineering

**Goal:** every change checked before it lands, the agent loop and the executor covered by
tests that need no database, model or cluster, and the delivery side measured too.

- [x] CI on every push to `main` and every pull request — C-9, QA-6
- [x] The investigator takes its alerts, storage and tools as functions, like the model — QA-1
- [x] Tests of the investigation loop against a fake model — QA-1
- [x] Tests of the executor against fake Kubernetes clients — QA-1, RM-4
- [x] One object per action (`schema`, labels, `plan()`, `run()`), with no branching on the
      action type in the executor, the recommendation or the proposal route — RM-1
- [x] Deployment frequency, change failure rate and time to restore on the insights page — UI-9

**Exit criteria:** the CI checks pass on a clean checkout, and every test still passes after
the action registry replaced the old branches.

**Verification (2026-11-05):**

- QA-6: `.github/workflows/ci.yml` has two jobs. One runs `npm ci`, the lint, the Prettier
  check and the tests; the other builds the server, console and shop images. The first job
  was run step by step in a clean copy of the repository with no `.env`, as on a runner.
  Without the two placeholder settings the workflow sets, every server test stopped at the
  config check (`MONGODB_URI: expected string`). With them, the lint, Prettier and all tests
  passed. The images build from the same Dockerfiles the VM builds on every deploy.
- The agent loop (6 tests, about 2 s, no database): a call to an unknown tool gets "there is
  no tool called …" back and the investigation goes on. Asked for 20 tool calls in one turn,
  the loop runs tools up to the budget of 15, refuses the rest, and the next turn may only
  call `submit_findings`. Invalid findings get one correction and fail the investigation the
  second time. An overloaded main model hands over to the fallback with a fresh conversation
  that already holds evidence E1 to E6; without a fallback the investigation fails.
- The executor (6 tests): a rollback sends a JSON Patch that puts the previous revision's
  pod template back, without its `pod-template-hash` label, plus the change cause. Scaling to
  the replicas already running, a rollback with no earlier revision, and an unknown service
  are refused as `PlanError` (422 in the API), and nothing gets patched. With the owner check
  taken out of `previousRevision`, three of these tests fail.
- RM-1: `remediation/catalog.js` holds the three actions, with their Deployment helpers in
  `remediation/deployment.js`. All 132 tests passed after the change, the executor's tests
  untouched. Through the real router, a rollback proposed with stray `replicas` and
  `command` fields reaches the service as `{ service }` only.
- UI-9: a deployment is a new version or new settings rolled out, except the rollbacks
  OpsPilot runs as fixes. A deployment failed when an incident whose root cause is a bad
  deploy or config change in the same service started within the hour after it. Time to
  restore runs until the incident's last alert stopped firing, before the 5 quiet minutes
  that resolution waits for. Four new tests cover them, and the console shows them in a
  strip under the summary, at 375 px and in both themes. Lead time for changes isn't
  measured: it needs commit times, and OpsPilot only sees the cluster.
- QA: 136 unit tests pass (16 new), `npm run lint` is clean, Prettier has formatted every
  file, and the console builds (478 kB).
