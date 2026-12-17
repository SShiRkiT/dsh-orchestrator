# Installation and compatibility

[Home](../README.md) · [简体中文](compatibility.zh.md) · [Guide](guide.md) · [Releases](https://github.com/SShiRkiT/dsh-orchestrator/releases)

## Choose a plugin version

Version 2.0.1 supports DSH Desktop and Web GUI. The interface follows the host’s Chinese or English locale. The plugin requires Node.js 22 or later. Check [DSH’s own requirements](https://github.com/deepseek-ai/deepseek-harness) as the host may require a newer runtime.

| Plugin | DSH range |
| --- | --- |
| v2.0.0–v2.0.1 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1–v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `>=0.3.0-0 <0.4.0-0` |
| v1.1.5–v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `0.3.0-alpha.1` |
| v1.0.0–v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0–v0.8.2 | `<=0.2.2-rc.1`, legacy package `dsh-orchestrator` |

These are compatibility ranges, not a list of individually tested desktop builds. If you need to stay on DSH `0.2.2-rc.5`, keep plugin v1.2.3.

## Install from npm or GitHub

Under **Add plugin → Install third-party plugin**, enter one of these identifiers:

```text
@sshirkit/dsh-orchestrator
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
```

For the CLI, choose one command. Replace `desktop` with your actual profile if needed.

```bash
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

```bash
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
```

## Upgrade from v1.x

1. Check your DSH version first. Version 2.0.0 no longer uses the legacy tool registry.
2. Check **Default subagent**. An existing DSH model setting takes precedence. If it is empty, the plugin attempts a one-time migration of a complete legacy provider and model pair. If the setting is read-only or migration fails, the legacy route remains available as a fallback.
3. To use the parent model, explicitly select **Follow parent model (default)**. Supplying only a provider or only a model will block dispatch.
4. Review **More → Delete worktree automatically after merge**. Single delegations keep their worktrees for another iteration by default. Enable this option to clean up after each merge.

## Troubleshooting

**Missing Dispatch button?** Check the active profile, quit the client completely and restart. Both the backend service and the web extension must load.

**Do interrupted tasks resume on restart?** No. With host storage available, the plugin reconciles delegations, worktrees and write leases. It releases leases for confirmed stopped tasks and preserves protection for uncertain states. Without storage, records exist only in memory.

**Why did a session miss my global changes?** Check **Only for this session**. A local snapshot does not inherit later global changes. Confirming removal deletes the snapshot, so note any settings you want to keep first.
