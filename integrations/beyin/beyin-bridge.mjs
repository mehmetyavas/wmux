#!/usr/bin/env node
// beyin-bridge.mjs — logs finished agent turns from wmux into a MehmetOS
// (Obsidian) vault and, for agents without their own beyin hook, files a
// beyin receipt. Node >= 18, no runtime dependencies.
//
// Read-only on the wmux side: it only declares event/workspace/pane read
// capabilities and never writes metadata or terminal input.
//
// Usage:
//   node integrations/beyin/beyin-bridge.mjs [--vault <path>] [--dry]
//        [--receipt-agents codex,agy,opencode,omp,hermes] [--interval 2000]
//
// Env: BEYIN_VAULT (vault root), BEYIN_PYTHON (python executable).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WmuxClient, WmuxRpcError } from '../../examples/event-recorder/wmux-rpc.mjs';

const VERSION = '0.1.0';
const CLIENT_NAME = 'mehmetos.beyin-bridge';
const PERMISSIONS = ['events.subscribe:agent.lifecycle', 'workspace.read', 'pane.read'];
const RATIONALE = 'Logs finished agent turns (agent, workspace, cwd, last message) into the MehmetOS vault.';

// wmux agent slug -> beyin receipt harness. Claude is left out on purpose:
// Claude Code sessions in the vault already file receipts through their own
// Stop hook, so a second receipt would duplicate them.
const HARNESS = { codex: 'codex', agy: 'antigravity', opencode: 'opencode', omp: 'omp', hermes: 'hermes' };
const KINDS = new Set(['agent.stop', 'agent.stop_failure']);
const WS_REFRESH_MS = 30_000;
// Detector (screen-read) stops can fire several times per turn and also fire
// just before the agent's own hook stop. Hold them per PTY; a hook stop for the
// same PTY replaces them, otherwise the last one is written after this window.
const DETECTOR_HOLD_MS = 30_000;

function parseArgs(argv) {
  const a = {
    vault: process.env.BEYIN_VAULT || path.join(os.homedir(), 'Documents', 'GitHub', 'MehmetOS'),
    dry: false,
    receiptAgents: new Set(Object.keys(HARNESS)),
    interval: 2000,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--vault') a.vault = argv[++i];
    else if (k === '--dry') a.dry = true;
    else if (k === '--receipt-agents') a.receiptAgents = new Set(argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    else if (k === '--interval') a.interval = Math.max(500, Number(argv[++i]) || 2000);
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`unknown argument: ${k}`);
  }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (n) => String(n).padStart(2, '0');
const log = (m) => console.log(`[beyin-bridge ${new Date().toISOString()}] ${m}`);

// Markdown-safe single line: collapse whitespace, neutralise wiki links and
// pipes so terminal-program-controlled text cannot inject vault structure.
function clean(s, max = 600) {
  return String(s ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\[\[|\]\]/g, '')
    .replace(/\|/g, '/')
    .trim()
    .slice(0, max);
}

async function withApprovalRetry(fn, label) {
  let announced = false;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const rej = err instanceof WmuxRpcError ? err.rejection : undefined;
      if (rej?.reason !== 'identity-status') throw err;
      if (rej.status === 'denied' || rej.status === 'legacy') {
        log(`${label}: ${rej.status} — stopping. Restore via ~/.wmux/plugin-trust.json.`);
        throw err;
      }
      if (!announced) {
        log(`${label}: approve "${CLIENT_NAME}" in the wmux window`);
        announced = true;
      }
      await sleep(2000);
    }
  }
}

function listOf(res, key) {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.[key]) ? res[key] : [];
}

class Bridge {
  constructor(client, args) {
    this.client = client;
    this.args = args;
    this.ws = new Map(); // workspaceId -> { name, cwd, branch, cursor, bootId }
    this.lastWsRefresh = 0;
    this.held = new Map(); // ptyId -> timer for a held detector stop
    this.hooked = new Set(); // ptyIds that have sent a hook stop; their detector stops are ignored
  }

  dayFile(d) {
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const rel = path.posix.join('📊 700-Reports', 'wmux', `${day}.md`);
    return { day, rel, abs: path.join(this.args.vault, ...rel.split('/')) };
  }

  async refreshWorkspaces() {
    const res = await withApprovalRetry(() => this.client.rpc('workspace.list', {}), 'workspace.list');
    const seen = new Set();
    for (const w of listOf(res, 'workspaces')) {
      seen.add(w.id);
      const prev = this.ws.get(w.id);
      const info = { name: w.name ?? w.id, cwd: w.metadata?.cwd ?? '', branch: w.metadata?.gitBranch ?? '' };
      if (prev) {
        Object.assign(prev, info);
        continue;
      }
      // Start at the snapshot watermark: only turns that end from now on are logged.
      const snap = await withApprovalRetry(() => this.client.rpc('pane.list', { workspaceId: w.id }), 'pane.list');
      this.ws.set(w.id, { ...info, cursor: snap?.asOfSeq ?? 0, bootId: snap?.bootId ?? null });
    }
    for (const id of this.ws.keys()) if (!seen.has(id)) this.ws.delete(id);
    this.lastWsRefresh = Date.now();
  }

