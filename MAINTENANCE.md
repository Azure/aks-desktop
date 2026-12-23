# Maintenance

## CI npm version

CI installs npm from [`.config/npm/package.json`](.config/npm/package.json)
and its committed lockfile using `npm ci --ignore-scripts`. Workflows install
directly into `.config/npm`, outside the root `node_modules` removed by clean
installs. The native Windows CI wrapper copies the same manifests into its
existing runner temporary directory.
The lockfile retains SHA-512 integrity without registry-specific download URLs
so both the public registry and 1ES package-feed proxies can resolve the tarball.

When changing the root `packageManager`, update the exact npm dependency in
`.config/npm/package.json` to match, then regenerate its integrity hashes:

```bash
npm install --prefix .config/npm --package-lock-only --ignore-scripts --no-audit --no-fund --omit-lockfile-registry-resolved --registry=https://registry.npmjs.org
node --test build/windows-ci.test.cjs
```

Knip is pinned to `6.45.1` because the 1ES npm mirror does not currently provide
`6.46.x`. Before updating the pin, verify that the new version's tarball downloads
from both npmjs and `https://packagefeedproxy.microsoft.io/npm/`.

## Windows installer ASLR

Windows distributable builds use the ASLR-capable NSIS 3.04 Unicode/non-solid
zlib launcher in `build/nsis-aslr/`. Both payload architectures share this x86
launcher. Packaging copies electron-builder's cached stock bundle into a unique
temporary directory, replaces one stub, and verifies all 343 files against
independent SHA-256 manifests before using the compiler or elevation helper.
The copy is removed after packaging, including failures; no patched cache is kept.
A caller's `ELECTRON_BUILDER_NSIS_DIR` still wins and is never removed, but the
finished installer must pass the same structural PE relocation gate.
Default staging fails before build steps if the temporary path is incompatible with
electron-builder's Windows override check. Set `TEMP` and `TMP` to an existing absolute
directory without shell metacharacters (for example `C:\Temp`) and restart the build.
Spaces in the path are supported.

Use `npm run nsis:rebuild-stubs` to rebuild, or
`build/nsis-aslr/build-stubs.sh --check` to compare without editing. See the
[recipe and provenance](build/nsis-aslr/README.md) for the pinned image, snapshot,
packages, source and patches. CI independently rebuilds on Linux. If the snapshot
stops resolving, investigate before refreshing pins and proving byte identity again.
The installed configuration/template contracts fail on unsupported target, toolset,
Unicode or script/include drift: re-evaluate the single replacement and compiler
pairing rather than just updating expectations. The separate `nsis-resources`
bundle is outside this repair and its manifest.

Packaging is Windows-host-only to pair the stub with the bundle's Windows
`makensis.exe` v3.04; the Linux/macOS compiler variants are incompatible. Every
finished installer is checked before build success, but this does not prove Windows
loader randomization, install/upgrade/uninstall, signing or Guardian acceptance.
Check the installed uninstaller separately (an installed-copy/extraction gate, not
an automated per-build check). After release signing, re-run
`tsx build/nsis-aslr/pe-relocations.ts <installer>...` on both signed installers and confirm
ESRP verification and zero active/baselined BA2009 before removing the temporary
Guardian baselines in a separate change. NSIS notices follow the existing generated
NOTICE process; its source license is retained beside the recipe.

## Headlamp source

AKS Desktop builds a pinned Headlamp commit from `packages/headlamp-source/`.
The root `package.json#headlampSource` is the source of truth. The setup scripts
copy Headlamp into the ignored `packages/headlamp-source/source/` directory.

The numbered files listed in `patches/series` are the patches we review and
maintain. npm combines them into the tracked
`patches/headlamp-source@<version>.patch` file.

### Carried patches

The current stack is rebased onto Headlamp main at
`7ce01fceac891f6dba09420cb102ad6ba7ecc519`:

