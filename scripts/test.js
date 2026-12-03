#!/usr/bin/env node
// scripts/test.js – Unit tests

import { existsSync, readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';
import { createRequire } from 'module';

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

let passed = 0;
let failed = 0;

function test(desc, fn) {
  try {
    fn();
    console.log(`${GREEN}✓${RESET} ${desc}`);
    passed++;
  } catch (err) {
    console.log(`${RED}✗${RESET} ${desc}: ${err.message}`);
    failed++;
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

console.log(`\n${YELLOW}═══════════════════════════════════════${RESET}`);
console.log(' Unit Tests – MK Cycles Dashboard');
console.log(`${YELLOW}═══════════════════════════════════════${RESET}\n`);

// ── File structure ─────────────────────────────────────────────────────────
test('public/electron.js exists', () => assert(existsSync('public/electron.js'), 'Missing'));
test('public/preload.js exists', () => assert(existsSync('public/preload.js'), 'Missing'));
test('public/package.json exists (CJS override)', () => assert(existsSync('public/package.json'), 'Missing'));
test('electron-builder.json5 exists', () => assert(existsSync('electron-builder.json5'), 'Missing'));
test('server/src/index.ts exists', () => assert(existsSync('server/src/index.ts'), 'Missing'));

// ── Built artifacts ────────────────────────────────────────────────────────
test('dist/index.html exists (frontend built)', () => assert(existsSync('dist/index.html'), 'Missing – run: npm run build'));
test('server/dist/index.js exists (server built)', () => assert(existsSync('server/dist/index.js'), 'Missing – run: npm run build:server'));

// ── Config validation ──────────────────────────────────────────────────────
test('vite.config.ts has base: "./"', () => {
  const content = readFileSync('vite.config.ts', 'utf8');
  assert(content.includes('base:') && content.includes('./"'), 'base: "./" missing from vite.config.ts');
});

test('package.json has electron in devDependencies', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert(pkg.devDependencies?.electron, 'electron not found in devDependencies');
});

test('electron-builder.json5 comment does not claim .env is bundled by default', () => {
  const content = readFileSync('electron-builder.json5', 'utf8');
  assert(!content.includes('".env" is bundled from the LOCAL'), 'stale comment still says .env is bundled');
});

test('electron-builder default server filter excludes .env', () => {
  const content = readFileSync('electron-builder.json5', 'utf8');
  const m = content.match(/filter:\s*\[([^\]]*)\]/);
  assert(m && !/\.env/.test(m[1]), 'default filter must not list .env');
});

// Rebuild task 1-5: the test installer must not bundle .env either (it carried the service-role key).
test('electron-builder.test.json5 server filter excludes .env', () => {
  const content = readFileSync('electron-builder.test.json5', 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  const filters = [...content.matchAll(/filter:\s*\[([^\]]*)\]/g)].map((m) => m[1]);
  assert(filters.length > 0 && filters.every((f) => !/\.env/.test(f)), 'no filter of the test build may list .env');
});

// Every local module electron.js requires must ship in both installers, or the app dies at start.
test('every ./module public/electron.js requires is in both builders\' files lists', () => {
  const src = readFileSync('public/electron.js', 'utf8');
  const mods = [...src.matchAll(/require\('\.\/([\w-]+)'\)/g)].map((m) => `public/${m[1]}.js`);
  for (const cfg of ['electron-builder.json5', 'electron-builder.test.json5']) {
    const c = readFileSync(cfg, 'utf8');
    for (const m of mods) assert(c.includes(`"${m}"`), `${cfg} does not ship ${m}`);
  }
});

// Rebuild task 1-5 (S-10): an uncaught exception is written down and the app exits; never swallowed.
test('crash policy: quitting exits, a boot crash or a third crash in 10 min stays closed, else restart', () => {
  const p = createRequire(import.meta.url)('../public/crashPolicy.js');
  assert(p.decideOnCrash({ quitting: true, uptimeMs: 1e9, recentCrashes: 0 }) === 'exit', 'quitting');
  assert(p.decideOnCrash({ quitting: false, uptimeMs: 29_999, recentCrashes: 0 }) === 'exit-no-restart', 'boot window');
  assert(p.decideOnCrash({ quitting: false, uptimeMs: 60_000, recentCrashes: 0 }) === 'restart', 'first crash restarts');
  assert(p.decideOnCrash({ quitting: false, uptimeMs: 60_000, recentCrashes: 1 }) === 'restart', 'second crash restarts');
  assert(p.decideOnCrash({ quitting: false, uptimeMs: 60_000, recentCrashes: 2 }) === 'exit-no-restart', 'third crash stays closed');
});

test('crash policy: the crash log is written and counted; an unreadable log counts as many', () => {
  const p = createRequire(import.meta.url)('../public/crashPolicy.js');
  const rq = createRequire(import.meta.url); const os = rq('os'); const fs = rq('fs'); const path = rq('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-'));
  try {
    const log = path.join(dir, 'crash-log.jsonl'), now = Date.parse('2026-11-06T10:00:00Z');
    assert(p.recentCrashCount(log, now) === 0, 'no log, no crashes');
    p.writeCrash(log, new Error('ZZ TEST boom'), 'restart', now - 11 * 60_000);
    p.writeCrash(log, new Error('ZZ TEST boom'), 'restart', now - 60_000);
    assert(p.recentCrashCount(log, now) === 1, 'only the crash inside 10 minutes counts');
    assert(/ZZ TEST boom/.test(fs.readFileSync(log, 'utf8')), 'the error is in the log');
    fs.mkdirSync(path.join(dir, 'adir.jsonl'));
    assert(p.recentCrashCount(path.join(dir, 'adir.jsonl'), now) >= p.MAX_CRASHES_IN_WINDOW, 'unreadable counts as many');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('crash policy: a huge message and stack are cut, and the log rotates at its size cap keeping one old file', () => {
  const p = createRequire(import.meta.url)('../public/crashPolicy.js');
  const rq = createRequire(import.meta.url); const os = rq('os'); const fs = rq('fs'); const path = rq('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crash-'));
  try {
    const log = path.join(dir, 'crash-log.jsonl'), now = Date.parse('2026-11-06T10:00:00Z');
    const big = new Error('M'.repeat(500_000)); big.stack = 'S'.repeat(500_000);
    p.writeCrash(log, big, 'restart', now);
    const line = fs.readFileSync(log, 'utf8');
    assert(line.length < 6000, 'one crash line is short (was ' + line.length + ')');
    assert(/cut: 498000 more characters/.test(line), 'the line says it was cut');
    p.writeCrash(log, 'x'.repeat(300_000), 'restart', now);
    assert(fs.readFileSync(log, 'utf8').length < 12000, 'a non-error value is cut too');
    fs.writeFileSync(log, 'y'.repeat(p.MAX_LOG_BYTES));
    p.writeCrash(log, new Error('ZZ TEST after the cap'), 'restart', now);
    assert(fs.existsSync(log + '.1') && fs.statSync(log + '.1').size >= p.MAX_LOG_BYTES, 'the full file became the old file');
    assert(/after the cap/.test(fs.readFileSync(log, 'utf8')) && fs.statSync(log).size < 6000, 'a fresh file holds the new line');
    p.writeCrash(log, new Error('ZZ TEST second'), 'restart', now);
    fs.writeFileSync(log, 'z'.repeat(p.MAX_LOG_BYTES));
    p.writeCrash(log, new Error('ZZ TEST third'), 'restart', now);
    assert(fs.readFileSync(log + '.1', 'utf8').startsWith('z'), 'only one old file is kept: the newer full file replaced the older one');
    fs.rmSync(log + '.1');
    p.writeCrash(log, new Error('a'), 'restart', now - 60_000);
    fs.renameSync(log, log + '.1');
    assert(p.recentCrashCount(log, now) >= 1, 'crashes in the old file still count towards the window');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('public/electron.js no longer swallows uncaughtException', () => {
  const src = readFileSync('public/electron.js', 'utf8');
  const h = src.slice(src.indexOf("process.on('uncaughtException'"), src.indexOf("process.on('unhandledRejection'"));
  assert(!/kept alive/.test(h) && /crashPolicy\.writeCrash/.test(h) && /app\.exit\(/.test(h), 'the handler must write the crash and exit');
});

test('MirrorPanel user-visible text does not hard-code port 3100', () => {
  const lines = readFileSync('src/MirrorPanel.tsx', 'utf8').split('\n');
  const bad = lines.filter((l) => /port 3100/.test(l) && !/^\s*(\*|\/\/|\/\*)/.test(l));
  assert(bad.length === 0, `port 3100 in visible text: ${bad.map((l) => l.trim()).join(' | ')}`);
});

test('package.json has build:server script', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert(pkg.scripts?.['build:server'], 'build:server script missing');
});

test('electron.js loads the server in-process, never by spawning a binary', () => {
  const content = readFileSync('public/electron.js', 'utf8');
  // This asserted utilityProcess.fork() for a design that was never shipped —
  // it has been failing since before the file-transfer work, against code that
  // is correct. What it was really guarding is the SECOND assertion: on Windows,
  // process.execPath is the Electron binary, not Node, so spawning it relaunches
  // the whole app instead of starting the server. That trap is real and stays.
  assert(
    /require\(\s*serverDist\s*\)/.test(content),
    'electron.js must require() the built server bundle directly into the main process'
  );
  assert(
    !content.includes('process.execPath'),
    'electron.js must NOT use process.execPath (spawns the Electron binary, not Node)'
  );
  assert(
    !content.includes('utilityProcess.fork'),
    'the server runs in-process; reintroducing a child process needs the packaging and .env story revisited'
  );
});

test('preload.js uses contextBridge', () => {
  const content = readFileSync('public/preload.js', 'utf8');
  assert(content.includes('contextBridge'), 'contextBridge missing from preload.js');
});

// ── TypeScript ─────────────────────────────────────────────────────────────
test('TypeScript compiles without errors', () => {
  try {
    execSync('npx tsc --noEmit', { stdio: 'pipe' });
  } catch (e) {
    throw new Error('tsc --noEmit failed:\n' + e.stdout?.toString());
  }
});

// ── Escaping damage ────────────────────────────────────────────────────────
/**
 * A literal newline, tab or backspace inside a single-quoted string.
 *
 * This has now happened four times in this project, and it is always the same
 * mechanism: a file edited through a shell heredoc, where `\n` in the tool's
 * own string became a REAL newline in the source, and `\b` became a backspace.
 *
 * What makes it worth a build check rather than more care is how it fails.
 * A backspace inside a regex — `/\b(CGST|SGST)\b/` becoming a control
 * character — still compiles, still runs, and silently matches nothing: one of
 * those shipped live in the web app's voucher builder. A real newline inside a
 * quoted string is louder (it does not parse), but it lands as "Unterminated
 * string literal" at a line number that reveals nothing about the cause, which
 * is how it cost time on the go-live check.
 *
 * The web app has had this guard since the second occurrence. This repo did
 * not, which is why the fourth one landed here.
 */
test('no stray control characters in source strings', () => {
  const offenders = [];
  const roots = ['server/src', 'scripts', 'src'];

  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue;
        walk(full);
      } else if (/\.(ts|tsx|js|mjs|mts)$/.test(entry.name)) {
        const lines = readFileSync(full, 'utf8').split('\n');
        lines.forEach((line, i) => {
          // \b (0x08), \f (0x0c) and \v (0x0b) have no business in source at
          // all. A stray \r is normal on Windows and is not the bug.
          if (/[\x08\x0b\x0c]/.test(line)) {
            offenders.push(`${full}:${i + 1} — control character in source`);
          }
        });
      }
    }
  };

  roots.forEach(walk);
  assert(
    offenders.length === 0,
    `control characters found (almost certainly a heredoc turning \\b or \\n into the real thing):\n  ${offenders.join('\n  ')}`
  );
});

// ── The money path ─────────────────────────────────────────────────────────
test('pushAgent never retries a rejection Tally answered', () => {
  // A source-level guard, and only that: this repo has no way to run the agent
  // against a fake Tally, so nothing here proves the behaviour. What it does
  // prove is that the rule has not been quietly reverted.
  //
  // The rule: retries are for SILENCE (socket, timeout, Tally busy) — those
  // throw, and the catch block still retries them. A rejection that safePush
  // RETURNS is a verdict on an identical payload, so repeating it can only
  // repeat the verdict. Live evidence: Payments "1867/26-27" and "1853/26-27"
  // each burned all five attempts on the same duplicate-number rejection, and
  // "CHQ-545/26-27" burned three on a party ledger that does not exist.
  const src = readFileSync('server/src/services/pushAgent.ts', 'utf8');
  assert(
    !/res\.stage\s*===\s*"verify"\s*\?\s*job\.max_attempts\s*:\s*newAttempts/.test(src),
    'pushAgent is retrying answered rejections again — only the verify stage was being exhausted'
  );
  assert(
    /await fail\(job, job\.max_attempts, why, /.test(src),
    'the !res.ok branch must exhaust the retry budget: Tally already gave its answer'
  );
  assert(
    /await fail\(job, newAttempts, e\?\.message \?\? String\(e\), null\);/.test(src),
    'the catch block must KEEP retrying — a thrown error is silence, not a verdict'
  );
});

test('the number-collision recovery keeps its safety conditions', () => {
  // Source-level only — no fake Tally here, so this proves the conditions are
  // still written down, not that they hold at runtime.
  //
  // Dropping the voucher number and re-pushing is safe ONLY because of these:
  //   created=0    Tally says it wrote nothing, so a second attempt cannot
  //                duplicate. This is the one exception to "never retry".
  //
  // The retry carries the NEXT FREE NUMBER. Dropping the number instead was
  // tried, committed, and measured wrong: an imported voucher with no number
  // comes back created=0 exceptions=1, because "Automatic (Manual Override)"
  // is a setting for interactive entry and does not apply to XML import.
  //   Create only  an Alter/Cancel/Delete without its number is a different
  //                instruction, not the same one retried.
  //   once         the flag stops it recursing; a second refusal means the
  //                number was never the problem.
  const src = readFileSync('server/src/services/safePush.ts', 'utf8');
  // Isolate the condition itself. An earlier version asserted these strings
  // appeared ANYWHERE in the file and passed happily while the real condition
  // was gutted — `createBecameAlter` on line 221 carries the same two tests for
  // a different purpose, and it comes first. Mutation-testing caught that: two
  // of three deliberate breakages went unnoticed.
  const m = /const numberMayBeTaken =([\s\S]*?);/.exec(src);
  assert(m, 'the numberMayBeTaken condition is gone entirely');
  const cond = m[1];
  assert(/count\("CREATED"\)\s*===\s*0/.test(cond), 'lost the created=0 condition — a retry could now duplicate a voucher');
  assert(/action\s*===\s*"Create"/.test(cond), 'lost the Create-only condition');
  assert(/!retriedWithoutNumber/.test(cond), 'lost the once-only condition — the recovery can now recurse');
  assert(/exceptions\s*>\s*0/.test(cond), 'lost the exceptions condition');
  assert(/retriedWithoutNumber = false,/.test(src), 'the recursion flag must default to false for every ordinary caller');
  assert(/nextFreeNumber\(/.test(src), 'the retry must carry the next FREE number — omitting the number fails identically');
  assert(!/const \{ voucherNumber: _surrendered/.test(src), 'the drop-the-number recovery is back, and it does not work');
});

test('read-back matches on number first, and money only as a last resort', () => {
  // Order matters: the money fallback must sit BELOW number and narration so
  // it can only turn "not found" into "found", never re-match a numbered
  // voucher onto a different one.
  const src = readFileSync('server/src/services/safePush.ts', 'utf8');
  const byNumber = src.indexOf('fld(x, "VOUCHERNUMBER") === payload.voucherNumber');
  const byNarration = src.indexOf('fld(x, "NARRATION") === payload.narration');
  // The money fallback now lives in the exported pickByMoney(); what must hold
  // is where safePush CALLS it, which has to be after the number and narration.
  const byMoney = src.indexOf('mine = pickByMoney(vouchers, payload)');
  assert(byNumber > 0 && byNarration > byNumber, 'number must be matched before narration');
  assert(byMoney > byNarration, 'the party+amount fallback must come last');
  assert(/byMoney\.length === 1 \? byMoney\[0\] : undefined/.test(src), 'pickByMoney must accept ONE candidate or none — never pick between duplicates');
});

// ── Local server address (#121) ────────────────────────────────────────────
// The sync server's address is built in ONE place. Literal copies of
// localhost:3100 drift apart, and a push then goes to a server that is not
// the one the renderer is watching.
const serverUrl = await import('../src/config/serverUrl.ts').catch(() => null);
test('server address defaults to localhost:3100, as before', () => {
  assert(serverUrl, 'src/config/serverUrl.ts missing or not loadable');
  assert(serverUrl.resolveServerBase(undefined) === 'http://localhost:3100', 'default changed');
  assert(serverUrl.resolveServerBase('') === 'http://localhost:3100', 'blank must fall back to the default');
  assert(serverUrl.resolveServerBase('   ') === 'http://localhost:3100', 'whitespace must fall back to the default');
});
test('VITE_TALLY_PROXY overrides the server address', () => {
  assert(serverUrl, 'src/config/serverUrl.ts missing');
  assert(serverUrl.resolveServerBase('http://10.0.0.5:4100') === 'http://10.0.0.5:4100', 'override ignored');
});
test('no renderer file hard-codes localhost:3100 outside the constant', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, f.name);
      if (f.isDirectory()) { walk(p); continue; }
      if (!/\.(ts|tsx)$/.test(f.name)) continue;
      if (p.split('\\').join('/') === 'src/config/serverUrl.ts') continue;
      if (readFileSync(p, 'utf8').includes('localhost:3100')) offenders.push(p);
    }
  };
  walk('src');
  assert(offenders.length === 0, 'literal localhost:3100 still in: ' + offenders.join(', '));
});
test("electron.js has one port constant, read from PORT like the server", () => {
  const src = readFileSync('public/electron.js', 'utf8');
  assert(/const SERVER_PORT = parseInt\(process\.env\.PORT \|\| '3100', 10\)/.test(src), 'SERVER_PORT constant missing');
  const literal = src.split('3100').length - 1;
  assert(literal === 1, '3100 literal appears ' + literal + ' times, expected only the default in SERVER_PORT');
});

// ── Gate G5: the Tally request allowlist (rebuild task P0.6) ───────────────
// Builds every request type through the real builders and fails on a wildcard in a fetch
// list, a dated voucher or ledger read that fetches everything, or a collection id or object
// TYPE outside the allowlist. Pure: it never connects to Tally or Supabase. Needs server/node_modules.
test('Gate G5: every Tally request passes the allowlist (server/scripts/test-tally-request-allowlist.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-tally-request-allowlist.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|REAL SOCKET|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('request allowlist failed: ' + (out || e.message));
  }
});


