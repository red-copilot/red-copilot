# Crypto strategy card

Skill shortcut (under `/opt/arena/knowledge/third-party/`): RSA
`ctf-skills/ctf-crypto/rsa-attacks.md`, lattice `lattice-and-lwe.md`, ECC
`ecc-attacks.md`, DH `dh-attacks.md`, PRNG `prng-attacks.md`, stream
`stream-ciphers.md`, ZKP `zkp-and-advanced.md`; classical/hash
`hack-skills/skills/classical-cipher-analysis/SKILL.md` and
`hack-skills/skills/hash-attack-techniques/SKILL.md`.

1. Identify the primitive before writing code: read the statement, then check
   `file`, the handout names and any constants. RSA / ECC / lattice / stream
   cipher / custom block cipher each have a different first move.
2. Model the math, do not enumerate. Use `python3` with `z3`, `sympy` and
   `gmpy2`; for lattices use the preinstalled `fpylll` (with `cysignals`) or a
   short LLL script. Brute-forcing a real keyspace is a lost window.
3. Write one solving script to `/work/notes/<code>_solve.py` and run it through
   `run_bounded 120 -- python3 ...`, so a wrong assumption does not flood the
   context.
4. Recover the flag, print it once, submit it immediately.

Common traps: assuming RSA with a small `e` needs factoring; ignoring that the
modulus is reused across two messages; treating a custom cipher as AES without
checking the S-box.

Deliverable: the script, its output line with the flag, and one sentence naming
the weakness.
