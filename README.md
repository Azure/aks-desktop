# AKS desktop

AKS desktop delivers an application focused experience for deploying and managing workloads on Azure Kubernetes Service.

Built on top of open-source [Headlamp](https://headlamp.dev), AKS desktop provides a guided, self-service UX built on supported AKS features and best practices. Designed to work within your existing environment and tools, it enables team collaboration through RBAC while abstracting complexity without removing control.

To learn how to get started with AKS desktop, create projects, deploy applications, and explore the full set of features, check out the [official AKS desktop documentation](https://aka.ms/aks/aks-desktop).

[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/11652/badge)](https://www.bestpractices.dev/projects/11652)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Azure/aks-desktop/badge)](https://scorecard.dev/viewer/?uri=github.com/Azure/aks-desktop)

## Installation

Please download the latest release for your platform from the [Releases](https://github.com/Azure/aks-desktop/releases/latest) page.

When a release includes signed checksums, follow
[Verifying release downloads](docs/verify-releases.md) to authenticate the
manifest and check your download.

AKS desktop checks GitHub for a newer release each time it starts and shows a
notice when there is one. After an upgrade, it also shows the release notes once.
To turn both off, set the `HEADLAMP_CHECK_FOR_UPDATES` environment variable to
`false`. The bell icon in the notice also turns both off, but the app has no
setting to turn them back on.

## Development

### Upgrade Insights preview

Enable **Upgrade Insights** in AKS Desktop's **Preview Features** settings
(off by default), sign in with the existing **Azure Account** flow, and explicitly
select the subscriptions to inspect. The Home sidebar inventory does not require
a Kubernetes context. Stored evaluations show upgrade risks and freshness;
generating an evaluation requires an exact-scope POST confirmation and **never
starts an upgrade**. This native integration uses preview API
`2026-08-02-preview` and needs no additional plugin or bridge server.

See the [feature guide](plugins/aks-desktop/src/components/UpgradeInsights/README.md)
for Azure permissions, safety boundaries, context disambiguation, and prototype
provenance.

### Building from source

Install Node.js 22.22.2 or newer. npm 10 and newer are supported; the repository
uses npm 12.2.3 in CI and for lockfile maintenance.

```bash
npm install --global npm@12.2.3
npm --version
```

Using the pinned version avoids unrelated lockfile changes when updating
dependencies.

```bash
npm install
npm start
```

On Windows, this step may be needed: the bundled Azure CLI contains files nested
deeper than the 260-character path limit allows from a long checkout path. Either
[enable long paths](https://learn.microsoft.com/windows/win32/fileio/maximum-file-path-limitation#enable-long-paths-in-windows-10-version-1607-and-later)
or clone to a short directory such as `C:\src\aks-desktop`. Otherwise the build
stops before extracting and reports how much shorter the path must be.

To build the application after installing dependencies:

```bash
npm run build
```

The default build targets the host architecture. Release targets can also be
built explicitly with `npm run build:linux:arm64`, `npm run build:mac:arm64`,
or `npm run build:win:arm64` on the corresponding host platform.

Windows ARM64 packages contain native ARM64 Electron and backend binaries.
The bundled Azure CLI and its Python runtime remain x64 and use Windows 11
ARM64's x64 emulation. The Windows release pipeline packages both installers
and collects them for ESRP signing. Native ARM64 CI checks unpacked application
startup; the unsigned ARM64 PR installer is available as a build artifact for
seven days. Installation and normal GUI startup still need an ARM64 owner to
validate them.

### Build output

The AKS tool setup stages `build/aks-tool-environment.cjs` beside the bundled CLI.
The product manifest selects it as the command-environment callback, so AKS verifies
its tool paths and digests and places them ahead of login-shell installations.
This policy is AKS-owned; Headlamp only invokes the configured app-owned callback.

After a successful build, the command prints the absolute output directory.
Installers, archives, and unpacked applications are written under the installed
Headlamp package, **not** a `dist/` directory at the repository root:

```text
node_modules/@headlamp-k8s/headlamp-source/source/app/dist/
```

| Platform | Packages in that directory | Unpacked application |
| --- | --- | --- |
| macOS | `.dmg` | `mac-arm64/AKS desktop.app` or `mac/AKS desktop.app` for x64 |
| Windows | `.exe` installer | `win-unpacked/AKS desktop.exe` for x64 or `win-arm64-unpacked/AKS desktop.exe` |
| Linux | `.AppImage`, `.tar.gz`, and `.deb` for x64 | `linux-unpacked/aks-desktop` for x64 or `linux-arm64-unpacked/aks-desktop` |

The files at the top level are the distributable packages; the platform
subdirectories contain unpacked builds used by `npm run test:distribution`.
The directory can contain output from earlier builds. Copy packages elsewhere
before cleaning or reinstalling dependencies, which can replace this generated
source package. See [distribution validation](MAINTENANCE.md#validate-a-distribution)
for the verification commands.

## Documentation

- [Cluster Requirements](docs/cluster-requirements.md) — What your AKS cluster needs for the best AKS desktop experience
- [Run AI Runway in an AKS desktop Project](docs/ai-runway-in-projects.md) — Configure Project quota and network policies for model deployment
- [Headlamp source configuration](packages/headlamp-source/README.md) — `headlampSource` and `headlamp` fields
- [Headlamp source maintenance](MAINTENANCE.md#headlamp-distribution) — Source updates and patch rebases
- [AKS Desktop Documentation](https://aka.ms/aks/aks-desktop)
- [AKS Managed Namespaces](https://learn.microsoft.com/en-us/azure/aks/managed-namespaces)

## Contributing

Check out the [CONTRIBUTING.md](CONTRIBUTING.md) file. More
details on how to contribute will come soon.

## Support

See [SUPPORT.md](SUPPORT.md) for information on how to get help with this project.

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft trademarks or logos is subject to and must [follow Microsoft’s Trademark & Brand Guidelines](https://www.microsoft.com/en-us/legal/intellectualproperty/trademarks). Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship. Any use of third-party trademarks or logos are subject to those third-party’s policies.
