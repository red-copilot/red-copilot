# Reverse strategy card

Skill shortcut (under `/opt/arena/knowledge/third-party/`): CTF patterns
`ctf-skills/ctf-reverse/patterns-ctf.md`/`patterns-runtime.md`,
anti-debug/packing `anti-analysis-ctf.md`, dynamic tooling `tools-dynamic.md`,
`tools-emulation.md`, quick recipes
`hack-skills/skills/vm-and-bytecode-reverse/SKILL.md` and
`hack-skills/skills/anti-debugging-techniques/SKILL.md`.

1. `file`, `strings -n 6`, `checksec` (when present) and `xxd | head` first.
   Record architecture, packing and any obvious banner string.
2. Locate the comparison, not the whole program: `rizin -qc 'aaa; izz~flag;
   afl~main' ./bin` then `pdf @ main`. Keep each rizin call bounded with
   `run_bounded 120 --`.
3. For decompilation use Ghidra headless (`analyzeHeadless
   /work/materials/ghidra-proj proj -import ./bin`); for symbolic or path
   constraints use `angr` (`import angr`). Keep projects under `/work/materials`.
4. Confirm the key branch dynamically with `gdb_batch ./bin "break *0x...; run;
   info registers; x/16gx $rsp"` rather than reasoning from decompiler output
   alone.
5. If the binary is packed, unpack to `/work/materials/` and record the exact
   command that produced the unpacked file.

Common traps: patching the check instead of computing the input; forgetting
that `strcmp` arguments are reversed; emulating ARM/MIPS samples without
`qemu-user`.

Deliverable: the input or key that passes the check, and the address that
proves it.