| Patch | Upstream source | Carried revision |
| --- | --- | --- |
| `0080` | AKS Desktop compatibility marker | Downstream-only; context rebased for series order |
| `5681` | [Cluster status fall-through, PR #5681](https://github.com/kubernetes-sigs/headlamp/pull/5681) | `e989736c5ad1441592c9a74e1d55260eeafa13da` (merged upstream in `b49841fcbffec19e84ea4a6e782cccc0c96036f8`, after the pin; test store seeded from `initialState` and unused `useMemo` import dropped to fit the pin) |
| `7505` | [Cluster pre-open hooks and proxy lifecycle, PR #7505](https://github.com/kubernetes-sigs/headlamp/pull/7505) | `0df913771474f27a00552cc55951612d70ac072f` (rebased carried range, including upstream quit fix `d28a80377719e35b232eee7ba91aebbe08b21f49`) |
| `7605` | [Activity resize guard from Headlamp PR #7605](https://github.com/kubernetes-sigs/headlamp/pull/7605) | `02b96b773e3b8453ea4961f286acb269751f82a9` only |
| `7683` | [Legacy GitHub token migration, PR #7683](https://github.com/kubernetes-sigs/headlamp/pull/7683) | `1a60fa08ae7651b898a243280f3742d769255134` |
| `8147` | [Private GitHub browser OAuth, PR #8147](https://github.com/kubernetes-sigs/headlamp/pull/8147) | `1146185af190ec0d0426f81f06f5d664bc8d1c3d` |
| `8329` | [Activity renderer test timer isolation, kubernetes-sigs/headlamp#8329](https://github.com/kubernetes-sigs/headlamp/pull/8329) | `6f0a49b49cd701b10408e19c8c5d820636e6e8f5` |
| `8518` | [Kubeconfig null contexts, PR #8518](https://github.com/kubernetes-sigs/headlamp/pull/8518) | `946c24c7b0541c1ddabb1691e58a9c07ee87d99d` (merged upstream in `1cd5ad766eae562129942927e9e252aea3ae2a9c`, after the pin) |
| `8519` | [Plugin cluster delete handler, PR #8519](https://github.com/kubernetes-sigs/headlamp/pull/8519) | `ad4ef506e0762f892153f53fedb01cd5922fbbc5` (rebased onto `7505`, which keeps the built-in Delete beside plugin menu items) |
| `8822` | [Plugin translation for non-React code, PR #8822](https://github.com/kubernetes-sigs/headlamp/pull/8822) | `e3008e0a2f6ed75a974258e986eebf33d6282b46` (merged upstream in `14eeffdf0bf7db84551565c43883d69fbd89f758`, after the pin; docs, example plugin and `headlamp-plugin` package hunks dropped; `pluginLib` snapshot adapted) |
| `8823` | [Cluster status `defaultStatus`, PR #8823](https://github.com/kubernetes-sigs/headlamp/pull/8823) | `37134ee859254424d55e00d81c0150a2283b4933` (merged upstream in `656479b62951279e48ec0a4ec7bf3dafe7f10627`, after the pin; adapted on top of `5681`; generated API docs and registry JSDoc dropped) |

Patches `0072` (PR #7958), `7685`, `7712`, `7726`, `7727`, `7731`, `7744`, and
`7746` are included in this pin and no longer carried. Keep each numbered
patch refresh or removal in its own commit, followed by the source pin,
generated aggregate, metadata, and integration-test updates.

The `7505` patch replaces the legacy `0071` filename. It retains the existing
carried range and adds only the upstream quit-ordering follow-up, not unrelated
later changes from that PR. Its context is rebased after the downstream-only
`0080` marker to preserve numeric series order.
The follow-up resumes quit on a new event-loop turn after cleanup.
Keep this ordering when refreshing the patch: an immediately resolved cleanup
must not re-enter Electron's original prevented `before-quit` dispatch.

Patch `7605` carries only the missing-window guard for delayed activity resize
callbacks, not the resource-map feature from that PR. It prevents callbacks that
outlive a frontend test window from throwing during teardown.

### Update the Headlamp commit

Use a clean Headlamp checkout at the commit to adopt:

```bash
git -C /path/to/headlamp checkout <full-commit-sha>
npm run headlamp:source -- \
  --source /path/to/headlamp \
  --revision <full-commit-sha>
npm install
npm run test:headlamp-patches
npm run test:build
```

`headlamp:source` updates:

- `headlampSource.revision`
- the local package version and dependency
- `package-lock.json`
- the combined patch named for the package version

If a numbered patch no longer applies, rebase it as described below. If its
upstream PR is included in the new commit, remove it from `patches/series` and
delete its numbered patch before rebuilding the combined patch.

Keep the pin, package metadata, lockfiles, series, numbered patches, and
combined patch synchronized in the same PR. Never edit the installed package
in `node_modules`.

### Including new PRs as patches

Use the upstream Headlamp PR number, not a local counter, and export its commits
from a clean Headlamp worktree. Use the PR's base and head SHAs so original
authorship and dates are preserved:

```bash
git -C /path/to/headlamp format-patch --stdout --no-signature \
  <pr-base-sha>..<pr-head-sha> \
  > patches/8095-headlamp-upstream-plugin-menu-reload.patch
```

Add the patch to `patches/series` in numeric order:

```text
8095 source 8095-headlamp-upstream-plugin-menu-reload.patch
```

Use `source` for changes applied to Headlamp source. Use `package` only for
changes to the source-bearing npm package itself. Then regenerate and validate:

```bash
npm run headlamp:patches
npm install
npm run test:headlamp-patches
npm run test:build
```

When the upstream PR changes, regenerate the same numbered file and rerun these
commands. When it merges and the pin includes it, remove the patch.

### Rebase patches after a conflict

Apply patches in `patches/series` order to a clean checkout of the new Headlamp
commit. Resolve conflicts with Git so commit boundaries and mailbox metadata are
retained:

```bash
root=$PWD
git -C /path/to/headlamp checkout -b rebase-aks-desktop <new-headlamp-sha>
git -C /path/to/headlamp am -3 "$root/patches/0018-headlamp-upstream-<topic>.patch"
```

After resolving any conflict, continue with `git am --continue`, record the
range added by that numbered patch, and export it again with `git format-patch`.
Apply the next patch on top of that result. Rebase `source` entries before
`package` entries.

After all entries apply:

```bash
npm run headlamp:patches
npm install
npm run test:headlamp-patches
npm run test:build
```

Run the Headlamp typecheck, lint, focused tests, and packaged-runtime checks for
the code touched by the rebased patches.

### Validate a distribution

```bash
npm run headlamp:assemble
npm run headlamp:doctor
npm run build
npm run test:distribution
```

`npm run build` targets the current host. Architecture-specific commands include
`build:linux:arm64`, `build:mac:arm64`, and `build:win:arm64`.
Linux headless CI passes `-- --no-sandbox` to `test:distribution`.

Successful build commands print the absolute output directory. Packages and
unpacked applications are in
`node_modules/@headlamp-k8s/headlamp-source/source/app/dist/`, not the repository
root's `dist/`. See [build output](README.md#build-output) for each platform's
installer formats and unpacked paths. Copy artifacts out of this generated
package before reinstalling dependencies or deleting `node_modules`.

### Trigger 1ES builds

Install the Azure DevOps CLI extension and sign in:

```sh
az extension add --name azure-devops
az login
```

Queue all release builds from the required Git ref:

```sh
org=https://dev.azure.com/AzureContainerUpstream
project=Kubernetes
branch=refs/heads/main
az pipelines run --organization "$org" --project "$project" --id 1003 --branch "$branch" # Windows
az pipelines run --organization "$org" --project "$project" --id 1001 --branch "$branch" # Linux
az pipelines run --organization "$org" --project "$project" --id 1000 --branch "$branch" # macOS
```

Use `refs/heads/<branch>` for another branch. Each command prints its build ID;
check it with:

```sh
az pipelines build show --organization "$org" --project "$project" --id <build-id>
```

### Sign release checksums

After production signing and notarization finish, attach the final artifacts
to the GitHub release draft and run **Sign release checksums** from `main`.
The workflow signs the complete attached asset set without rebuilding or
replacing installers, and leaves publication to the maintainer. See
[release handoff and download verification](docs/verify-releases.md) for
reruns, failure recovery, and explicit retrospective signing.

### macOS release architecture

The AzureContainerUpstream organization currently has no available hosted
ARM64 macOS runner, and the AKS Desktop project can run only one hosted macOS
job concurrently. Separate x64 and ARM64 build jobs would therefore run one
after the other while repeating checkout, dependency installation, cache
restore, certificate import, and keychain setup.

`.github/workflows/1es-pipeline-mac.yml` intentionally builds both packages in
one Intel-hosted job. It builds x64 first, then cross-packages ARM64. The ARM64
package contains native ARM64 Electron, Go, Azure CLI, Python, and extension
dependencies; host Python is used only to resolve those extension dependencies
without executing target code.

The second package reuses architecture-independent frontend, translation,
plugin, icon, and compiled Electron assets. It must still reinstall native app
dependencies, stage target-specific external tools, regenerate the product
manifest, build the Go backend, run Electron Builder, and verify the package.
The Intel worker cannot launch the ARM64 app, so ARM64 runs packaged-tool checks
instead of the Electron launch smoke. Signing and notarization remain separate
per architecture after the shared build job.

Do not split the build job unless both an ARM64 macOS runner and at least two
concurrent macOS jobs are available. After changing this flow, validate both
unsigned artifacts and their signing and notarization stages.

#### Azure CLI extension wheel lock

Every Azure CLI extension archive is pinned by URL and SHA-256 in
`package.json#config.externalTools.azureCli.extensionPackages`. Native builds
download those exact archives, verify their checksums, and pass the local wheel
to `az extension add --source`; do not replace this with name-based installation
from the live extension index.

Every packaged runtime additionally pins its complete target-specific Python
dependency closure in `build/azure-cli-<platform>-<runtime-arch>-requirements.txt`.
Tracked locks cover macOS x64/ARM64, Linux x64/ARM64, and Windows x64. Windows
ARM64 packages intentionally use the x64 runtime and therefore the Windows x64
lock. Each `# roots` header records which extension owns the locked transitive
closure.

pip downloads the selected lock with `--require-hashes`, then installs the
reviewed extension wheels with `--no-index` from the completed local wheelhouse.
Cache identity includes the target lock checksum and verified-wheel policy
version. Before any version-based reuse decision, cache verification rehashes
every wheel and compares every installed file against authenticated wheel
`RECORD` data. Every platform reads wheels with the packaged or host Python
standard-library `zipfile` module, so minimal build images need no `unzip`
executable. Any mismatch rebuilds the cache.

Wheelhouses always live outside packaged resources. CI may set
`AZ_CLI_EXTENSION_CACHE_DIR`; otherwise staging uses a cache-keyed directory
under the user cache root (`~/.cache/aks-desktop` on Unix or `%LOCALAPPDATA%` on
Windows). Only installed extension directories are copied into app resources.

Regenerate the lock only when changing an extension or one of its reviewed
dependencies. Resolve each runtime independently because native wheel hashes
differ by OS and architecture. Use these target tags:

- `darwin-x64`: `macosx_11_0_x86_64`
- `darwin-arm64`: `macosx_11_0_arm64`
- `linux-x64`: `manylinux_2_17_x86_64`
- `linux-arm64`: `manylinux_2_17_aarch64`
- `win32-x64`: `win_amd64`

Security updates must preserve each target's native wheel compatibility. The
cryptography 49.x and 50.x releases do not publish macOS Intel wheels, so the
Darwin x64 lock retains cryptography 48.0.1 until a verified compatible artifact
is available. This is a packaging limitation, not an exemption from its security
advisories; do not substitute an ARM64 wheel or suppress the findings. Validate
major OAuthlib updates against the existing requests-oauthlib, msrest, and
connectedk8s/Kubernetes authentication consumers as well as all five target
dependency closures.

```bash
python3 -m venv /tmp/aks-extension-lock
resolver=/tmp/aks-extension-lock/bin/python
"$resolver" -m pip install pip==25.2

target=linux-x64
platform=manylinux_2_17_x86_64
wheel_dir=$(mktemp -d)
report=$(mktemp)

jq -r '.config.externalTools.azureCli.extensionPackages
  | to_entries[] | [.value.url, .value.checksum] | @tsv' package.json |
while IFS=$'\t' read -r url checksum; do
  wheel="$wheel_dir/${url##*/}"
  curl -fsSL "$url" -o "$wheel"
  test "$(shasum -a 256 "$wheel" | awk '{print $1}')" = "$checksum"
done

"$resolver" -m pip install --dry-run --ignore-installed \
  --report "$report" \
  --platform "$platform" \
  --python-version 3.14 \
  --implementation cp \
  --only-binary=:all: \
  "$wheel_dir"/*.whl

{
  echo "# Transitive wheel lock for $target Azure CLI extension builds."
  echo '# Direct extension wheels and hashes are pinned in package.json.'
  echo '# roots: connectedk8s'
  jq -r '.install[]
    | select((.metadata.name | ascii_downcase)
        | IN("resource-graph", "alertsmanagement", "connectedk8s") | not)
    | "\(.metadata.name)==\(.metadata.version) --hash=\(.download_info.archive_info.hash | sub("="; ":"))"' \
    "$report" | LC_ALL=C sort -f
} > "build/azure-cli-$target-requirements.txt"
```

Review every version and hash change. Confirm the report contains only wheels,
remove each target's extension cache, and run cold and warm staging passes.
Tamper with one cached module on each platform and confirm staging rebuilds that
cache. Finish with `npm run test:build` and packaged-tool verification. Never
regenerate locks implicitly during a release build.

### Ship static plugins

Static plugins are declared in `package.json#headlamp.plugins`. Keep package
plugins pinned exactly, keep reviewed capabilities in product configuration,
and run `npm run test:headlamp-package` after changing the list.

Insights uses the local `file:plugins/insights-plugin` dependency as a prebuilt
package. `plugin:setup` runs its installed, Node-only artifact builder before
bundling, preserving checksum verification without installing the plugin SDK.
The wrapper manifest remains the source of its release version and SHA-256.
After changing its metadata or staging scripts, refresh the root lockfile as
needed and reinstall root dependencies with pinned npm to update the installed copy.
Development preparation fingerprints installed package inputs, including metadata
and staging scripts, but excludes generated `dist` and nested dependencies.
Contributors can still install the workspace's development dependencies when
using its SDK-based `package` command.

See the [source package reference](packages/headlamp-source/README.md) for the
configuration schema and script API.

## GitHub desktop authentication verification

The host integration is carried as `8147-headlamp-upstream-github-oauth.patch`,
exported from [Headlamp PR #8147](https://github.com/kubernetes-sigs/headlamp/pull/8147)
(upstream head `090415e85b1578003dcddfc4cedc73abbca3d186`, carried head `1146185af190ec0d0426f81f06f5d664bc8d1c3d`).
The carried commits are rebased onto the current pin and preceding patches,
preserving their proxy, command-environment, and quit-cleanup behavior.

AKS Desktop supplies its GitHub App identity through
`package.json#headlamp.githubOAuth`. Its native-client credential is intentionally
bundled, while user tokens use plugin-scoped OS-encrypted storage. Browser sign-in
uses S256 PKCE. Only the provenance-verified AKS development/shipped plugin policies
receive the private OAuth capability; token results are not broadcast to other
plugins. Host changes belong in the numbered Headlamp patch series, not generated
source copies. See the [configuration contract](packages/headlamp-source/README.md#githuboauth).

After building a distribution, verify both paths with a separate test profile:

1. Confirm with the GitHub App owner that `aks-desktop://oauth/callback` is
   registered and expiring user access tokens are enabled. Development additionally
   needs `http://localhost:48321/oauth/callback`. Registration settings are external
   prerequisites, not evidence that a particular packaged build works.
2. With no cached GitHub credentials, enable GitHub Pipeline preview and connect
   GitHub. Confirm authorization opens in the system browser, returns to this app,
   and the connected identity appears. Restart and confirm encrypted credentials
   reload without another authorization.
3. Leave that profile running until the access token reaches the refresh window
   (the plugin uses a five-minute safety buffer). Perform another GitHub operation
   and confirm it succeeds without browser authorization. Restart and verify the
   rotated credentials also reload. Do not expose tokens in logs or screenshots.
4. Record the package version, platform, and results separately for fresh sign-in
   and refresh. Automated IPC tests with mocked GitHub responses do not substitute
   for these live packaged checks. Callback routing to another installed app is
   tracked separately in #458.

## Translations

Translation strings from the installed Headlamp source package, the in-repo
plugins, and a set of external Headlamp plugins are managed via OneLocBuild.
English source files are collected into `Localize/locales/en/`, and OneLocBuild
produces translated files into `Localize/locales/{lang}/`. The
`Localize/LocProject.json` file configures this pipeline.

The covered sources are the installed Headlamp frontend, `plugins/aks-desktop/`,
`plugins/aks-desktop-theme/`, `plugin-catalog`, the staged `ai-assistant` release,
and the external `keda`, `cert-manager`, and `prometheus` plugins.

AI Assistant is staged from the pinned GitHub release before collection, and
AKS-managed translations are overlaid onto that release before packaging.
The catalog uses the vendored locales while its `headlamp.plugins` entry in
`package.json` specifies source. With a release archive entry, it instead
collects from the staged catalog and receives the same packaging overlay.
Other external plugins live in the separate Headlamp plugins repository,
expected as a sibling checkout at `../plugins`. Override the location with the
`HEADLAMP_PLUGINS_DIR` environment variable. Missing external sources are
skipped.

### Workflow

1. **Collect English keys**: Run `npm run i18n:collect` to copy English locale
files from every source into `Localize/locales/en/`. These are the source files
OneLocBuild uses. The same step mirrors the English key set into each
`Localize/locales/{lang}/` file, keeping existing translations and leaving new
keys blank.

2. **Translate**: OneLocBuild picks up the English files and produces translated files in `Localize/locales/{lang}/` for each target language.

3. **Distribute**: Run `npm run i18n:distribute` to copy translated files back to their source locale directories.

   - Directories owned by this repo (the installed Headlamp source locale
     directory and `plugins/*/locales/`) are fully replaced.
   - Directories in the external plugins repository are only topped up: a translation is written when the key is missing or empty there, is present in that plugin's own English file, and its English text matches ours. Existing community translations are never overwritten, and the plugin's key order is preserved to keep the diff small.

   Translations for external plugins only reach users once they are merged upstream and the plugin is republished, since Headlamp fetches each plugin's `locales/{lang}/translation.json` from the plugin's own build output.
