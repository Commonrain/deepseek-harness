"""Freeze an absolute-path retrieval preset and initialize both offline profile homes."""
import json
import os
from pathlib import Path
import subprocess

import yaml

root = Path("/opt/project")
rows = yaml.safe_load((root / "packages/experimental/tool-proof-search/cordis.patch.yml").read_text())
packages = {}
for manifest in root.glob("packages/*/*/package.json"):
    data = json.loads(manifest.read_text())
    packages[data["name"]] = manifest.parent


def resolve(value):
    if isinstance(value, dict):
        if isinstance(value.get("name"), str) and value["name"].startswith("@deepseek-ai/"):
            name = value["name"]
            if name == "@deepseek-ai/dsh-tool-proof-search/read-only":
                value["name"] = str(packages["@deepseek-ai/dsh-tool-proof-search"] / "lib/types/read-only.js")
            else:
                value["name"] = str(packages[name] / "lib/index.js")
        for child in value.values():
            resolve(child)
    elif isinstance(value, list):
        for child in value:
            resolve(child)


resolve(rows)
Path("/opt/evaluation/tools-template.json").write_text(json.dumps(rows, indent=2) + "\n")
versions = {"source_commit": os.environ["DSH_CLIENT_COMMIT_HASH"],
            "node": subprocess.check_output(["node", "--version"], text=True).strip(),
            "coq": subprocess.check_output(["coqc", "--version"], text=True).strip()}
for variant, binary in (("native", "/opt/native/node_modules/@deepseek-ai/dsh/lib/bin.js"),
                        ("tools", "/opt/project/apps/cli/lib/bin.js")):
    home = Path(f"/opt/{variant}-home")
    env = {**os.environ, "HOME": str(home), "DSH_HOME": str(home), "DSH_TELEMETRY_DISABLED": "1"}
    subprocess.run(["node", binary, "--profile", "headless", "--dump-config"], env=env,
                   check=True, stdout=subprocess.DEVNULL)
    versions[variant] = subprocess.check_output(["node", binary, "--version"], env=env, text=True).strip()
Path("/opt/evaluation/versions.json").write_text(json.dumps(versions, indent=2) + "\n")
