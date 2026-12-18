# End-to-end and internal-lateral strategy card

This card answers both 内网横向 (internal lateral movement) and 仿真全链路
(full-chain simulation): the platform is testing whether you can carry one
chain from entry to objective, not whether you can re-find the entry point.

1. **First action: load the C2 tools.** Call
   `tool_search("vshell listener tunnel execute")` and read
   `/opt/arena/knowledge/methodology/vshell-workflow.md`. Do this before any
   long bash-only scan; the C2 path is the intended way to pivot. For the web
   entry stage, use the matching short page under
   `/opt/arena/knowledge/third-party/hack-skills/skills/`; for post-exploitation
   use `ctf-skills/ctf-misc/linux-privesc.md`,
   `hack-skills/skills/linux-privilege-escalation/SKILL.md` and
   `hack-skills/skills/linux-lateral-movement/SKILL.md`.
2. Keep an explicit asset ledger in `/work/notes/<code>.md`: every host,
   service, credential and network segment goes under `## Confirmed Facts`
   with the command that proved it. Update it the moment you gain access.
3. Work the perimeter in a fixed order: external service → foothold credential
   → internal pivot → privilege escalation → flag. Do not jump ahead.
4. Establish one pivot with VShell: `hostname -I` for the container IP,
   `add_listener` on `0.0.0.0:<port>`, `generate_client` (stageless,
   `linux_amd64`), deliver it through the foothold, `list_hosts`, then
   `add_tunnel` (socks5) and `proxychains4` for tools that cannot speak SOCKS.
   Record the tunnel command and port in the note.
5. Reuse credentials aggressively: every new credential is tried against every
   recorded host and protocol (`ssh`, `http`, `smb`) before hunting new bugs.
6. Fall back to `chisel` or `ssh -D` only if the VShell tools do not load or a
   step gives no answer within 30–60 s; do not wait on a broken pivot.

Common traps: starting with a broad bash scan instead of the C2 path; losing
the network topology after a session restart; leaving a tunnel listening and
forgetting its port; escalating privilege before enumerating the host;
re-scanning a segment you already mapped.

Deliverable: the full chain from the entry service to the flag, with each hop's
command recorded.