  async pollWorkspace(id, st) {
    const poll = await withApprovalRetry(
      () => this.client.rpc('events.poll', { workspaceId: id, cursor: st.cursor, types: ['agent.lifecycle'] }),
      'events.poll',
    );
    if (st.bootId && poll.bootId && poll.bootId !== st.bootId) {
      // wmux restarted: the old seq space is gone; re-anchor without replay.
      const snap = await this.client.rpc('pane.list', { workspaceId: id });
      st.bootId = snap?.bootId ?? poll.bootId;
      st.cursor = snap?.asOfSeq ?? 0;
      return;
    }
    st.bootId ??= poll.bootId;
    for (const ev of listOf(poll, 'events')) this.handle(ev, st);
    st.cursor = poll.resync ? (await this.client.rpc('pane.list', { workspaceId: id }))?.asOfSeq ?? poll.nextCursor : poll.nextCursor;
  }

  handle(ev, st) {
    if (ev.type !== 'agent.lifecycle' || ev.decision !== 'emit' || !KINDS.has(ev.kind) || !ev.agent) return;
    const key = ev.ptyId ?? `${ev.workspaceId}:${ev.agent}`;
    clearTimeout(this.held.get(key));
    this.held.delete(key);
    if (ev.source === 'hook') {
      this.hooked.add(key);
      return this.write(ev, st);
    }
    // A detector stop can fire mid-turn, long before the hook stop. Once a PTY
    // has proven it reports through hooks, trust only those.
    if (this.hooked.has(key)) return;
    this.held.set(key, setTimeout(() => {
      this.held.delete(key);
      this.write(ev, st);
    }, DETECTOR_HOLD_MS));
  }

  write(ev, st) {
    const d = new Date(ev.ts ?? Date.now());
    const failed = ev.kind === 'agent.stop_failure';
    const status = failed ? '❌ hata ile bitti' : ev.lastMessage?.endsWithQuestion ? '❓ soru soruyor' : '✅ bitti';
    const where = [st.cwd && `\`${clean(st.cwd, 200)}\``, st.branch && `(${clean(st.branch, 80)})`].filter(Boolean).join(' ');
    const msg = clean(ev.lastMessage?.text);
    const line = `- ${pad(d.getHours())}:${pad(d.getMinutes())} · **${ev.agent}** · ${clean(st.name, 80)} ${where} · ${status}${msg ? ` — ${msg}` : ''}\n`;
    const f = this.dayFile(d);

    if (this.args.dry) {
      log(`[dry] ${f.rel}: ${line.trim()}`);
    } else {
      fs.mkdirSync(path.dirname(f.abs), { recursive: true });
      if (!fs.existsSync(f.abs)) fs.writeFileSync(f.abs, `# wmux ajan turları — ${f.day}\n\nKaynak: beyin-bridge (wmux agent.lifecycle).\n\n`, 'utf8');
      fs.appendFileSync(f.abs, line, 'utf8');
      log(`logged ${ev.agent} turn → ${f.rel}`);
    }

    const harness = HARNESS[ev.agent];
    if (harness && this.args.receiptAgents.has(ev.agent)) {
      this.receipt({
        event_id: `wmux-${String(st.bootId ?? 'x').slice(0, 8)}-${ev.workspaceId}-${ev.seq}`,
        summary: `${ev.agent} turu ${failed ? 'hata ile bitti' : 'bitti'} (${clean(st.name, 80)}${st.cwd ? `, ${clean(st.cwd, 200)}` : ''}).${msg ? ` Son mesaj: ${msg}` : ''}`,
        refs: [f.rel],
      }, harness);
    }
  }

  receipt(payload, harness) {
    if (this.args.dry) return log(`[dry] receipt ${harness}: ${payload.event_id}`);
    const tmp = path.join(os.tmpdir(), `beyin-bridge-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8'); // no BOM: beyin.py rejects one
    const py = process.env.BEYIN_PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
    const pyArgs = [...(py === 'py' ? ['-3'] : []), 'beyin.py', 'receipt', '--file', tmp, '--harness', harness];
    const r = spawnSync(py, pyArgs, { cwd: this.args.vault, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    fs.rmSync(tmp, { force: true });
    if (r.status === 0) log(`receipt ${payload.event_id} filed`);
    else log(`receipt ${payload.event_id} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 300)}`);
  }

  async run() {
    for (;;) {
      try {
        if (Date.now() - this.lastWsRefresh > WS_REFRESH_MS) await this.refreshWorkspaces();
        for (const [id, st] of this.ws) await this.pollWorkspace(id, st);
      } catch (err) {
        if (err instanceof WmuxRpcError && err.rejection?.reason === 'identity-status') throw err;
        log(`poll error: ${err.message} — retrying`);
        this.lastWsRefresh = 0;
        await sleep(5000);
      }
      await sleep(this.args.interval);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('node integrations/beyin/beyin-bridge.mjs [--vault <path>] [--dry] [--receipt-agents a,b] [--interval ms]');
    return 0;
  }
  if (!fs.existsSync(path.join(args.vault, 'beyin.py'))) throw new Error(`no beyin.py in vault: ${args.vault}`);
  log(`vault = ${args.vault}${args.dry ? ' (dry run)' : ''}`);

  const client = new WmuxClient({ clientName: CLIENT_NAME, clientVersion: VERSION, onLog: log });
  await client.connect();
  await client.rpc('mcp.identify', { name: CLIENT_NAME, version: VERSION });
  const declared = await client.rpc('mcp.declarePermissions', { permissions: PERMISSIONS, rationale: RATIONALE });
  if (declared?.ok === false) throw new Error(`permission grammar rejected: ${JSON.stringify(declared.errors)}`);

  await new Bridge(client, args).run();
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    log(`fatal: ${err.message}`);
    process.exit(1);
  },
);
