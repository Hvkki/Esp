"""Builds certs/x509_crt_bundle.bin: the root-CA list the board uses to verify the server's TLS certificate.

Layout (what arduino-esp32's esp_crt_bundle.c expects): big-endian u16 count, then per certificate
u16 subject_len, u16 key_len, subject (DER), public key (DER SubjectPublicKeyInfo), sorted by subject.

Runs automatically before a PlatformIO build when the .bin is missing; run it by hand to refresh:
    python scripts/make_cert_bundle.py            # uses certifi's Mozilla root list
    python scripts/make_cert_bundle.py my.pem     # or your own PEM bundle
"""
import os
import struct
import sys


def build(pem_path, out_path):
    from cryptography import x509
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

    with open(pem_path, "rb") as f:
        certs = x509.load_pem_x509_certificates(f.read())
    entries = {}
    for c in certs:
        name = c.subject.public_bytes()
        key = c.public_key().public_bytes(Encoding.DER, PublicFormat.SubjectPublicKeyInfo)
        entries[(name, key)] = None
    ordered = sorted(entries, key=lambda e: e[0])
    out = struct.pack(">H", len(ordered))
    for name, key in ordered:
        out += struct.pack(">HH", len(name), len(key)) + name + key
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    with open(out_path, "wb") as f:
        f.write(out)
    print(f"[cert bundle] {len(ordered)} certificates, {len(out)} bytes -> {out_path}")


def default_pem():
    import certifi

    return certifi.where()


if __name__ == "__main__":
    here = os.path.dirname(os.path.abspath(__file__))
    build(sys.argv[1] if len(sys.argv) > 1 else default_pem(), os.path.join(here, "..", "certs", "x509_crt_bundle.bin"))
else:
    # PlatformIO "extra_scripts = pre:" hook
    try:
        Import("env")  # noqa: F821
        out = os.path.join(env["PROJECT_DIR"], "certs", "x509_crt_bundle.bin")  # noqa: F821
        if not os.path.exists(out) or os.path.getsize(out) < 1000:
            try:
                import cryptography  # noqa: F401
                import certifi  # noqa: F401
            except ImportError:
                env.Execute(env.subst("$PYTHONEXE -m pip install cryptography certifi"))  # noqa: F821
            build(default_pem(), out)
    except NameError:
        pass
