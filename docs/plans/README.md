# Plans

Implementation plans for non-trivial work live here, committed alongside the code
they describe. The goal: when work is planned (especially by an agent), the
reasoning and decisions are recorded in the repo — not lost in a chat.

## When to write one

Write a plan for anything non-trivial: work touching 2+ files, an architectural
decision, or a change worth explaining before doing. Skip it for one-line fixes.

**If an agent did the work, committing the plan is required** (see
`CONTRIBUTING.md`). Link the plan from the PR.

## Convention

- One file per plan: `NNNN-kebab-title.md`, zero-padded sequential (`0001-…`,
  `0002-…`). The number is a stable reference.
- Start from [`TEMPLATE.md`](./TEMPLATE.md).
- Keep the `Status` field current: `proposed` → `in-progress` → `done`
  (or `superseded` / `abandoned`).
- Update a plan as the approach changes; plans are living records, not frozen.

## Index

| #    | Title                                            | Status |
| ---- | ------------------------------------------------ | ------ |
| 0001 | [npm distribution](./0001-npm-distribution.md)   | done   |
| 0002 | [in-place session refresh](./0002-session-refresh.md) | done |
| 0003 | [performance test suite](./0003-performance-test-suite.md) | done |
| 0004 | [connector seam](./0004-connector-seam.md) | done |
| 0005 | [codex connector](./0005-codex-connector.md) | done |
| 0006 | [multi-agent UX](./0006-multi-agent-ux.md) | done |
| 0007 | [UI redesign: multi-agent, light/dark, responsive nav](./0007-ui-redesign-multi-agent.md) | done |
| 0008 | [Junie connector](./0008-junie-connector.md) | done |
| 0009 | [Homebrew + Nix distribution](./0009-homebrew-nix-distribution.md) | done |
| 0010 | [runtime pricing refresh](./0010-runtime-pricing-refresh.md) | done |
| 0011 | [performance: search, scrolling, bench](./0011-performance-search-scroll-bench.md) | done |
| 0012 | [cost dedup: billed API calls](./0012-cost-dedup-billed-api-calls.md) | done |
| 0013 | [Codex review fixes: project ids, aux rows, images](./0013-codex-review-fixes.md) | done |
| 0014 | [Memory viewer (instruction files + per-agent memory)](./0014-memory-viewer.md) | done   |
| 0015 | [Shared project header (nested layout route)](./0015-shared-project-header.md) | done   |
| 0016 | [Dep upgrades: vite 8 / vitest 4 / shiki 4 (clear Dependabot)](./0016-dep-upgrades-vite8-shiki4.md) | done   |
| 0017 | [Maintainer review fixes: resiliency tests, daemon hardening, render & contract guards](./0017-maintainer-review-fixes.md) | done |
| 0018 | [Analytics breakdown by cost (Metric + Sort toggles)](./0018-analytics-breakdown-cost.md) | done |
| 0019 | [pi connector](./0019-pi-connector.md) | done |
| 0020 | [opencode connector](./0020-opencode-connector.md) | done |
| 0021 | [GitHub Copilot CLI connector](./0021-copilot-connector.md) | done |
| 0022 | [Security & quality fixes: image CSP, Junie path containment, deterministic PR link, memory/search logging, Windows support](./0022-security-quality-fixes.md) | done |
| 0023 | [Structured rendering for command turns (slash/bash tags)](./0023-command-turn-rendering.md) | done |
| 0024 | [Continue session from transcript (terminal auto-open)](./0024-continue-session.md) | abandoned |
| 0025 | [Continue session: copy the command](./0025-continue-session-copy-command.md) | done |
| 0026 | [UI/UX review: hierarchy pass across all screens](./0026-ui-ux-review-batches.md) | done |
| 0027 | [Session-efficiency analytics (per-session ratios table)](./0027-session-efficiency-analytics.md) | done |
| 0028 | [CI/CD segmentation & reusable workflows](./0028-ci-segmentation-and-reuse.md) | done |
| 0029 | [Localhost host guard (anti DNS-rebinding)](./0029-localhost-host-guard.md) | done |
| 0030 | [Analyze tab: activity heatmap + tool-usage breakdown](./0030-analyze-activity-heatmap-tool-usage.md) | done |
| 0031 | [Google Antigravity connector](./0031-antigravity-connector.md) | done |
| 0032 | [Subagent embedding for Codex, pi, opencode, Copilot](./0032-subagent-embedding-connectors.md) | done |
| 0033 | [Symlink-safe image resolution](./0033-symlink-safe-image-resolution.md) | done |
| 0034 | [Restore reader's place after a full reload (Safari ⌘R)](./0034-safari-reload-scroll-restore.md) | done |
| 0035 | [Roadmap: agent-facing access (MCP + CLI) & analytics depth](./0035-agent-access-and-analytics-roadmap.md) | done |
| 0036 | [API seams for agent consumers (windowing, limits, plain snippets, shared redact/markdown)](./0036-agent-api-seams.md) | done |
| 0037 | [Cross-agent comparison analytics](./0037-cross-agent-comparison.md) | done |
| 0038 | [`claudescope mcp`: agent-facing MCP server](./0038-mcp-server.md) | done |
| 0039 | [Code-impact index: file_edits + tool_error_count (schema v10)](./0039-file-edits-index.md) | done |
| 0040 | [CLI query subcommands (search/sessions/session/projects/analytics)](./0040-cli-query-subcommands.md) | done |
| 0041 | [Error & interrupt analytics](./0041-error-interrupt-analytics.md) | done |
| 0042 | [Week-in-review digest (page + copy-md + CLI)](./0042-digest.md) | done |
| 0043 | [Retire the Activity tab: redistribute its pieces](./0043-activity-tab-redistribution.md) | done |
| 0044 | [Provider-aware cost: local vs remote model sessions](./0044-provider-aware-cost.md) | done |
| 0045 | [Indexing UX + post-update self-healing](./0045-indexing-ux-and-self-healing-updates.md) | done |
| 0046 | [Live session updates (fingerprint polling + stick-to-bottom)](./0046-live-session-updates.md) | done |
| 0047 | [List freshness: dataVersion idle polling](./0047-list-freshness-dataversion.md) | done |
| 0048 | [xAI Grok CLI connector](./0048-grok-connector.md) | done |
| 0049 | [Dependabot #6: brace-expansion DoS remediation](./0049-dependabot-brace-expansion.md) | done |
| 0050 | [Dependabot alerts #7–#10 remediation](./0050-dependabot-alerts-7-10.md) | done |
| 0051 | [Settings page: indexer lifecycle + settings.json layer](./0051-settings-page.md) | done |
| 0052 | [Indexer durability + state-dir permissions](./0052-indexer-durability-and-state-perms.md) | done |
| 0053 | [Validate query params before they reach SQL](./0053-validate-query-params.md) | done |
| 0054 | [Don't SIGTERM a PID we don't own; validate the port](./0054-daemon-pid-ownership-and-port.md) | done |
| 0055 | [One canonical connector contract instead of sixteen](./0055-canonical-connector-contract.md) | done |
| 0056 | [Prune the normalize cache when its source is gone](./0056-prune-normalize-cache.md) | done |
| 0057 | [Untrusted-content hardening](./0057-untrusted-content-hardening.md) | done |
| 0058 | [Consolidate the analytics duplication](./0058-analytics-duplication.md) | done |
| 0059 | [Three small cleanups from the review](./0059-small-cleanups.md) | done |
| 0060 | [Dependabot alerts #13–#19](./0060-dependabot-alerts-13-19.md) | done |
| 0061 | [Markdown source view and Mermaid rendering](./0061-markdown-mermaid-rendering.md) | done |
| 0062 | [Codex title and metadata rendering](./0062-codex-title-and-metadata-rendering.md) | done |
| 0063 | [Show detected agents in Memory](./0063-detected-agents-memory.md) | done |
| 0064 | [MCP SDK v2 and `2026-07-28` stdio support](./0064-mcp-sdk-v2.md) | done |
| 0065 | [Shared fallback-title selection](./0065-shared-fallback-title-selection.md) | done |
| 0066 | [Dependabot Mermaid and DOMPurify remediation](./0066-dependabot-mermaid-dompurify.md) | done |
| 0067 | [Claude Code plugin and marketplace](./0067-claude-code-plugin-marketplace.md) | done |
| 0068 | [Raycast extension and deep-link CLI seam](./0068-raycast-extension.md) | in-progress |
| 0069 | [Shared Claude Code and Codex plugin](./0069-shared-claude-codex-plugin.md) | done |
| 0070 | [Reliable update status and identifier search](./0070-update-status-and-identifier-search.md) | done |
| 0071 | [Runtime and query validation fixes](./0071-runtime-and-query-validation.md) | done |
| 0072 | [Hide Codex guardian sessions](./0072-hide-codex-guardian-sessions.md) | done |
| 0073 | [Inclusive analytics end date](./0073-inclusive-analytics-end-date.md) | done |
| 0074 | [Timezone-aware analytics](./0074-timezone-aware-analytics.md) | done |
| 0075 | [Reliable subagent linkage and Codex transcript rendering](./0075-reliable-subagent-linkage-and-codex-rendering.md) | done |
| 0076 | [Restore Codex session naming](./0076-restore-codex-session-naming.md) | done |
| 0077 | [Restore Codex file-change detection](./0077-restore-codex-file-change-detection.md) | done |
| 0078 | [Proactive history context](./0078-proactive-history-context.md) | done |
| 0079 | [Literal search and tool/skill analytics](./0079-literal-search-and-skill-analytics.md) | done |
| 0080 | [Tool-failure history hook](./0080-tool-failure-history-hook.md) | abandoned |
| 0081 | [Skill usage and exact-match search in the web](./0081-web-skill-usage-and-exact-search.md) | done |
| 0082 | [Brew release waits for the npm tarball](./0082-brew-release-waits-for-npm-tarball.md) | done |
| 0083 | [Context size and compaction count per session](./0083-context-window-and-compactions.md) | done |
| 0084 | [Nested subagents (a subagent spawning a subagent)](./0084-nested-subagents.md) | done |
| 0085 | [Security review hardening](./0085-security-review-hardening.md) | done |
| 0086 | [Audit fixes and fitness functions](./0086-audit-fixes-and-fitness-functions.md) | done |
| 0087 | [Sessions pagination, Codex walk reuse, and FTS rebuild debounce](./0087-sessions-pagination-and-fts-debounce.md) | done |
| 0088 | [Skills inventory](./0088-skills-inventory.md) | done |
| 0089 | [Memory store attribution](./0089-memory-store-attribution.md) | done |
| 0090 | [1-hour cache-write pricing](./0090-cache-write-1h-pricing.md) | done |
| 0091 | [Codex guardian review usage](./0091-codex-guardian-usage.md) | done |
| 0092 | [Fast-mode pricing](./0092-fast-mode-pricing.md) | done |
| 0093 | [Extensions page](./0093-extensions-page.md) | done |
| 0094 | [Subagent definitions on the Extensions page](./0094-subagent-definitions.md) | done |
| 0095 | [Live tab: active sessions, subagents, and agent-to-agent messages](./0095-live-tab.md) | done |
| 0096 | [Back off failed-file retries](./0096-back-off-failed-file-retries.md) | done |
| 0097 | [Live agents in Raycast](./0097-raycast-live-agents.md) | done |
| 0098 | [Screenshots for Live, agent tree, Extensions, and Files changed](./0098-live-extensions-screenshots.md) | done |
| 0099 | [Slim README, reference docs, and the website](./0099-slim-readme-and-docs.md) | done |
| 0100 | [herdr plugin: pane to session, search to resume, cost](./0100-herdr-plugin.md) | done |
| 0101 | [Claude Code desktop sessions: worktree projects, custom titles, surface](./0101-claude-desktop-sessions.md) | done |
| 0102 | [Sync sessions across machines](./0102-cross-machine-sync.md) | done |
| 0103 | [Sync: multi-root indexing and machine identity](./0103-sync-multi-root-indexing.md) | done |
| 0104 | [Sync: upload](./0104-sync-upload.md) | done |
| 0105 | [Sync: download](./0105-sync-download.md) | done |
| 0106 | [Sync: machine on sessions in the API and UI](./0106-sync-machine-on-sessions.md) | done |
| 0107 | [Sync: machine filter in the CLI and MCP](./0107-sync-machine-filter-cli-mcp.md) | done |
| 0108 | [Improve Antigravity CLI support](./0108-improve-antigravity-support.md) | done |
| 0109 | [Sync: machine on search results](./0109-sync-machine-on-search.md) | done |
| 0110 | [Sync: per-project machine filter](./0110-sync-project-machine-filter.md) | done |
| 0111 | [Sync: scheduling, settings, and status](./0111-sync-schedule.md) | done |
| 0112 | [Sync: match projects across machines](./0112-sync-project-matching.md) | done |
| 0113 | [Sync: purge this machine's uploads](./0113-sync-purge-uploads.md) | done |
| 0114 | [Sync: Settings tabs and the Sync tab](./0114-sync-settings-tab.md) | done |
| 0115 | [CLI startup time for the herdr plugin and Raycast](./0115-cli-startup-time.md) | done |
| 0116 | [Compact project header and machine chip colors](./0116-project-header-compact.md) | done |
| 0117 | [Sync docs for the 0.30.0 release](./0117-sync-docs.md) | done |
| 0118 | [FreeHand connector](./0118-freehand-connector.md) | done |
| 0119 | [FreeHand connector parity: sync, extensions, memory, interrupts](./0119-freehand-connector-parity.md) | done |
| 0120 | [Shared test sandbox, per-connector signal fixtures, and cleanup](./0120-shared-test-sandbox.md) | done |
| 0121 | [Optimize skill and per-harness insights](./0121-optimize-skill-harness-insights.md) | done |
| 0122 | [FreeHand: map legacy apply_patch calls to file edits](./0122-freehand-apply-patch.md) | done |
| 0123 | [Unused-MCP insights for Codex, Copilot and FreeHand](./0123-mcp-attribution-codex-copilot-freehand.md) | done |
| 0124 | [Refused calls for opencode, Codex and Copilot](./0124-refusal-signals-opencode-codex-copilot.md) | done |
| 0125 | [Sync: Purge my uploads route and Sync tab button](./0125-sync-purge-route-and-button.md) | done |
| 0126 | [Fork-copied file edits count once for synthesized-id connectors](./0126-fork-edit-dedup-message-id.md) | done |
| 0127 | [Trim redundant code comments](./0127-trim-code-comments.md) | done |
| 0128 | [Fork-copied Codex file edits count once](./0128-codex-fork-edit-dedup.md) | done |
| 0129 | [Nested subagents for pi and Grok](./0129-nested-subagents-pi-grok.md) | done |
| 0130 | [Codex fork copies count usage and tool calls once](./0130-codex-fork-usage-dedup.md) | done |
| 0131 | [Project-scoped skills and MCP servers](./0131-project-scoped-skills-mcp.md) | done |
| 0132 | [OSV malware badge for MCP servers](./0132-osv-malware-badge.md) | done |
| 0133 | [skills.sh audit flags for skills](./0133-skills-sh-audit-flags.md) | done |
| 0134 | [Project-scoped subagents, hooks and plugins](./0134-project-scoped-subagents-hooks-plugins.md) | done |
| 0135 | [Home-directory extension sources](./0135-home-extension-sources.md) | done |
| 0136 | [Domain modules: fewer files per feature](./0136-domain-modules-refactoring.md) | done |
| 0137 | [Insight evidence links and failure groups](./0137-insight-evidence-and-failure-groups.md) | done |
| 0138 | [Sync: merge projects that exist only on other machines](./0138-merge-remote-only-projects.md) | done |
| 0139 | [opencode V2 agents, Grok's Claude servers, Antigravity manifests](./0139-extension-config-gaps.md) | done |
| 0140 | [Unused-MCP insights for Grok and Antigravity](./0140-mcp-attribution-grok-antigravity.md) | done |
| 0141 | [Antigravity repository manifests and CLI skills, Grok switches](./0141-extension-sources-and-switches.md) | done |
| 0142 | [Grok installed plugins, and plugins kept in a repository](./0142-grok-installed-and-repository-plugins.md) | done |
| 0143 | [Grok's remaining plugin sources and contents](./0143-grok-plugin-sources-and-contents.md) | done |
| 0144 | [Keep the index over an upgrade](./0144-index-upgrade-in-place.md) | done |
| 0145 | [Out-of-memory crash, refresh CPU, and a rewrite in Rust or Go](./0145-oom-refresh-cpu-and-rewrite.md) | done |
| 0146 | [Share, limit and stream session loads](./0146-share-limit-stream-session-loads.md) | done |
| 0147 | [Refresh only the changed sessions](./0147-scoped-refresh.md) | done |
| 0148 | [Search index: how late ranked search may be, and a connection for reads](./0148-search-index-staleness.md) | done |
| 0149 | [Claude Code reader: cut image data and skip unused records](./0149-claude-reader-skip-bytes.md) | done |
| 0150 | [Read only the added lines of a Claude Code transcript](./0150-read-added-lines.md) | done |
| 0151 | [Load a subagent's thread when it is opened](./0151-subagent-threads-on-open.md) | done |
| 0152 | [Real refreshes of the daemon, and why its index file grows](./0152-daemon-refresh-profile.md) | done |
| 0153 | [Give back the disk space that 0.34.0 lost in the index](./0153-compact-leaked-index.md) | done |
| 0154 | [Cut the refresh steps that cost the same however little changed](./0154-refresh-fixed-costs.md) | done |
| 0155 | [Update DuckDB from 1.5.3 to 2.0.1](./0155-duckdb-2.md) | done |
| 0156 | [Shrink the agent guide](./0156-shrink-agent-guide.md) | done |
| 0157 | [Find in session lands on the match](./0157-find-lands-on-match.md) | done |
| 0158 | [Compress synced transcripts before they are encrypted](./0158-sync-compression.md) | done |
| 0159 | [Several sync storages, and one per project](./0159-sync-several-storages.md) | done |
| 0160 | [Do links between sessions improve search?](./0160-search-quality-eval.md) | done |
| 0161 | [Ranked search: words of every script](./0161-search-every-script.md) | done |
| 0162 | [Search lists sessions, ranked by the query words they cover](./0162-search-lists-sessions.md) | done |
| 0163 | [Secret scan: credentials in transcripts](./0163-secret-scan.md) | done |
| 0164 | [Corrections report: user turns that correct the agent](./0164-corrections-report.md) | done |
| 0165 | [Search: machine filter in the CLI and MCP](./0165-search-machine-cli-mcp.md) | done |
| 0166 | [herdr plugin: resume a session on its own machine](./0166-herdr-resume-on-machine.md) | done |
| 0167 | [Keep the sessions of a source that cannot be read](./0167-unreadable-sources.md) | done |
| 0168 | [Complete FreeHand tool output once it can be read](./0168-unreadable-tool-output.md) | done |
| 0169 | [Repeat a secret scan that missed unreadable output](./0169-secret-scan-unreadable-output.md) | done |
| 0170 | [Read Codex sessions that Codex compressed](./0170-codex-compressed-rollouts.md) | done |
| 0171 | [Codex file edits from the recorded changes](./0171-codex-recorded-file-changes.md) | done |
| 0172 | [Subagent reports are not user messages](./0172-subagent-reports.md) | done |
| 0173 | [Project and title of Antigravity desktop sessions](./0173-antigravity-app-projects.md) | done |
| 0174 | [Keep sessions after the agent deletes their transcripts](./0174-keep-deleted-sessions.md) | done |
| 0175 | [Mark Claude Code sessions that were started in Zed](./0175-zed-client.md) | done |
| 0176 | [Codex shell commands and their exit codes](./0176-codex-shell-commands.md) | done |
| 0177 | [Use the session names that Codex stores](./0177-codex-session-names.md) | done |
| 0178 | [Codex desktop sessions: project, client and subagent counts](./0178-codex-desktop-sessions.md) | done |
| 0179 | [Codex: full paths for relative patches](./0179-codex-relative-patch-paths.md) | done |
| 0181 | [Read opencode's database from a copy](./0181-opencode-database-copy.md) | done |
| 0182 | [Name automatic messages in the Markdown export](./0182-export-automatic-messages.md) | done |
| 0183 | [Codex: read archived sessions](./0183-codex-archived-sessions.md) | done |
| 0184 | [Show prompts that were typed while Claude works](./0184-claude-queued-prompts.md) | done |
| 0185 | [Halve the time of the tests in CI](./0185-faster-tests.md) | done |
