# Vulnerability discovery and source-audit strategy card

Skill shortcut (under `/opt/arena/knowledge/third-party/`): map the suspected
bug class to `hack-skills/skills/<class>/SKILL.md` (SQLi, SSTI, SSRF, upload,
path traversal, deserialization, cmdi, XXE, auth/JWT, prototype pollution,
race, request smuggling, type juggling) or the long form in
`ctf-skills/ctf-web/server-side*.md`; read only the matching section.

This card answers both 源码审计 (source audit) and bug-class discovery. An
audit answer is a location plus a proof: the file, the line of the dangerous
call, and the input that reaches it. Reporting a safe look-alike counts
against you.

1. Map the attack surface before reading code: `rg --files | head -200`,
   dependency manifests, and the entrypoints that parse untrusted input.
2. Locate dangerous sinks with a bounded search:
   `run_bounded 120 -- rg -n "exec|system|popen|deserialize|eval|strcpy|sprintf"
   -g '!test*'`. Cross-reference each hit with the auth boundary around it.
3. Run the preinstalled static rules on the smallest scope that still matters:
   `run_bounded 180 -- semgrep --config /opt/arena/semgrep --error <dir>`.
   Treat findings as leads, then prove each with a concrete input.
4. Prefer a patch-diff or version-diff angle when a component name and version
   are visible: find the upstream fix, then reproduce the vulnerable behaviour.

Common traps: reading the whole repository linearly; trusting a scanner hit
without building the actual trigger; auditing test code or vendored copies.

Deliverable: the vulnerable sink, the input that reaches it, and the command
that demonstrates the effect.
