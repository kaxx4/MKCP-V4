/**
 * The assertion scripts (server/scripts/test-*.ts), run as child processes so
 * one that calls process.exit cannot take the runner down with it.
 *
 * OFFLINE lists only scripts that need no Tally and no Supabase — measured
 * 24-Sep-2026 in a container with neither: each exits 0 with "N passed, 0
 * failed". A script that talks to Tally belongs in LIVE, never here: run
 * offline it fails on "Cannot connect", which is not a finding.
 */
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const server = join(here, "..", "..");

export const OFFLINE: string[][] = [
  ["test-push-guard.ts", "--offline"], ["test-party-identity-xml.ts"], ["test-gstr-exceptions.ts"],
  ["test-gate-recovery.ts"], ["test-place-of-supply.ts"], ["test-line-gst-source.ts"], ["test-stock-item-gst.ts"],
  ["test-tally-request.ts"], ["test-tally-request-allowlist.ts"], ["test-response-parsers.ts"], ["test-tally-role.ts"], ["test-offline-mode.ts"],
  ["test-phantom-master-guard.ts"], ["test-price-gst-daily-sync.ts"], ["test-price-list-signal.ts"], ["test-price-log.ts"],
  ["test-sync-history-changed.ts"], ["test-mirror-signal-dedupe.ts"], ["test-bank-narrations.ts"],
  // Local line (1-Oct-2026), joined at the merge: XML helper, Money-entry read-back, push-date guard, cash buyer.
  ["test-xml-hardening.ts"], ["test-pay-p1.ts"], ["test-push-date-guard.ts"], ["test-cash-buyer-converter.ts"],
  ["test-refresh-listener-reconnect.ts"], ["test-report-schedule.ts"],
  // Rebuild task 0-2 (5-Nov-2026): read modes must not refuse on a primary machine.
  ["test-read-modes-on-primary.ts"],
  // Rebuild task 0-7 review (5-Nov-2026): the C13 bulk-invoice harness's decisions, pure.
  ["test-bulk-invoice-helpers.ts"],
  // Rebuild task 1-0 (5-Nov-2026): the ERP test queue's fence and claim path, pure.
  ["test-erp-test-queue.ts"],
  ["test-queue-lease.ts"],
  // Audit M1 (18-Nov-2026): the "Check again" readback, the agent half, pure.
  ["test-erp-readback.ts"],
  // Rebuild task 1-5 (5-Nov-2026): the ERP mirror sync's agent half, pure.
  ["test-erp-mirror-sync.ts"],
  // Rebuild task 1-5, next batch (6-Nov-2026): report jobs left by a stopped agent (E3, E6).
  ["test-report-resume.ts"],
  ["test-postgrest-in-list.ts"],
  // P2.1 (1-Dec-2026): the change watcher drives the scans; CHANGE_WATCHER=off keeps today's timed ones. Pure, fake Tally and fake clock.
  ["test-change-watcher.ts"], ["test-alter-id-read.ts"],
  // P2.8 (1-Dec-2026): the office PC's beat on the lease write; Tally yes/no from the transport; no extra request. Pure, a loopback stand-in for the port.
  ["test-agent-beat.ts"],
  // P2.7 (1-Dec-2026): a pushed voucher is written into the mirror at once, from the read-back; PUSH_MIRROR_NOW=off by default. Pure, a loopback stand-in for the port.
  ["test-push-mirror.ts"],
  // P2.1 dummy-run follow-up (1-Dec-2026): a push is one held stretch of Tally and every background reader waits for it. Pure, simulated Tally.
  ["test-push-hold.ts"],
  // P2.2 (1-Dec-2026): the deletion check (a list compare finds deletions; DELETION_CHECK=on only). Pure, fake Tally, fake database, fake clock.
  ["test-deletion-check.ts"],
];
export const LIVE: string[][] = [
  ["test-push-guard.ts", "--live", "--push"], ["test-edge-cases.ts"], ["test-push-fidelity-sandbox.ts", "--push"],
];

/** Returns the number of failing scripts. */
export function runSuites(which: "offline" | "live"): number {
  const list = which === "live" ? LIVE : OFFLINE;
  const tsx = join(server, "node_modules", "tsx", "dist", "cli.mjs");
  console.log(`\n══ Assertion scripts — ${which} ${"═".repeat(40)}`);
  let failed = 0;
  for (const [file, ...a] of list) {
    const r = spawnSync(process.execPath, [tsx, join("scripts", file), ...a], {
      cwd: server, encoding: "utf8", env: { ...process.env }, timeout: 600_000,
    });
    const out = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
    const tally = [...out.matchAll(/(\d+) passed\s*[·,]\s*(\d+) failed/g)].pop();
    const counts = tally ? `${tally[1]} passed, ${tally[2]} failed` : "no pass/fail line";
    const ok = r.status === 0 && (!tally || tally[2] === "0");
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${[file, ...a].join(" ").padEnd(42)} ${counts}${ok ? "" : `  (exit ${r.status})`}`);
    if (!ok) console.log(out.split("\n").filter((l) => /✗|FAIL|Error|failed/i.test(l)).slice(0, 6).map((l) => `        ${l.trim()}`).join("\n"));
  }
  console.log(`${list.length - failed}/${list.length} scripts green`);
  return failed;
}
