<div align="center">

  <br />

  <img src="apps/docs/docs/public/logo.svg" alt="OpenBridge" width="96" />

  <br />

# OpenBridge

**Local-first home automation bridge for developers. Plugin-based, TypeScript-first, Homebridge-compatible.**

[![CI](https://github.com/nubisco/openbridge/actions/workflows/ci.yml/badge.svg)](https://github.com/nubisco/openbridge/actions/workflows/ci.yml)
[![GitHub release](https://img.shields.io/github/v/release/nubisco/openbridge)](https://github.com/nubisco/openbridge/releases)
[![npm](https://img.shields.io/npm/v/%40nubisco%2Fopenbridge)](https://www.npmjs.com/package/@nubisco/openbridge)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.23.4-339933)](https://nodejs.org/)
[![pnpm](https://img.shields.io/badge/pnpm-9-f69220)](https://pnpm.io/)
[![license](https://img.shields.io/github/license/nubisco/openbridge)](LICENSE)
[![CLA](https://img.shields.io/badge/CLA-required-0A7F5A)](docs/CLA-INDIVIDUAL.md)

</div>

---

## Table of Contents

- [Why OpenBridge?](#why-openbridge)
- [Features](#features)
- [Quick Start](#quick-start)
- [Development](#development)
- [Writing a Plugin](#writing-a-plugin)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Monorepo Structure](#monorepo-structure)
- [License](#license)

---

## Why OpenBridge?

Homebridge works, but it was designed for a different era. OpenBridge is built from scratch with a developer-first philosophy:

- **No cloud, no accounts**: the HAP bridge is published directly on your local network
- **Clean plugin SDK**: `setup / start / stop` lifecycle, one exported object, full TypeScript types
- **Drop-in Homebridge compatibility**: existing `platform` plugins work with zero modification
- **Built-in dashboard**: Vue 3 UI included; no separate install needed
- **Full HTTP API**: everything the UI does, your scripts can do too
- **MIT licensed**: no paid tiers, no gatekeeping. The only thing the daemon reports is an anonymous install count, and you can [switch it off](https://docs.nubisco.io/openbridge/guide/installation#anonymous-install-heartbeat)

---

## Features

- Plugin lifecycle management (load, start, stop, reload)
- HAP bridge via hap-nodejs: exposes accessories to Apple Home
- Homebridge platform plugin compatibility shim
- Vue 3 dashboard: accessories, plugins, logs, config editor, terminal
- REST API + WebSocket streams for logs and metrics
- Zod-validated JSON config
- Structured logger with in-memory buffer

---

## Quick Start

Three ways to install. Full details, including system and network requirements, are in the [Installation guide](apps/docs/docs/guide/installation.md).

### Install from npm

**Requirements:** Node.js 22.23.4 or newer. Node 20 is end of life and no longer gets security fixes, and earlier Node 22 releases are affected by the October 2026 Node.js security release.

```bash
npm install -g @nubisco/openbridge
openbridge
```

Open **http://localhost:8582**: the dashboard is bundled in the package and loads immediately.

```bash
openbridge --help          # usage
openbridge --port 9000     # run on a different port
```

State lives in `~/.openbridge` (config, plugins, HomeKit pairing), following the `HOME` of the user running the daemon.

### Run with Docker

For servers and NAS boxes. There is no image to pull: the [`docker-compose.yml`](docker-compose.yml) in this repository runs a stock `node:22.23.4-alpine` container that installs `@nubisco/openbridge` from npm into a volume on first boot, which is also what the in-app updater replaces.

```bash
curl -O https://raw.githubusercontent.com/nubisco/openbridge/master/docker-compose.yml
docker compose up -d
```

The first start spends a minute or two installing before the dashboard answers on port 8582. Host networking is required: HomeKit needs mDNS on your LAN, which a bridge network cannot provide. For the same reason, HomeKit pairing does not work under Docker Desktop on macOS or Windows; use npm there instead. See the [Installation guide](apps/docs/docs/guide/installation.md#docker) for pinning, upgrades and rollback.

### Install from source

**Requirements:** Node.js 22.23.4+, pnpm 9+, roughly 1 GB of free disk (`node_modules` lands around 720 MB).

```bash
# Install dependencies
pnpm install

# Build the runtime packages and the dashboard
pnpm build

# Start the daemon
node apps/daemon/dist/index.js
```

Open **http://localhost:8582**: the dashboard loads immediately.

### Platform notes

- **Alpine / musl** is a supported target, on x64 and arm64. The only native
  dependency, `node-pty`, is optional: without it everything runs normally and
  only the dashboard's interactive shell pane is disabled. `npm install -g @nubisco/openbridge`
  will try to build it and silently carry on if no compiler is present.
  To enable the shell pane on Alpine, install `build-base python3 linux-headers`
  before installing OpenBridge.
- **Building the docs site needs memory.** `pnpm build` covers the runtime
  packages and the dashboard only. The VitePress docs site is built separately
  with `pnpm build:docs` and needs more than 1 GB of RAM, so it is kept out of
  the default build to keep OpenBridge installable on small SBCs.
- **There is no authentication by default.** Anyone who can reach port 8582 has
  full control. Do not expose it to the internet; use a VPN or Tailscale.

---

## Development

```bash
# Build all packages once
pnpm build

# Start the daemon in watch mode (terminal 1)
pnpm --filter @nubisco/openbridge dev

# Start the UI dev server with HMR (terminal 2)
pnpm --filter @nubisco/openbridge-ui dev
# → UI at http://localhost:5174 (proxies /api and /ws to daemon on :8582)
```

To rebuild individual packages during development:

```bash
pnpm --filter @nubisco/openbridge-core dev       # watch mode
pnpm --filter @nubisco/openbridge-logger dev
```

---

## Writing a Plugin

```typescript
import { definePlugin } from '@nubisco/openbridge-sdk'

export default definePlugin({
  manifest: {
    name: 'my-plugin',
    version: '1.0.0',
    description: 'Does something useful',
  },

  async setup(ctx) {
    ctx.log.info('Setup: runs once at load time')
  },

  async start(ctx) {
    ctx.log.info('Start: begin plugin operation')
    // ctx.config has values from config.json
  },

  async stop(ctx) {
    ctx.log.info('Stop: clean up resources')
  },
})
```

For a full guide, see the [Plugin Development docs](apps/docs/docs/guide/creating-a-plugin.md).

---

## Configuration

Default config path: `~/.openbridge/config.json`

```json
{
  "bridge": {
    "name": "My OpenBridge",
    "port": 8582,
    "logLevel": "info"
  },
  "plugins": [
    {
      "name": "my-plugin",
      "enabled": true,
      "config": {
        "interval": 5000
      }
    }
  ]
}
```

See [Configuration Reference](apps/docs/docs/guide/config-reference.md) for all options.

### Signing in with Accord

The dashboard can require sign-in with Accord, Nubisco's sign-in service (`ACCORD_ENABLED`, `ACCORD_ISSUER` and the rest, in [Installation](apps/docs/docs/guide/installation.md#signing-in-with-accord)). With the `openbridge` app's client credentials (`ACCORD_CLIENT_ID`, `ACCORD_CLIENT_SECRET`), the bridge asks Accord about each person at sign-in, every five minutes for everyone holding a session or an MCP token, and when an MCP token is used, and ends access for anyone Accord no longer counts as a member.

**The trade-off:** when Accord cannot be reached, the bridge keeps everyone's sessions and asks again at the next check. It runs a house, so a network blip must not lock its people out. Someone removed while Accord is unreachable keeps access until the bridge can ask again (and a session lasts at most seven days).

Asking is an exception to Nubisco's rule that services hear about people through the Nubisco bus and never poll. The bus reaches only services on Cloudflare, and a bridge runs in a home. Decided by Jose on 2026-11-28.

---

## HTTP API

The daemon exposes a REST API on port 8582:

| Method | Path                       | Description                              |
| ------ | -------------------------- | ---------------------------------------- |
| GET    | `/api/health`              | Daemon status, version, and capabilities |
| GET    | `/api/plugins`             | List all loaded plugins                  |
| GET    | `/api/plugins/:id`         | Get a single plugin                      |
| POST   | `/api/plugins/:id/start`   | Start a plugin                           |
| POST   | `/api/plugins/:id/stop`    | Stop a plugin                            |
| GET    | `/api/accessories`         | List all HAP accessories                 |
| GET    | `/api/logs?plugin=&limit=` | Retrieve log entries                     |
| WS     | `/ws/logs`                 | Stream live logs                         |
| WS     | `/ws/shell`                | Interactive terminal (requires node-pty) |

`GET /api/health` reports which optional features are present:

```json
{ "status": "ok", "version": "0.29.0", "capabilities": { "shell": true, "ui": true } }
```

`capabilities.shell` is `false` when the optional `node-pty` dependency is not
installed; the interactive terminal is then unavailable and nothing else is affected.

Full reference: [HTTP API docs](apps/docs/docs/guide/api-reference.md).

---

## Monorepo Structure

```
openbridge/
  apps/
    daemon/     Node.js runtime: plugin loader + Fastify HTTP API + HAP bridge
                (published to npm as `@nubisco/openbridge`, dashboard bundled in)
    ui/         Vue 3 dashboard: accessories, plugins, logs, config, terminal
    cli/        Standalone CLI scaffold (not published; the daemon provides `openbridge`)
    docs/       VitePress documentation site
  packages/
    core/       Plugin types, registry, lifecycle, loader
    logger/     Structured logging with in-memory buffer + WebSocket
    config/     Zod-validated JSON config
    sdk/        definePlugin() helper for plugin authors
    compatibility-homebridge/  Homebridge platform plugin adapter
```

### Published packages

Everything below is released together, under one version, from a single git tag.

| npm package                                    | Source                              |
| ---------------------------------------------- | ----------------------------------- |
| `@nubisco/openbridge`                          | `apps/daemon`                       |
| `@nubisco/openbridge-core`                     | `packages/core`                     |
| `@nubisco/openbridge-logger`                   | `packages/logger`                   |
| `@nubisco/openbridge-config`                   | `packages/config`                   |
| `@nubisco/openbridge-sdk`                      | `packages/sdk`                      |
| `@nubisco/openbridge-compatibility-homebridge` | `packages/compatibility-homebridge` |

### Releasing

Releases are automated and should not be run by hand.

1. Merging to `master` runs semantic-release, which bumps the version, writes the
   CHANGELOG entry, commits and pushes a `vX.Y.Z` tag.
2. Publishing the resulting GitHub Release triggers
   [`npm-publish.yml`](.github/workflows/npm-publish.yml), which builds, packs each
   package with `pnpm pack` and publishes the tarballs to npm. It keys off the
   release rather than the tag because the tag points at a `[skip ci]` commit,
   which GitHub uses to suppress push-triggered workflows.

Authentication uses **npm trusted publishing** (OIDC), so there is no npm token
stored in the repository. Each package has this workflow registered as a trusted
publisher on npmjs.com, and npm accepts publishes only from it. Provenance
attestations are generated automatically, so every release is cryptographically
attested to the commit and workflow run it was built from, and CI fails the release
if an attestation is missing.

To inspect exactly what would be published, without publishing anything:

```bash
pnpm pack:check
```

That builds, stages the tarballs and asserts each one carries `dist`, a README and
a LICENSE, and that no `workspace:*` range survived into the published manifest.

---

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. All contributions are made under the [Individual CLA](docs/CLA-INDIVIDUAL.md).

---

## Security

To report a vulnerability, please use [GitHub Security Advisories](https://github.com/nubisco/openbridge/security/advisories/new) rather than opening a public issue. See [SECURITY.md](.github/SECURITY.md) for the full policy.

---

## Support this project

If OpenBridge is useful to you, consider [sponsoring the maintainer](https://github.com/sponsors/joseporto).

---

## License

MIT: see [LICENSE](LICENSE).

Part of the [Nubisco](https://nubisco.io) ecosystem.