// ── P2.1: the change watcher (counter moves drive the scans; CHANGE_WATCHER=off keeps the timed ones) ──
// Pure: a fake Tally and a fake clock, no socket. Needs server/node_modules.
test('P2.1: the change watcher passes its offline suite (server/scripts/test-change-watcher.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-change-watcher.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|REAL SOCKET|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('change watcher suite failed: ' + (out || e.message));
  }
});

// ── P2.8: the office PC's beat (time, version, Tally answering, last counter) on the lease write, once a minute, no extra Tally request ──
test('P2.8: the agent beat passes its offline suite (server/scripts/test-agent-beat.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-agent-beat.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('agent beat suite failed: ' + (out || e.message));
  }
});

// ── P2.7: a pushed voucher shows at once (the read-back written into the mirror, behind PUSH_MIRROR_NOW), no extra Tally request ──
test('P2.7: the push-to-mirror hook passes its offline suite (server/scripts/test-push-mirror.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-push-mirror.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('push mirror suite failed: ' + (out || e.message));
  }
});

// ── P2.1 follow-up: a push is one held stretch of Tally; every background reader waits for it ──
test('P2.1: a push holds Tally for its whole stretch (server/scripts/test-push-hold.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-push-hold.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|REAL SOCKET|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('push hold suite failed: ' + (out || e.message));
  }
});

// ── P2.2: the deletion check (a list compare finds and names deletions; OFF unless DELETION_CHECK=on) ──
// Pure: a fake Tally, a fake database and a fake clock, no socket. Needs server/node_modules.
test('P2.2: the deletion check passes its offline suite (server/scripts/test-deletion-check.ts)', () => {
  const tsx = join('server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert(existsSync(tsx), 'server/node_modules is missing - run: cd server && npm ci');
  try {
    execSync(`node "${tsx}" server/scripts/test-deletion-check.ts`, { stdio: 'pipe' });
  } catch (e) {
    const out = (e.stdout?.toString() ?? '').split(String.fromCharCode(10)).filter((l) => /FAIL|REAL SOCKET|passed,/.test(l)).join(String.fromCharCode(10));
    throw new Error('deletion check suite failed: ' + (out || e.message));
  }
});

// ── Results ────────────────────────────────────────────────────────────────
console.log(`\n${YELLOW}═══════════════════════════════════════${RESET}`);
console.log(` Results: ${GREEN}${passed} passed${RESET}  ${RED}${failed} failed${RESET}`);
console.log(`${YELLOW}═══════════════════════════════════════${RESET}\n`);

if (failed > 0) process.exit(1);
