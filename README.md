# N27 dependency disk audit

[![Test Action](https://github.com/9527SI/n27-action/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/9527SI/n27-action/actions/workflows/test.yml) · [See a measured comparison](https://9527si.github.io/n27/#benchmark) · [Local CLI](https://github.com/9527SI/n27) · [简体中文](https://9527si.github.io/n27/zh-CN/)

**Catch an extra copy of TypeScript before it lands in every build.** Add one step after installing dependencies. Get a storage report in the job summary. Set a byte limit when you know what a healthy build looks like.

- Works with existing `node_modules` trees on Linux, macOS and Windows.
- Uses Node.js built-ins on the runner. No separate install, token, registry request or remote service.
- Reads dependencies without running their code. Writes only numeric results, check status and a summary to GitHub Actions.

## Start with a report

Put this step after your usual checkout and dependency installation. The default checks the root `node_modules`. No byte limit is set.

~~~yaml
- name: Measure installed dependencies
  id: disk
  uses: 9527SI/n27-action@v1.1.0
~~~

You can use `${{ steps.disk.outputs.unique-file-bytes }}` in a later step. Use the [release commit](https://github.com/9527SI/n27-action/releases) instead of the tag to pin a reviewed revision.

## Read the numbers

Suppose two apps share a 6-byte file by hard link. One app also has a separate 6-byte copy. The [test workflow](https://github.com/9527SI/n27-action/blob/main/.github/workflows/test.yml) builds this example on each platform.

| Job summary | Bytes | What it means |
| --- | ---: | --- |
| All file paths | 18 | Three paths, 6 bytes each |
| Unique file IDs | 12 | The linked pair counts once |
| Already hard-linked | 6 | Bytes reused across the selected paths |
| Extra copies on the same volume | 6 | One separate file with identical contents |

**Already hard-linked** measures reuse inside the scan. A single project can show zero here and still share files with an external store. Use `link-scope` to detect other links without finding or reading their targets. File lengths cannot predict free disk space. Copy-on-write files may already share blocks.

An exact content match requires a whole-file digest. Two 1 MiB files with matching headers and tails can still differ in the middle. The [large-file test](https://github.com/9527SI/n27-action/blob/main/.github/workflows/test.yml) checks that only a complete copy counts toward the duplicate limit. Pause other writes during the audit. If the same linked file changes between observations, rerun the job on a stable checkout.

## Set a pull request budget

Choose two directories that each contain a physical `node_modules`. This example allows up to 100 MiB in same-volume duplicates. Exactly 100 MiB passes. The step writes its summary and outputs before failing a budget.

~~~yaml
- name: Flag duplicate dependency growth
  uses: 9527SI/n27-action@v1.1.0
  with:
    projects: |
      apps/web
      apps/api
    project-sharing: 'true'
    link-scope: 'true'
    max-duplicate-bytes: '104857600'
~~~

For a hoisted install, point to the directory containing the shared tree. Keep the platform, lockfile and install method consistent across measurements. For a fast check without hashing, use `links-only: 'true'` with `max-unique-file-bytes`.

## Check one package against a pnpm store

If your existing pnpm 10 store is inside the checkout, look up the selected content addresses directly. This example expects a physical TypeScript folder and fails on a verified separate copy. Remove the limit for your first measurement.

~~~yaml
- name: Check compiler reuse
  id: compiler
  uses: 9527SI/n27-action@v1.1.0
  with:
    package: typescript
    expect-folder: present
    lookup-store: .pnpm-store
    max-store-copy-bytes: '0'
~~~

Check `store-shared-bytes` as well. Zero separate matches alone cannot establish sharing. The lookup skips other volumes, empty files and nonstandard store paths. To count a whole store, use `include-store` and optionally `compare-store: 'true'` instead. Never copy a store into your checkout for this check.

## Catch one dependency growing

Large packages can stay hidden under a generous overall budget. With v1.1.0 or later, choose a maximum per package name. For example, allow 32 MiB per package and at most 4 MiB in extra copies of any one package.

~~~yaml
- name: Check individual dependencies
  uses: 9527SI/n27-action@v1.1.0
  with:
    max-package-bytes: '33554432'
    max-package-duplicate-bytes: '4194304'
~~~

N27 groups all versions of each installed package name across the selected projects. It counts each file ID once. Duplicate contents count against a package only if the entire group belongs to that name. The largest package and the package with the most extra bytes can differ. Neither name appears in the job summary.

Keep a total budget too. For example, a shared license file with two package owners counts toward the overall limit but neither individual limit. The summary shows bytes that could not be attributed to one owner.

## Inputs

All inputs are optional. Boolean inputs default to `'false'`. Limits use unsigned decimal byte counts.

| Input | Use |
| --- | --- |
| `projects` | One checkout-relative directory per line, using forward slashes. Defaults to `.` |
| `package` | Exact package folder name, optionally scoped |
| `expect-folder` | With `package`, require `present` or `absent` in every project |
| `links-only` | Skip hashing. Duplicate and store-copy limits require hashing |
| `link-scope` | Separate IDs with all links inside the selection from those linked elsewhere |
| `project-sharing` | Show numbered rows for the first 50 projects. Totals cover every project |
| `include-store` | Measure a physical pnpm 10 store inside the checkout, including its metadata |
| `compare-store` | With `include-store`, verify separate copies by content |
| `lookup-store` | Target addresses in a checkout-relative pnpm 10 store. Excludes `include-store`, `compare-store` and `links-only` |
| `max-unique-file-bytes` | Limit project bytes by file ID |
| `max-duplicate-bytes` | Limit equal-content bytes in extra files on the same volume |
| `max-combined-bytes` | With `include-store`, limit project and store bytes together, counting shared IDs once |
| `max-store-copy-bytes` | With `compare-store` or `lookup-store`, limit separate project bytes that match the store |
| `max-package-bytes` | File bytes per package name, counting each file ID once. Supports `links-only`. Omit `package`. |
| `max-package-duplicate-bytes` | Extra bytes per package name on the same volume. Requires a full scan. Omit `package`. |

## Outputs

All byte totals are decimal strings. A metric that was not requested is empty. A package filter limits the project side only. Store-copy and duplicate bytes can overlap.

| Measurement | Outputs |
| --- | --- |
| Selection | `projects`, `files`, `matched-folders`, `folder-mismatches` |
| Storage | `logical-bytes`, `unique-file-bytes`, `hardlink-reuse-bytes`, `duplicate-bytes` |
| Shared across projects | `project-shared-files`, `project-shared-bytes` |
| Hard links | `within-scan-bytes`, `also-outside-bytes`, `unknown-link-bytes` |
| Store | `store-unique-file-bytes`, `store-shared-bytes`, `combined-unique-file-bytes` |
| Targeted lookup | `store-lookup-addresses`, `store-lookup-files` |
| Separate matches | `store-copy-files`, `store-copy-bytes` |
| Package sizes | `largest-package-bytes`, `unattributed-file-bytes` |
| Package duplicates | `largest-package-duplicate-bytes`, `unattributed-duplicate-bytes` |
| Limits | `over-budget` is `true` when any byte limit is exceeded. Folder rules are checked separately |

## Privacy and permissions

The Action needs no GitHub token or repository write permission. Use trusted, isolated runners and avoid concurrent installs. Choose physical folders inside the checkout. Paths through links, absolute paths and parent traversal are rejected. Symbolic links inside dependency trees are skipped.

Processing is local to the runner. The Action does not send data to the maintainer or upload file contents, paths, package names or hashes. GitHub can display workflow inputs and retain logs and summaries. Avoid confidential inputs and review whether aggregate counts can be public. Never use a report as a deletion list.

[Detailed examples](https://github.com/9527SI/n27/blob/main/docs/github-action.md) · [Report a bug](https://github.com/9527SI/n27-action/issues) · [Security reporting](https://github.com/9527SI/n27/blob/main/SECURITY.md#reporting-a-problem) · [MIT license](https://github.com/9527SI/n27-action/blob/main/LICENSE)
