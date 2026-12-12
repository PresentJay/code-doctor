# Review cycle

The agent prepares all behavior-based blocks once, using the same CLI/MCP service. The person reads in a supported native surface or the local viewer and sends several opinions together. If neither handoff is available, the agent presents the complete guide in the conversation and explains the limit.

The [user-level skill installation](../README.md#install-from-source) reuses one CLI across projects. Resolve the actual working repository and pass `--repo` explicitly; verify private storage is ignored before saving. Project MCP setup is optional and can add machine-specific configuration files to Git's inventory. Do not run it just to read another project.

## Capture context and code

Supply only verified task context. References are data; the tool does not fetch or execute them.

When an explicitly supplied task differs from the saved task, omitted kind, issue and context start fresh rather than carrying the previous task's requirements. Supply the new task's verified context. If HEAD differs from the saved review's base, specify the new task's verified base: choosing HEAD blindly can omit changes already committed for the new task. Without a base, capture fails and leaves the previous review intact. An unchanged or omitted task retains omitted metadata for corrections; the comparison remains pinned unless a new base is supplied. If two separate tasks have identical text, the tool cannot distinguish them: explicitly provide a verified base, kind, issue and context, using empty metadata values where appropriate.

```json
{
  "requirements": ["Reject empty profile IDs before making a request."],
  "acceptanceCriteria": ["An empty ID never reaches the API."],
  "references": [{"title":"Profile requirement", "source":"docs/profile.md", "revision":"verified commit or document revision"}]
}
```

```sh
node bin/code-doctor.mjs capture --repo /path/to/project --base main \
  --task 'Validate profile IDs' --kind fix --context /path/to/context.json
```

Text changes are split by hunk and index/worktree stage. New, deleted, renamed, binary, empty and metadata-only files remain in the inventory. Every unit must occur exactly once in the plan. Group units by behavior or a decision the person can discuss, not merely by filename.

## Prepare and read

Use `plan_review` or CLI `plan --file PLAN.json` with the captured reviewId, summary and blocks. A block has `id`, `title`, `comment`, `importance`, `relation` and `unitIds`. Relation is an evidence-based judgment: requested, supporting, extra or unknown. The agent reads the relevant surrounding code before explaining behavior.

Optional focus ranges use actual captured file coordinates:

```json
{"focus":[{"unitId":"captured-unit-id","side":"new","startLine":24,"endLine":30}]}
```

Use old/new sides explicitly, including rename paths and stage. Each range must contain a changed line on its side. A block accepts at most three ranges, 40 lines per range and 80 total. Full patches remain available.

`read --view guide` returns every ordered comment, verified excerpt and exact target in one call. `read --view outline` keeps the inventory and identity without patches or excerpts. `block --view full` retrieves all patches for one block. All are read projections; they do not replace the saved original.

For focused guide/block output, `coverage.changedLines` counts actual additions and deletions and `shownChangedLines` counts those included in this output. `unshown` identifies remaining ranges by unit, file, stage and side. `nonLineUnitIds` also flags renames and mode changes alongside text, as well as changes with no text lines. Explain the excerpt's boundary in ordinary language, not a new checklist. Included code does not mean it was read, understood or approved.

Use native comment/navigation tools or host-documented response syntax only when actually available and able to represent the captured target. Otherwise show all blocks together in the conversation. Do not attach an old-side or index excerpt to a different checkout line or emit a host-specific directive in another client.

## Feedback and correction

```sh
node bin/code-doctor.mjs feedback --repo /path/to/project \
  --review REVIEW_ID --block BLOCK_ID --text 'Keep the existing response format.'
node bin/code-doctor.mjs feedbacks --repo /path/to/project --review REVIEW_ID
```

Record delivered feedback against its exact block and review. Do not read unsent native drafts or duplicate already recorded opinions. A saved record is `saved-not-sent`, not execution, delivery or approval. Old source, review or opinion versions are rejected.

Verify the exact listed IDs, versions and original text before applying a copied batch. Do not include later or unrelated opinions. Report conflicting instructions before changing code. Apply compatible authorized changes together, run appropriate checks, then capture and plan one revised review. Omit base and task context fields during recapture to preserve the original comparison and task identity. If feedback replaces an earlier requirement, explain that in the revised summary and blocks instead of rewriting the original context.

Resolve each opinion separately with its expected version, revised reviewId and evidence. `addressed` requires the same task and comparison commit, and changed captured patches or file metadata; a new HEAD, comparison label or stage alone does not count. Changes to captured patches cannot prove the requested correction. If the comparison commit changed, recapture using the original commit before resolving. Use `dismissed` only for an explicit, explained decision.

## Optional viewer and storage

When native feedback delivery is unavailable, offer the local viewer automatically only if the connected agent can wait and the person's browser can reach the viewer's host. For a remote host without a confirmed port forward, use the conversation fallback instead of waiting on an inaccessible loopback link. The person may also explicitly request a reachable viewer. Use MCP `open_review` with the actual host session ID from the hook when available; show both the review link and the skip link. The skip link ends that wait without submitting or approving a review, but only before the review has been opened so it cannot discard a draft. A CLI `serve --repo /path/to/project --session HOST_SESSION_ID` alone has no waiting agent. Without a host ID, retain the private `handoffKey` returned to the opening agent; it identifies the viewer’s feedback and can be passed as `--session`. Keep the process alive; it listens on loopback and exposes no arbitrary file, source execution or merge endpoint. The fragment token grants local review API access and must not be published.

Navigation, code expansion and language selection do not call a model. With a connected agent, call `open_review` with the person's preferred `lang` when known (`en`, `ko`, `ja`, or `zh-CN`), present the viewer, and call `wait_for_review` with the returned waitId and reviewId. Without `lang`, the viewer keeps its existing English fallback. Write opinions on any blocks and select **Finish review** once. The waiting call returns the exact batch, including an empty list if no corrections are requested. The agent can apply compatible feedback in the same turn. This does not wake an already stopped agent or authorize merge or deployment.

After a completed review, the viewer opens the revised review when the agent starts waiting for it. An unsaved draft keeps the previous review on screen. The viewer keeps unsaved input while navigating and changing language, and uses tab-scoped browser storage to restore it after a refresh when storage is available. Draft recovery is not guaranteed after closing the tab, a server restart or a storage failure. Server-side saved opinions remain versioned and retrievable. Browser input requests, where supported, do not prove successful chat delivery.

An MCP connection can select another repository after its active tool call finishes. Each open viewer stays bound to its original repository and is reused when that repository is selected again. Viewers remain alive until the MCP connection closes; switching does not close a tab or move its drafts to another repository.

Private storage is `.code-doctor/review.json`, `reviews/`, `history.json` and versioned feedback records. All must be ignored and untracked. Writes use a per-checkout lock. If a writer died, inspect `doctor` and verify no process owns the checkout before manually removing only its stale lock. Do not delete all reviews or remove a live writer's lock.

## Submitted feedback

The completion stores exact feedback IDs, versions, review and source fingerprint under the originating host session or private handoff key. The waiter returns `completed` only for the same review and a current batch. A changed source or review returns `changed`, not an instruction to apply. A timeout, cancellation, or a viewer with no waiter preserves the batch but does not continue the agent; do not run a model retry loop. If the person later asks to continue, `submitted --repo PATH --session HOST_SESSION_ID` or `read_submitted_feedback` retrieves that batch. Never treat an empty batch as merge or deployment approval.

Project `setup` configures a 15-minute per-server timeout for managed Codex and Claude configurations; existing unowned or user-edited settings are preserved. Codex otherwise defaults to 60 seconds. Claude may background a long-running call after two minutes. Other wrappers can apply their own timeouts or prevent interaction during a tool call, so host behavior must be verified rather than assumed.

### Feedback after a Codex turn ends

On a Mac where Code Doctor is installed for Codex, enable local reviews once with `code-doctor enable --scope viewer` (or choose `--local-viewer` during installation). Use a Codex CLI that supports `codex queue --resume`. From the stable Code Doctor installation, run `node bin/install-review-receiver.mjs --codex /absolute/path/to/codex`. Keep that installation in place while the receiver is enabled. The user launch agent serves only loopback requests. Export a planned review with the real Codex session ID. Link the returned private URL and let the turn end. Each link is bound to one checkout, revision and conversation. Viewing it or finishing with no comments starts no model turn. A nonempty submission checks the original workspace and source and uses Codex's local queue to resume the same chat. Codex enforces permissions when the thread resumes. If it requests file access, the person can follow the original chat link and respond there. The status page shows each outcome and links to the revision recorded for those opinions. If delivery is uncertain, check the original chat before retrying. The saved HTML remains readable without the receiver. Turn off review guidance or local reviews to disable existing links. The launch agent is named `io.github.presentjay.code-doctor.review`.

For a linked worktree, the receiver reads the archived review and saves the submitted comments privately. The original chat checks the live Git comparison before applying any comment. If the captured code has changed, the original review page directs you to the chat. The receiver does not need access to the parent repository's Git metadata.
