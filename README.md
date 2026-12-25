# Embody Sticky Disk

Keeps a folder between jobs on Embody's Linux and Mac runners. The repository's disk named by `key` is mounted on `path`: it
comes back as the last job that passed left it (`warm`), or new and empty the first time (`cold`).

```yaml
jobs:
  build:
    runs-on: embody-ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
      - uses: testmu-embody/stickydisk@v1
        with:
          key: ${{ github.repository }}-npm-cache
          path: ~/.npm
      - uses: testmu-embody/stickydisk@v1
        with:
          key: ${{ github.repository }}-go-build
          path: ~/.cache/go-build
          commit: on-change
      - run: npm ci && go build ./...
```

## Inputs

| Input | Required | Default | What it does |
| --- | --- | --- | --- |
| `key` | yes | | Names the disk within the repository. Up to 64 characters of `A-Z a-z 0-9 . _ / -` are used as they are; any other key is hashed, so keys with `hashFiles()` work. |
| `path` | yes | | The folder to mount on. `~` is the home folder; a relative path is under the workspace. Whatever was in the folder is hidden while the disk is on it. |
| `commit` | no | `true` | When the disk is saved after a job that passed: `true` always, `on-change` only if something was written, `false` never, `if-missing` only when it started empty. |
| `size-gb` | no | `0` | Disk size in GB, at most your plan's maximum. `0` takes the plan's default. |

## Outputs

| Output | Values |
| --- | --- |
| `result` | `mounted`, `late`, `refused`, `failed`, `no_drive`, or `none` when the runner is not Embody's |
| `cache` | `warm`, `cold` or `none` |
| `request-id` | the runner agent's ID for the disk |

## How it behaves

- A disk is saved only after a job that passed, and only as `commit` allows. A failed or cancelled job leaves the last
  save as it was.
- Without a disk (another runner, or any answer but `mounted`) the folder is a plain one, the step logs why, and the job
  goes on.
- Up to 5 sticky disks per job. The same key twice in a job gets the same disk on the same path.
- The path must be absolute once resolved, not `/`, not the runner's own folder or its parents, and inside the runner's
  folder only below `_work` (not in its `_` folders, except `_tool`).

## Mac runners

On Embody's Mac runners (`embody-macos-*`) the repository has one disk, and each key is a folder on it:

- The first sticky disk step of a job asks for the disk; Embody plugs it into the running Mac, where it appears at
  `/Volumes/sticky`. A new disk takes about a minute (it is formatted first), a saved one a few seconds.
- `path` becomes a link to the key's folder. Whatever was at `path` is moved to `<path>.before-sticky-disk`.
- The disk is saved after a job that passed on the default branch. `commit` and `size-gb` are not used: the plan's
  size applies.

## Isolation

Each repository has its own disks: the same key in two repositories names two disks. Every branch and pull request of
one repository shares them, so a pull request's job that passes can change what `main` gets next. Use `commit: false` in
pull request workflows, or put `${{ github.ref_name }}` in the key, where that matters. Fork pull requests never save.

## Development

`node --test` runs the tests. The action has no dependencies and no build step: `index.js` is what runs.
