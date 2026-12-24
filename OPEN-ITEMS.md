# Open items (sync agent), handed over 16-Nov-2026

Read this first when you resume, here or in a cloud session. The owner's planning folders (`MKCP\handoff\`, `MKCP\rebuild-plan\`) live only on the owner's laptop and are not in this repo. The web app's own list is `OPEN-ITEMS.md` in kaxx4/MKCPWEB. Tick an item off by deleting it, in the same commit as the fix.

## Where things stand (16-Nov-2026)

- `main` now equals `erp-rebuild` (fast-forward to cfca69a, the 1.5.17 agent window). `lane/tallycheck` holds nothing beyond it.
- Moving `main` released nothing: the agent updates only from published GitHub Releases (`public/autoUpdate.js`, `electron-builder.json5`). There are no GitHub Actions in this repo. A new release is still made only by the steps in `CLAUDE.md`, "Build and OTA release".
- The web app's sending to Tally is on (the web repo's `OPEN-ITEMS.md` has the switches and the undo scripts). The office PC agent claims the pushes and posts them through `tallyPost()`, `pushGuard` and `safePush`.
- The owner's laptop has the Tally role `sandbox`: it must never post to the live company.
- 4-Dec-2026: the office PC runs 1.5.35 (the four live-sync switches on by default). 1.5.36 (branch `claude/tender-bell-8h3q2d`, not released) adds: a delete signal for a voucher the per-day prune removes; the update signal only after the voucher's lines are written; the old mirror loop starts whenever the change watcher is on; a nudged voucher scan skips the masters check; and the ERP mirror's heal by day, which uses web migration 0399 (`erp_sync_heal_below_mark`, applied on live 4-Dec-2026 with the owner's yes). 1.5.36 is merged to `main` (owner, 4-Dec-2026) but NOT released: build and publish the installer to reach the office PC. The web repo's `OPEN-ITEMS.md` has the full 4-Dec hand-off.

## Waiting on the owner

1. **Office PC:** restart the agent on 1.5.17 (tag `v1.5.17`) so the office window shows the new layout.
2. **First real bill (M11):** check the first ERP bill the office agent posts against Tally (number, party, lines, GST, round-off).

## Code follow-ups

1. **Worktree `wt\erp-rebuild-agent`** on the owner's laptop: leave it as it is; it may hold the owner's uncommitted work.
2. **`server/scripts/probe-creditor-pan.ts`** is an untracked file in the owner's main checkout; it is the owner's, never commit or delete it without asking.
3. **`ENGINE_FORMULAS_FOR_WEB.md`** is stale on the discount (the web's rule is whole packages only, 19-Oct); the web's `engine/discounts.ts` is the one home.
4. **"Check again" readback (audit M1, lane/readback):** the agent half is built (`services/erpReadback.ts`) but answers nothing until the owner applies `erp_agent_readback_open` and `erp_agent_readback_answer` in the database, and it ships only with the next release. Until then the office agent logs one line and asks again every 15 minutes.

## Waiting on a dummy run (25-Dec-2026, branch lane/sync-speed)

1. **One look at Tally fewer per ERP push.** safePush's read-back names AlterID, so the agent no longer sends the separate `MkStamp` read (about 7.5 to 8 s on the live books) unless the read-back gave none. Offline proof: `server/scripts/test-readback-alterid.ts`. Not yet seen on a real Tally: run one Contra through `rigs/erp-queue-dummy.ts` and check that `result.alter_id` is filled and the log shows no `MkStamp`.

## Audit, 22-Dec-2026

Read-only audit of 22-Dec-2026. The owner asked for these to be logged, not fixed yet ("log it to their codebases"). "Checked" means read in the code or seen live; "to confirm" means a reviewer read it and nobody has re-checked. Delete an item in the same commit as its fix.

1. **A sync says it worked when the upload failed** (checked). `server/src/services/syncOrchestrator.ts:619` returns `success: hasData`, which counts rows read from Tally, not rows saved. Errors sit in `errors`, but `nightlySync.ts` only looks at `success === false`, so a failed upload is logged as completed and not retried. Fix: `success` must also need both uploads to have worked; add a test with a failing upload.
2. **The per-day voucher check reads at most 1,000 rows** (to confirm). `server/src/services/supabaseSync.ts:1304-1311` asks for 5,000, but the project returns 1,000. Fix: read in pages.
3. **"Today" is the UTC date in three places** (checked). `bulkEntry.ts:55`, `reportRunner.ts:194`, `statusRoutine.ts:78`. Before 5:30 am India time it is yesterday. Fix: use the India date helper.
4. **The guard tests run only by hand** (to confirm). `test-no-real-gstin`, `test-no-real-names`, `test-script-write-guard`, `test-xml-hardening` are in no CI job. Fix: one small workflow.

## Rules that still hold

Read `CLAUDE.md` before any change. Never write to the live Tally from a laptop; never restart Tally; no secrets, real names or GSTINs in commits or releases; the machine key never goes in a release or a chat.
