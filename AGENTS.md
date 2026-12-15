# AGENTS.md — mehmetyavas/wmux fork

This is a personal fork of [openwong2kim/wmux](https://github.com/openwong2kim/wmux)
(MIT). Upstream's `CLAUDE.md`, `DESIGN.md` and their rules stay in force and
are not edited here, so upstream merges stay clean. This file only adds the
fork's own rules.

## 1. Remotes and branches
- `origin` = this fork, `upstream` = openwong2kim/wmux.
- Sync: `git fetch upstream && git merge upstream/main` on `main`.
- Fork work happens on `fork/<topic>` branches and lands on `main` by PR.

## 2. Where fork code lives
- Prefer **out-of-core** integrations: external programs that talk to wmux
  over its JSON-RPC pipe (`docs/PROTOCOL.md`, `docs/api/mcp-plugin-spec.md`),
  under `integrations/<name>/`. Touch `src/` only when the substrate API cannot
  do the job; record such a change in §4.
- Integrations declare the narrowest capability set they need and reuse
  `examples/event-recorder/wmux-rpc.mjs` as the transport.

## 3. Language and style
- Repo artifacts (code, comments, commits, docs) are English, as upstream's
  `CLAUDE.md` requires. Vault output written by integrations may be Turkish.
- No runtime dependencies in integrations (Node >= 18 built-ins only).
- Text that comes from terminal programs is untrusted: collapse and escape it
  before writing it to Markdown.

## 4. Integrations
| Name | Path | What it does |
|---|---|---|
| beyin-bridge | `integrations/beyin/` | Logs finished agent turns to the MehmetOS vault; files beyin receipts for non-Claude agents. |

Core (`src/`) deviations from upstream: none.

## 5. Validation, auth, data, errors
- Auth: the per-user token in `~/.wmux-auth-token` plus the wmux plugin
  approval prompt (enforce mode). Never bypass or pre-seed `plugin-trust.json`.
- Validation: integrations treat every event field as optional and skip events
  they do not understand.
- Errors: approval denial stops the integration; transient RPC errors retry.
