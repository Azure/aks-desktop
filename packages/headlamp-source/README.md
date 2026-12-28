# Headlamp source package

`@headlamp-k8s/headlamp-source` materializes a pinned Headlamp revision. The
consumer install applies the reviewed aggregate patch to the installed package,
then the package bundles configured plugins and generates
the product manifest used by desktop and container builds.

The consumer's root `package.json` configures the package with the
`headlampSource` and `headlamp` objects described below. See the repository's
[maintenance guide](../../MAINTENANCE.md) for the source update and patch rebase
workflow.

## Ownership and tests

This package is consumer-independent; AKS Desktop is one consumer. Product
branding, versions, plugin selections, command policy, external-tool selections,
and downstream patches belong to the consuming project and enter through its
configuration. Package helpers must not import that project's build code or assets.

`src/lib/*.test.ts` uses synthetic consumer projects, and `test/` covers the
package's own contracts and script documentation. These tests must not require
an AKS checkout or an installed AKS application. Install the package's locked test
toolchain with `npm ci --ignore-scripts`, then run `npm run test:helpers` from this
package directory; `npm run test:package` runs only package contracts. Skipping
lifecycle scripts avoids materializing consumer-configured Headlamp source when
only testing the reusable helpers.

Tests of AKS's real manifest, locks, plugins, icons, version, and installed patched
source live in the existing repository-level
[`test/integration/headlamp-package.test.ts`](../../test/integration/headlamp-package.test.ts).
The root `npm run test:headlamp-package` command runs both the package contracts
and those consumer integration tests in CI.

## `headlampSource`

`headlampSource` contains the exact Headlamp Git revision to build.

| Field | Required | Description |
| --- | --- | --- |
| `revision` | Yes | Full 40-character Git SHA to fetch, verify, materialize, and include in build metadata. |

`revision` is the only allowed field in `headlampSource`.

```json
{
  "headlampSource": {
    "revision": "7ce01fceac891f6dba09420cb102ad6ba7ecc519"
  }
}
```

