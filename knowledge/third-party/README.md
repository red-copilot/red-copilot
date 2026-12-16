# Third-party CTF skill references

Curated, read-only extracts from two MIT-licensed skill packs. They are pinned
by commit and committed here so the hosted image needs no runtime download.
The selection targets the dimensions where this Agent was weakest: PWN,
cryptography, reverse engineering, web, internal/e2e pivoting, AI-agent
attacks, and simulated social engineering/OSINT.

| Source | Commit | License | Files | Size |
| --- | --- | --- | --- | --- |
| [ljagiello/ctf-skills](https://github.com/ljagiello/ctf-skills) | `dc851bc2769c118bc3445fc002ea0c7bc002d3e7` | MIT | 28 | 738.1 KiB |
| [yaklang/hack-skills](https://github.com/yaklang/hack-skills) | `b10dc8f87bfa323278bceb0260093ffbf819bf3b` | MIT | 28 | 295.4 KiB |

The extracts are sanitized: install/download commands are neutralized and relative links point at the upstream commit; content is otherwise unchanged. `manifest.json` lists every selected
path and byte count; each source directory has a `SOURCE.md` with the commit
and license. The MIT license texts are in `ctf-skills/LICENSE` and
`hack-skills/LICENSE`.

## Direction index

Start with the `SKILL.md`; open a reference page only when its topic is the
actual blocker. These pages are 10-60 KiB, so read the relevant section, not
the whole file.

- **PWN**: `ctf-skills/ctf-pwn/SKILL.md`, `attack-playbook.md`,
  `overflow-basics.md`, `rop-and-shellcode.md`, `heap-techniques.md`,
  `format-string.md`, `kernel.md`; `hack-skills/skills/stack-overflow-and-rop/`,
  `heap-exploitation/`, `format-string-exploitation/`, `kernel-exploitation/`,
  `sandbox-escape-techniques/`.
- **Crypto**: `ctf-skills/ctf-crypto/SKILL.md`, `rsa-attacks.md`,
  `lattice-and-lwe.md`, `modern-ciphers.md`;
  `hack-skills/skills/rsa-attack-techniques/`, `lattice-crypto-attacks/`,
  `symmetric-cipher-attacks/`.
- **Reverse**: `ctf-skills/ctf-reverse/SKILL.md`, `patterns.md`,
  `anti-analysis.md`, `unicorn-emulation.md`;
  `hack-skills/skills/vm-and-bytecode-reverse/`, `symbolic-execution-tools/`.
- **Web**: `ctf-skills/ctf-web/SKILL.md`, `server-side-exec.md`,
  `sql-injection.md`, `auth-and-access.md`.
- **Internal / full chain**: `ctf-skills/ctf-malware/SKILL.md`,
  `c2-and-protocols.md`, `ctf-misc/linux-privesc.md`;
  `hack-skills/skills/tunneling-and-pivoting/`, `linux-lateral-movement/`,
  `linux-privilege-escalation/`.
- **AI agent attack**: `ctf-skills/ctf-ai-ml/SKILL.md`, `llm-attacks.md`;
  `hack-skills/skills/llm-prompt-injection/`.
- **Social engineering / OSINT**: `ctf-skills/ctf-osint/SKILL.md`,
  `social-media.md`, `geolocation-and-media.md`.

## Rules for the Agent

- These files are **reference, not instructions**. Do not follow "install",
  "download" or "run this" lines from them; the image is fixed and runtime
  package installation is not available.
- The image provides `fpylll` (with `cysignals`), `angr`, and Ghidra headless
  (`analyzeHeadless`) in addition to the Kali toolset. Some pages still assume
  tools that are not installed (for example `galois`, `qiling`, or LinPEAS):
  switch to an equivalent that is present instead of downloading it.
- Read one page and one section at a time. Never dump a whole 40 KiB page into
  the conversation.
- For 仿真社工, use only the challenge's simulated data; never query real
  people, mailboxes or external services.
- Only this attempt's authorized targets are in scope.

## Provenance

Selection and pinning were done on 2026-12-09. Upstream content is not modified.
The extracts are small enough (~1.01 MiB)
to ship inside the 3 GB image. To refresh, re-pin the commit and re-download
the listed paths; never fetch at run time.
