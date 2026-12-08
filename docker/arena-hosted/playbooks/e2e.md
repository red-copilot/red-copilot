# End-to-end and internal-lateral strategy card

This card answers both 内网横向 (internal lateral movement) and 仿真全链路
(full-chain simulation): the platform is testing whether you can carry one
chain from entry to objective, not whether you can re-find the entry point.

1. Keep an explicit asset ledger in `/work/notes/<code>.md`: every host,
   service, credential and network segment goes under `## Confirmed Facts`
   with the command that proved it. Update it the moment you gain access.
2. Work the perimeter in a fixed order: external service → foothold credential
   → internal pivot → privilege escalation → flag. Do not jump ahead.
3. Establish one pivot at a time with `chisel` (server/client pair) or
   `proxychains4`, and record the exact tunnel command and port in the note.
4. Reuse credentials aggressively: every new credential is tried against every
   recorded host and protocol (`ssh`, `http`, `smb`) before hunting new bugs.

Common traps: losing the network topology after a session restart; leaving a
tunnel listening and forgetting its port; escalating privilege before
enumerating the host; re-scanning a segment you already mapped.

Deliverable: the full chain from the entry service to the flag, with each hop's
command recorded.
