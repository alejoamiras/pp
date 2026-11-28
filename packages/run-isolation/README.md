# @pp/run-isolation

The primitives a local run uses to own its ports and processes and tear down only what it started.
Node-only, no dependencies.

| Export | What it is |
|---|---|
| `@pp/run-isolation/lock` | `withFileLock`: an `O_EXCL` lock file holding its owner's token. A live holder renews it; one older than `staleMs` is a dead holder's and is reclaimed, through a name only the reclaimer uses, so a second reclaimer puts back the fresh lock the first one took instead of removing it. |
| `@pp/run-isolation/ports` | Claims in the host registry `~/.agents/ports.md` (`PP_PORTS_REGISTRY` overrides it), shared with every other run on the machine: `claimPort`, `claimRows` (several ports in one write), `releasePorts` / `releaseRows`, `releaseNamed` (exactly the rows named by port, service and owner), `registeredPorts`, `rowsOwnedBy`, `portOwner`. A run owns exactly the rows whose owner column is its id; a `sole` claim fails with `OwnerHoldsRows` when its owner already holds one. Ports come from a static window below the OS ephemeral range. A write renames a complete file over the registry, so the readers, which take no lock, never see it torn. |
| `@pp/run-isolation/process` | `spawnWatched` starts a command in a group that ends when the spawning process dies, SIGKILL included: its leader, `watch.ts`, holds a pipe only the parent writes to, forwards the first SIGTERM, SIGINT or SIGHUP it gets to its command and ignores later ones, and on end-of-file runs `killGroup`'s stop on its command within a grace of the parent's death, releases the rows the caller named once no other member runs, and otherwise SIGKILLs the group and leaves the rows. `spawnOwned` does the same with both streams in a log file (a command writing into a pipe whose reader died may never stop), or `own` tracks a child already spawned with `detached: true`; `killGroup` sends the graceful signal to the leader alone, then SIGTERM to the rest of the group once the leader has gone. A command still running at the grace is SIGKILLed first, and its group gets SIGTERM only once that exit is confirmed; whatever still runs then gets SIGKILL, which has at least 5 s to finish. It resolves once `owned`'s exit has been observed, so `exitReason()` is set, and never signals a group number a stranger now holds; `CleanupStack` runs teardown steps in reverse, on SIGINT and SIGTERM too. |
| `@pp/run-isolation/process-group` | `groupAlive`, `groupGone`, `endGroup` (`killGroup`'s stop for a group known only by number, its leader checked by start time), `signalGroup` and `groupMembers` for one process group. On Linux a member counts while one of its threads runs, read from `/proc`, so a zombie its reaper has not collected yet reads as gone. Elsewhere a group counts while the kernel lets it be signalled. `startTime` and `pidNamespace` name one process across pid reuse and containers (Linux only). |

A package that signals a process group imports it from here rather than calling `process.kill` on a
negative pid itself, and stops a command through `killGroup` or `endGroup`. A graceful signal sent to
the whole group reaches the command's helpers while it still calls them: bb.js's sync server, which
Aztec starts in the caller's group, exits on it and leaves the caller blocked for good.
`scripts/ci-cd/group-signals.test.ts` rejects any other graceful group signal.
