# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.7.0] - 2026-12-15
### Added
- Redesigned Web UI with a three-column Sessions / Trace Tree / Timeline TOC workspace, collapsible hover sidebar navigation, interactive Trace Inspector drawer with keyboard stepping (`↑`/`↓`, `j`/`k`) and Usage/Preview/Data views, per-model-call loop cards, and improved Activity heatmap layout. Thanks to @XaaXaaX for PR #38!
- Multi-agent subagent grouping across Claude (`.meta.json` `agentType`/`description`/`toolUseId` + `/subagents/`), Antigravity (`conversation_summaries.db`), Codex (`parent_thread_id`), OpenCode (`parentID`), Cursor (`/subagents/`), and Sakana: nested subagent rows under master sessions with status bubbling and cost rollups, `Subagents N ▾` header popover + `← Master` jump buttons and inline tool-call cross-links in TraceTree, root-aware `/api/traces?limit=N`, `GET /api/trace/:id/subagents`, and Daily Activity subagent lane folding. (#43)
- Deterministic (non-LLM) session naming (`projectName`, `title`, `latestUserPrompt`, `lastAction`) derived from working directories, provider metadata stores (Antigravity `conversation_summaries.db`, Sakana `sessions.db`), Claude `ai-title`/`last-prompt` rows, and latest tool invocations.
- Added `include_usage` query parameter on `/api/trace/:id`, `/api/trace/:id/event/:eventId`, `/api/tracefile`, and `/api/tracefile/event` to return model-call usage checkpoints even when `include_meta=0`.

### Changed
- Disabled `claude_history` (`~/.claude/history.jsonl`) by default in discovery configuration so global command history does not clutter per-session views.
- Updated default Activity heatmap palette color to `#b91c1c`.
- Sorted sessions and computed freshness from `lastEventTs` instead of filesystem `mtimeMs`.
- Expanded default Cursor transcript discovery globs to include nested `subagents/*.jsonl` logs.

### Fixed
- Kept active coding-agent sessions in `running` state while awaiting in-flight model responses across all supported agents, and paired Antigravity `GENERIC` tool calls/results with terminal `PLANNER_RESPONSE` turn detection.
- Hydrated cold traces on demand for `GET /api/trace/:id/event/:eventId`, tightened inline secret redaction across text and summary metadata, and aligned Codex per-call `outputTokens` with reasoning tokens.

## [0.6.0] - 2026-12-15
### Added
- Sakana Code (`sakana`) support across discovery, parsing, incremental live watching, metrics/pricing, analysis, CLI, and web UI. Sessions are discovered from `$SAKANA_HOME/sessions.db` (default `~/.sakana/sessions.db`) across workspace `<project>/.sakana/sessions/<id>.jsonl` transcripts, with Fugu Max fallback pricing and 1M context windows, resume-safe token usage deltas, and `read_skill` (`~/.sakana/skills`) / sub-agent analysis detection. (#42)
- Antigravity sessions now show tokens, model share, context use and cost, read from the model and token counts that Antigravity CLI 1.5 writes on each response row. A model id with a reasoning effort suffix (`gemini-4-hydrogen-high`) is priced as the model itself.
- Added Antigravity and Gemini `stream-json` support in the RAG summarizer.

### Changed
- Refreshed bundled pricing from models.dev (2026-12-04): adds Gemini 4 Neon ($3 / $15 per 1M input / output tokens), and Gemini 4 Argon and Carbon move from $2 / $10 to $4 / $20.
- Antigravity user rows show what the user typed, without the `<USER_REQUEST>` wrapper and the metadata blocks Antigravity appends.
- On macOS the server watches each trace root with one recursive watch instead of one watch per directory and file. It no longer holds a file handle per watched file (about 10,000 on a large trace history).

### Fixed
- A session started while the server runs is indexed right away on macOS. With one watch per directory, any new directory made the watcher lose the events of the following moments, so a session whose own directories appeared then (Antigravity conversations in particular) stayed unknown until the 30-minute full rescan.
- A live Antigravity transcript is no longer taken for a Gemini session: a session log directory inside another one (`~/.gemini/antigravity-cli` in `~/.gemini`) owns its files. Antigravity's `history.jsonl` no longer shows up as an empty Gemini trace.
- A `/trace-file/<path>` link opens that file. It used to open the newest session instead whenever the live stream answered before the trace list, which is the usual order on a large or still warming index.

## [0.5.0] - 2026-11-20
### Added
- Added an `after` cursor to `GET /api/trace/:id` (and `getTracePage`) that returns only events from a position on, echoed as `afterCursor`, so live clients can tail a session with small incremental requests.
- Codex session costs now follow the thread's service tier from `thread_settings_applied`: fast (formerly priority) at 2x the Standard rate, ultrafast at 3x through 2027-02-28 and 6x from 2027-03-01 (Pacific), per OpenAI's API pricing. (#41)

### Changed
- CLI commands (`summary`, `session`, `sessions`, `analysis`) now price sessions from the models.dev pricing cache that `agentlens --browser` maintains, when it is newer than the bundled table, so CLI and browser costs agree. No network call is made.
- Refreshed bundled pricing from models.dev (2026-11-17): adds Claude Opus/Sonnet/Haiku 5.x, Fable 5.x, Opus 4.7, gpt-5.5 and gpt-6.x (astra, luna, sol, 6.1-sol, 6.1-terra); a second refresh adds gpt-6.2-astra and gpt-6.2-sol (#41).
- Every Claude model now prices 1h cache writes at 2x base input. Haiku 5.5 prompts over 100K tokens use its higher tier. Opus/Sonnet 4.6 no longer carry a 200K-token long-context premium, because their 1M context is billed at standard rates.

### Fixed
- Resolved a session id to the session's own log instead of a Claude subagent log that carries the parent's session id.
- Hydrated startup files still pending background hydration when a session is requested by id, instead of answering 404 until the background fill reaches it.
- Kept the last known rates of models that models.dev has retired (for example `gpt-5.2-codex`, `gpt-5.1-codex-max`, Claude 3.x/4.0/4.1), so older sessions keep their costs after a pricing refresh.
- Priced zero-token usage rows (Claude Code `<synthetic>` messages) at zero, so one such row no longer blanks a whole session's cost.

## [0.4.0] - 2026-06-18
### Added
- Added `agentlens --version` to print the published CLI package version.
- Added an Analysis tab, `/api/analysis`, and `agentlens analysis` for skill and subagent usage across indexed traces.
- Added first-class Antigravity CLI trace discovery and parsing for `~/.gemini/antigravity-cli` brain transcripts.
- Added a read-only RAG summary projection API that exposes PCA coordinates and adaptive cluster ids without returning raw embedding vectors.
- Added a clickable Summaries embedding map with hover/focus title previews and synchronized summary selection.

### Changed
- Summaries now use a compact table of contents sorted by original trace time, with trace timestamps right-aligned beside each title.
- Summary embedding clusters now use adaptive local-neighborhood components without a fixed maximum cluster count.
- Paced live session, Timeline TOC, timeline strip, and Trace Inspector rendering so large live bursts reveal over animation-frame chunks while counts and status stay current.
- Trace Inspector now requests compact event payloads for collapsed cards and lazy-loads full raw JSON only when an event is expanded.

### Fixed
- Hydrated the initially selected Summaries detail panel so compact table-of-contents rows no longer show partial summaries until clicked again.
- Prioritized summary-document embeddings, refreshed the Summaries projection periodically, and decoupled `rag watch --limit` from the default embedding batch so the embedding map catches up in the same daemon pass as summaries arrive.
- Bounded RAG worker trace-document embedding refresh per pass and exposed `--embedding-limit` / `--lexical-only` controls so daemon passes are less likely to OOM.
- Stabilized RAG daemon passes by enabling SQLite WAL/busy timeout handling, avoiding full-history hydration during bounded indexing, and embedding all missing summary documents before trace chunks.
- Started detached RAG workers with a larger default Node heap unless `NODE_OPTIONS` already sets one.
- Kept embedding-map hover previews inside the visible plot boundary.
- Improved narrow browser resizing so Sessions and Trace Inspector remain usable while the Timeline TOC is hidden.
- Wrapped long Trace Inspector event text inside event cards instead of overflowing at narrow widths.
- Reduced browser main-thread and memory pressure for large trace sessions that previously triggered Chrome tab slowdown warnings.

### Performance
- Lowered large trace detail payloads by omitting full raw provider JSON from the initial inspector render path.

## [0.3.0] - 2026-03-25
### Added
- Configurable activity heatmaps across the web activity views.
- Hydration progress and independent loading paths for inspector, daily activity, weekly activity, and yearly activity.
- Batched live stream updates and smoother live inspector refresh behavior.
- Timestamped session usage artifacts and timestamp-accurate weekly and yearly token and cost attribution.

### Changed
- Weekly activity summaries now prefer the server-computed usage summary.
- Browser startup waits for inspector readiness before opening the UI.

### Fixed
- Reused AgentLens server PID metadata is healed more reliably.
- Yearly activity supports compact cold-trace paths without reparsing unnecessary data.
- Compact activity artifacts are preserved for cold traces and trace-index activity memory is bounded.
- Weekly activity control labels and live refresh handling are more robust.

### Performance
- Watcher refresh latency is reduced.
- Live table-of-contents reveal is faster.

### Documentation
- Added the AgentLens blog post badge to the README.

## [0.2.3] - 2026-03-08
### Changed
- Improved the activity experience across the UI.
- Refreshed default pricing data.

## [0.2.2] - 2026-02-28
### Added
- Improved activity heatmap drill-down and inspector focus behavior.
- Promoted compaction to a first-class trace event across Codex and Claude.
- Added a compact activity workflow release pass.

### Fixed
- Preserved Trace Inspector focus during live updates.

## [0.2.1] - 2026-02-23
### Added
- Daily and weekly activity insights with inspector navigation.
- Deep-link support for ad-hoc trace files.

## [0.2.0] - 2026-02-22
### Added
- Deep-link support for ad-hoc trace files.

## [0.1.1] - 2026-02-21
### Added
- Pi agent support across core, server, and web.
- Recency-first UX and an LLM-first CLI drilldown workflow.

## [0.1.0] - 2026-02-20
### Added
- Initial AgentLens release with live trace inspection for Codex and Claude.
- Upgraded session sidebar visuals, motion, and activity sparkline details.
- OpenCode, Cursor, and Gemini trace support.
- Improved stop-session reliability and timeline auto-follow behavior.
- Claude Code GitHub workflow integration.

### Documentation
- Updated Gemini-related docs as part of the initial release train.

[TBD]: https://github.com/RobertTLange/agentlens/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/RobertTLange/agentlens/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/RobertTLange/agentlens/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/RobertTLange/agentlens/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/RobertTLange/agentlens/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/RobertTLange/agentlens/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/RobertTLange/agentlens/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/RobertTLange/agentlens/commits/v0.1.0
