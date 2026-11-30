"""Standalone apt metadata resolver; declares a target, never attests its environment."""
import json
import re
import subprocess
import urllib.parse

BASE = "sha256:9050d09204aaab04163b536993e3c185049bd7237c62add51959d1c5e4095904"
subprocess.run(["apt-get", "-o", "APT::Sandbox::User=root", "update", "-qq"], check=True, stdout=subprocess.DEVNULL)
output = subprocess.check_output(["apt-get", "--print-uris", "--yes", "--download-only", "install", "--no-install-recommends", "ffmpeg"], text=True)
packages = []
for line in output.splitlines():
    match = re.match(r"'([^']+)' (\S+) (\d+)(?: |$)", line)
    if match:
        url, filename, size = match.groups()
        package, version, _arch = urllib.parse.unquote(filename).rsplit("_", 2)
        packages.append({"package": package, "version": version, "filename": filename,
                         "size": int(size), "url": url.replace("http://", "https://", 1)})
if not packages or sum(p["size"] for p in packages) > 200 * 1024 ** 2:
    raise ValueError("unexpected Debian download budget")
metadata = subprocess.check_output(["apt-cache", "show", *[p["package"] + "=" + p["version"] for p in packages]], text=True)
hashes = {}
for record in metadata.split("\n\n"):
    fields = dict(line.split(": ", 1) for line in record.splitlines() if ": " in line and not line.startswith(" "))
    if "Package" in fields and "Version" in fields and "SHA256" in fields:
        hashes[(fields["Package"], fields["Version"])] = fields["SHA256"]
for package in packages:
    package["sha256"] = hashes[(package["package"], package["version"])]
print(json.dumps({"intended_base_image": BASE, "resolver_environment_unverified": True,
                  "architecture": "amd64", "provenance": "Debian signed apt metadata; exact versions and SHA256 retained. Resolver does not attest its execution environment.",
                  "total_download_bytes": sum(p["size"] for p in packages), "packages": packages}, indent=2))
