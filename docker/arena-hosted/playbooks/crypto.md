# Crypto strategy card

Read the matching skill section before scripting (under
`/opt/arena/knowledge/third-party/`; `grep -n`/`sed -n` one section, never cat
a whole 40-60 KiB file):

- RSA / factoring / Coppersmith: `ctf-skills/ctf-crypto/rsa-attacks.md`, `ctf-skills/ctf-crypto/rsa-attacks-2.md`, `ctf-skills/ctf-crypto/advanced-math.md`.
- ECC / DH / lattice / post-quantum / ZKP: `ctf-skills/ctf-crypto/ecc-attacks.md`, `ctf-skills/ctf-crypto/dh-attacks.md`, `ctf-skills/ctf-crypto/lattice-and-lwe.md`, `ctf-skills/ctf-crypto/post-quantum.md`, `ctf-skills/ctf-crypto/zkp-and-advanced.md`.
- AES / block / stream / hash / classic / PRNG / exotic: `ctf-skills/ctf-crypto/modern-ciphers.md` through `modern-ciphers-4.md`, `ctf-skills/ctf-crypto/stream-ciphers.md`, `ctf-skills/ctf-crypto/classic-ciphers.md`, `ctf-skills/ctf-crypto/prng.md`, `ctf-skills/ctf-crypto/prng-attacks.md`, `ctf-skills/ctf-crypto/exotic-crypto.md`, `ctf-skills/ctf-crypto/exotic-crypto-2.md`, `ctf-skills/ctf-crypto/historical.md`, `hack-skills/skills/symmetric-cipher-attacks/SKILL.md`, `hack-skills/skills/hash-attack-techniques/SKILL.md`.

1. Identify the primitive before writing code: read the statement, then check
   `file`, the handout names and any constants. RSA / ECC / lattice / stream
   cipher / custom block cipher / classic cipher each have a different move.
2. Model the math, do not enumerate. Use `python3` with `z3`, `sympy`, `gmpy2`,
   and `Crypto` (PyCryptodome); for lattices use preinstalled `fpylll`
   (`cysignals`) or a short LLL script. Use `openssl`/`hashcat` for hashes;
   padbuster/RsaCtfTool/py_ecc/hashpumpy/Sage are absent—use the pure-Python
   scripts in the matching page or implement the primitive (no installs).
3. Write one solving script to `/work/notes/<code>_solve.py` and run it through
   `run_bounded 120 -- python3 ...`, so a wrong assumption does not flood the
   context. Print only the recovered value/flag.
4. Recover the flag, print it once, submit it immediately.

Common traps: assuming RSA with a small `e` needs factoring; ignoring shared
prime/reused modulus/partial key leak; treating a custom cipher as AES without
checking the S-box/mode; forgetting nonce reuse or padding-oracle oracle
differences; ignoring classic/historical cipher clues before writing code.

Deliverable: the script, its output line with the flag, and one sentence naming
the weakness.
