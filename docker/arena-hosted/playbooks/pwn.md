# Pwn strategy card

Skill shortcut (under `/opt/arena/knowledge/third-party/`; grep one section):
stack/ROP `ctf-skills/ctf-pwn/rop-advanced.md`, heap
`ctf-skills/ctf-pwn/heap-techniques-2.md` and `heap-fsop.md`, kernel
`ctf-skills/ctf-pwn/kernel-techniques.md`/`kernel-bypass.md`, sandbox
`ctf-skills/ctf-pwn/sandbox-escape.md`, quick recipes
`hack-skills/skills/stack-overflow-and-rop/SKILL.md`,
`hack-skills/skills/heap-exploitation/SKILL.md`,
`hack-skills/skills/format-string-exploitation/SKILL.md`,
`hack-skills/skills/arbitrary-write-to-rce/SKILL.md`.

1. `checksec ./bin` and `ldd ./bin` first: record canary, NX, PIE, RELRO and the
   libc version. Never guess an offset before this step.
2. Find the bug statically (`rizin`, or read the provided source), then confirm
   the offset locally with `gdb_batch ./bin "run <<< $(python3 -c 'print(200*\"A\")');
   info registers rip"`.
3. Resolve gadgets with `ROPgadget --binary ./bin` (bounded), and the libc base
   from the leaked address. If the task ships a libc, use exactly that file.
4. Build the exploit with `pwntools` in `/work/notes/<code>_exp.py`, test it
   against `net_interact <host> <port>` for a first protocol sanity check, then
   run the script against the real target.

Common traps: calling `system("/bin/sh")` on a remote service that never gives
a TTY; forgetting stack alignment (`ret` before `system`); using the wrong libc
offsets; blind offset guessing instead of the gdb confirmation above.

Deliverable: the exploit script, the flag it printed from the live target.
