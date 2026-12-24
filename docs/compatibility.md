# Installation and compatibility

[Home](../README.md) · [简体中文](compatibility.zh.md) · [Guide](guide.md) · [Releases](https://github.com/SShiRkiT/dsh-orchestrator/releases)

## Choose a plugin version

Plugin v2.1.0 supports DSH Desktop and Web GUI. The interface follows the host’s Chinese or English locale. It targets DSH `>=0.4.0-alpha.1 <0.5.0-0` (`schemastery >=3.20.2-alpha.3 <4.0.0`) and requires Node.js 22 or later. Check [DSH’s own requirements](https://github.com/deepseek-ai/deepseek-harness) as the host may require a newer runtime.

| Plugin | DSH range |
| --- | --- |
| v2.1.0 | `>=0.4.0-alpha.1 <0.5.0-0` |
| v2.0.0–v2.0.4 | `>=0.3.0-rc.1 <0.4.0-0` |
| v1.2.1–v1.2.3 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `>=0.3.0-0 <0.4.0-0` |
| v1.1.5–v1.2.0 | `>=0.2.2-rc.2 <0.2.3-0`, `0.2.3-alpha.*` from `alpha.1`, `0.3.0-alpha.1` |
| v1.0.0–v1.1.4 | `>=0.2.2-rc.2 <0.2.3-0` |
| v0.8.0–v0.8.2 | `<=0.2.2-rc.1`, legacy package `dsh-orchestrator` |

These are compatibility ranges, not a list of individually tested desktop builds. Stay on v2.0.4 for DSH 0.3.x, or v1.2.3 for DSH `0.2.2-rc.5`.

## Install from npm or GitHub

These public installation methods fetch published versions. Check [Releases](https://github.com/SShiRkiT/dsh-orchestrator/releases) and npm for available releases.

In **Add Plugin → Install Third-Party Plugin**, enter one of these identifiers:

```text
@sshirkit/dsh-orchestrator
https://github.com/SShiRkiT/dsh-orchestrator
github:SShiRkiT/dsh-orchestrator#main
```

Run just one of the CLI commands below. These examples use `desktop`; replace it with your own profile name if different.

```bash
dsh plugin --profile desktop add @sshirkit/dsh-orchestrator
```

```bash
dsh plugin --profile desktop add https://github.com/SShiRkiT/dsh-orchestrator
```

## Upgrade from v2.0.x or v1.x

1. Confirm your DSH version first. v2.1.0 targets DSH `>=0.4.0-alpha.1 <0.5.0-0` and migrates retry hooks, structured stage validation and `remote:` service keys to DSH 0.4.0.
2. v2.1.0 removes the `readOnlyEnabled` toggle: `readOnly` is always available, and any legacy persisted `readOnlyEnabled` key is silently ignored.
3. The new right-sidebar component **Prompts & Deliveries** (`orchestrator-digest`) is enabled by default and can be toggled independently on the DSH Plugins page.
4. When upgrading from v1.x, check **Default subagent** first: an existing DSH default model takes priority; otherwise the plugin migrates a complete legacy provider/model pair once. Choose **Follow parent model (default)** to follow the main agent.

## Common questions

**Missing the Dispatch button or Prompts & Deliveries tab?** Confirm the plugin is installed in your active profile, then quit and restart DSH completely so both backend components and the Web client load.

**Do tasks resume on restart?** With host storage available, the plugin reconciles delegations, worktrees and write leases, releasing leases for confirmed stopped tasks and preserving protection for uncertain states. Saved stage results remain readable in pages by `batchId`. Without storage, records live only in memory.

**Do I still need to enable the read-only parameter?** `readOnly` is always exposed in v2.1.0. Any legacy `readOnlyEnabled` entry in older configs or session snapshots is silently ignored. It remains a plugin governance declaration rather than a physical read-only mount or OS ACL.

**Why did a session miss my global changes?** Check **Only for this session**. A local snapshot does not inherit later global changes. Confirming removal deletes the snapshot, so note any settings you want to keep first.