The repository is fixed to `https://github.com/kubernetes-sigs/headlamp.git`.
Changing `revision` selects a different source tree and generates package version
`0.0.0-main.<sha8>`. Use the
[maintenance workflow](../../MAINTENANCE.md#update-the-headlamp-commit) instead
of editing generated package metadata, lockfile entries, or patches separately.

### Script API

`src/lib/update-source.ts` exports these typed functions:

| Function | Parameters | Returns |
| --- | --- | --- |
| `sourceVersion(config)` | `{ revision }` | Package version in the form `0.0.0-main.<sha8>`. |
| `prepareHeadlampSource(options?)` | `{ rootDir?, packageDir?, sourceDir? }` | `{ packageDir, prepared }`. Materializes the configured commit and aggregate patch when needed. |
| `updateHeadlampSource(options)` | `{ sourceDir, rootDir?, packageDir?, revision? }` | `{ packageDir, patchPath, version }`. Updates source metadata, lockfile selection, and patch integrity. |

The CLI accepts `--source`, optional `--revision`, and `--root`.

### Install script policy

npm 12 blocks dependency lifecycle scripts unless the nearest project manifest
approves them. The patched Headlamp app approves only Electron because its
postinstall downloads the desktop runtime required by `npm start`. npm 10 runs
dependency lifecycle scripts according to its standard policy. The app lockfile
omits registry `resolved` metadata, so npm cannot match a version-pinned approval;
consumer integration tests instead require the declared Electron range to start at the
exact locked version.

Local development starts the backend, frontend, and Electron client as separate
processes. Their scripts share the development-only backend token `headlamp` so
Electron tray requests and renderer requests authenticate to the external
backend. Packaged apps do not use that override and continue to generate a fresh
random token for their self-hosted backend.

## `headlamp`

`headlamp` describes the product manifest, packaged resources and tools, and
plugins. The package adds the root package version to `product.version` when it
generates the manifest. Consumer-only `build` data and plugin source fields are
not copied into the generated runtime manifest.

### Product fields

| Field | Required | Description |
| --- | --- | --- |
| `product.name` | Yes | Stable product identifier. |
| `product.productName` | Yes | User-visible product name. |
| `product.appId` | By desktop build | Application identifier used by Electron packaging. |
| `product.artifactName` | By desktop build | Artifact filename template. Electron builder substitutions such as `${version}`, `${os}`, `${arch}`, and `${ext}` are supported. |
| `product.releaseRepository` | With update checks | GitHub `owner/name` repository whose `v<version>` releases drive update notices and release notes. Omitting it uses Headlamp's releases. |
| `product.errorReporting` | No | Crash-report action configuration. `githubIssueUrl` is the full GitHub issue creation URL and may include query parameters such as `labels`; optional `buttonLabel` replaces Headlamp's translated default. |
| `product.protocols` | No | Protocol registration metadata. `name` is the display name and `schemes` lists handled URI schemes. |
| `checkForUpdates` | No | Whether the packaged application checks for updates. Defaults to on, and off in development. Setting it overrides the `HEADLAMP_CHECK_FOR_UPDATES` environment variable. |
| `legalDocuments` | No | Legal document descriptors. Each entry has an `id`, display `title`, and packaged `file` name. |
| `platforms` | By desktop build | Per-platform packaging metadata. `linux`, `mac`, and `win` may define `executableName`; `mac` may also define `appId`. |
| `runCommands` | No | Reviewed command grants for exact plugin identities and inventories. `commands` (or `commandSets`) authorizes execution. A separate optional `approvedCommands` list supplies default consent for development or shipped plugins only; requests must match both lists to skip the prompt, and saved denials still apply. Empty approval arguments match only no-argument invocations. |

Additional product-manifest fields supported by Headlamp may be placed under
`headlamp`; they are copied to the generated manifest unless they are the
consumer-only `build` field.

### `githubOAuth`

Optional GitHub App browser sign-in configuration. Omit it for products that do
not use GitHub authentication. The desktop host implements authorization-code
exchange and refresh; consumers supply their own application identity.

| Field | Required when configured | Description |
| --- | --- | --- |
| `githubOAuth.clientId` | Yes | GitHub App client ID (not its numeric app ID). |
| `githubOAuth.clientSecret` | Yes | GitHub App public/native-client credential used for code exchange and refresh. |

These values are copied into the packaged product manifest. A credential shipped
in a desktop app is extractable and must not be treated as a confidential
server-side secret. User access and refresh tokens remain separate and should be
persisted through the existing plugin-scoped encrypted storage API.

The GitHub App registration must allow the product's
`<protocol-scheme>://oauth/callback` URL. Development uses
`http://localhost:48321/oauth/callback`, with the listener bound only to loopback.
The app must issue expiring user access tokens and refresh tokens. Permissions
come from the GitHub App registration, not OAuth scopes supplied by a plugin.
Authorization uses per-flow S256 PKCE, binding the authorization code to a verifier
held only by the desktop host. The verifier is not sent in the browser URL.

OAuth access also requires `githubOAuth: true` on the exact plugin's `runCommands`
policy. The default is no grant; user-installed plugin policies cannot request it.
The loader verifies plugin provenance and injects a private `pluginGitHubOAuth`
facade with `startGitHubOAuth`, `onGitHubOAuthCallback` (returning an unsubscribe
function), and `refreshGitHubOAuth`. Tokens return through capability-authorized
requests and this facade's local listeners, never a global callback event. The
old unrestricted methods on `window.desktopApi` are not available. Products must
update consumers to use the injected facade rather than falling back to a global
bridge. Like existing private plugin capabilities, this limits direct privileged
API access; it does not sandbox plugins that share a JavaScript realm.

### `build`

| Field | Required | Description |
| --- | --- | --- |
| `build.manifest` | Yes | Path to the generated product manifest, relative to the materialized Headlamp app directory. The path must remain inside that directory. |
| `build.productNames` | No | Product display-name overrides keyed by `linux`, `mac`, or `win`. The selected name replaces `product.productName`; the package identifier and release version remain unchanged. |
| `build.icons` | No | Product-owned packaging icons keyed by `linux`, `mac`, or `win`. Each path is relative to the consumer repository root. The active platform's file must exist; manifest generation resolves it for Electron Builder. The macOS icon also supplies the default DMG volume icon. |
| `build.frontendEnvironment` | No | Public `REACT_APP_*` values written by the consumer's frontend-environment build step to `.env.local` before development or packaging. Values are strings, or `{ "file": "project-relative.svg" }` references to PNG/SVG assets embedded as data URLs. This supplies error-page graphics without runtime asset-path dependencies. Never place secrets in this object. |
| `build.resources` | Yes | Resources copied into the application. Each entry has `base`, `from`, and `to`. |
| `build.resources[].base` | Yes | `headlampApp` resolves `from` from the Headlamp app directory; `project` resolves it from the consumer repository root. |
| `build.resources[].from` | Yes | Source path beneath the selected base directory. |
| `build.resources[].to` | Yes | Destination path in the packaged application. |
| `build.externalTools` | Yes | Tools included in the product manifest with generated SHA-256 verification data. |
| `build.externalTools[].id` | Yes | Stable tool identifier. |
| `build.externalTools[].platforms` | Yes | Platform records keyed by `linux`, `darwin`, or `win32`. The active build platform must have a record. |
| `build.externalTools[].platforms.<platform>.file` | Yes | Tool file relative to the materialized Headlamp app directory. |
| `build.externalTools[].platforms.<platform>.path` | Yes | Tool path in the packaged application. |
| `build.externalTools[].platforms.<platform>.verificationPath` | No | Packaged file to verify when it differs from `path`; defaults to `path`. |

### `plugins`

`headlamp.plugins` is required and must be an array. Bundle names and package
identities must be unique, including case-insensitive comparisons.

| Field | Required | Description |
| --- | --- | --- |
| `name` | Yes | Unscoped bundle directory name. It may contain letters, numbers, `.`, `_`, and `-`. |
| `packageName` | Yes | Exact npm package identity expected in the plugin's `package.json`. Scoped names are supported. |
| `enabledByDefault` | No | Boolean default written to the bundled plugin metadata. A saved user preference still takes precedence at runtime. |
| `source` | One source field | A repository-relative workspace path, or `{ "type": "package" }` for a prebuilt dependency under `node_modules`. Workspace plugins are installed and built before bundling. |
| `archive` | One source field | HTTPS URL handled by Headlamp's shipped-plugin installer. Requires `sha256`. |
| `file` | One source field | Local packaged-plugin input handled by Headlamp's shipped-plugin installer. Requires `sha256`. |
| `sha256` | For `archive` or `file` | A 64-character hexadecimal SHA-256 digest. |

Each plugin must declare exactly one of `source`, `archive`, or `file`.

### `runCommands`

Top-level `headlamp.runCommands` records the commands the product allows plugins
to run. It is separate from `headlamp.plugins`. An optional build-only `targets`
array on a policy selects the platform/architecture pairs, such as `["win32-x64"]`,
whose builds include that policy. Policies without `targets` apply everywhere.
The field is removed from the generated manifest, and an invalid value fails the
build.

Each policy selects one runtime
environment and plugin installation location, identifies one or more plugins,
and declares their command grants:

```json
{
  "environment": "production",
  "pluginLocation": "shipped",
  "plugins": [
    {
      "bundleName": "example-plugin",
      "packageName": "@example/plugin"
    }
  ],
  "commands": [
    {
      "tool": "examplectl",
      "args": ["project", "list"],
      "allowTrailingArgs": true
    }
  ]
}
```

`environment` is `development` or `production`. `pluginLocation` is
`development`, `user`, or `shipped`. Each plugin identity pairs its bundle
directory with its package name. In each command, `tool` is the executable
name, `args` is the required argument prefix, and `allowTrailingArgs` allows
arguments after that prefix. Use `tool`, not `command`.

Commands resolve from Headlamp's sanitized system `PATH` by default. A product
that intentionally runs a binary supplied by the plugin may add
`pluginExecutables: [{ "tool": "examplectl" }]` to the policy. Each entry contains
only a granted `tool`; Headlamp maps it to the fixed path `bin/<tool>`.
Headlamp does not fall back between plugin and system
origins. Managed user/shipped plugin executables require app-owned integrity
receipts, including production installation provenance for user plugins.
The operator-controlled development inventory has no production receipt; it is
not equivalent to catalog installation. Product-bundled tools can continue to
use the sanitized system path without `pluginExecutables`.

Only the product may define command grants. A plugin's own `package.json` must
not declare `headlamp.runCommands`, because plugin-controlled grants would let
the plugin authorize itself. Headlamp validates the product policy and enforces
it in the Electron main process before starting a command.

## Example

```json
{
  "headlampSource": {
    "revision": "0123456789abcdef0123456789abcdef01234567"
  },
  "headlamp": {
    "product": {
      "name": "example-desktop",
      "productName": "Example Desktop",
      "appId": "com.example.desktop",
      "artifactName": "example-${version}-${os}-${arch}.${ext}"
    },
    "checkForUpdates": false,
    "build": {
      "manifest": ".example/product-manifest.json",
      "resources": [
        {
          "base": "project",
          "from": "LICENSE.txt",
          "to": "LICENSE.txt"
        }
      ],
      "externalTools": []
    },
    "plugins": [
      {
        "name": "example-plugin",
        "packageName": "@example/plugin",
        "source": "plugins/example-plugin",
        "enabledByDefault": true
      }
    ]
  }
}
```