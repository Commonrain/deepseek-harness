"""Stage only source and the selected opam prefix before building the two-agent evaluation image."""
from __future__ import annotations

from pathlib import Path
import shutil
import subprocess

from common import HERE, REPO, command, write_json


def build(config: dict, dependencies_from: Path | None = None) -> None:
    context = HERE / ".cache/build-context"
    if context.exists():
        shutil.rmtree(context)
    context.mkdir(parents=True)
    (HERE / "build").mkdir(exist_ok=True)
    prefix = Path(command(["opam", "var", "prefix", f"--switch={config['opam_switch']}"]).stdout.strip()).resolve()
    if not prefix.is_dir() or prefix == Path("/"):
        raise ValueError("opam must resolve a concrete switch prefix")
    shutil.copytree(prefix, context / "coq-env", symlinks=True,
                    ignore=shutil.ignore_patterns(".opam-switch"))
    # git's file list excludes credentials, datasets, and ignored host outputs.
    names = subprocess.check_output(["git", "ls-files", "-z"], cwd=REPO).decode().split("\0")
    for name in filter(None, names):
        source = REPO / name
        if not source.is_file() and not source.is_symlink():
            continue
        target = context / "project" / name
        target.parent.mkdir(parents=True, exist_ok=True)
        if source.is_symlink():
            target.symlink_to(source.readlink())
        else:
            shutil.copy2(source, target)
    if dependencies_from:
        dependencies_from = dependencies_from.resolve()
        if (dependencies_from / "pnpm-lock.yaml").read_bytes() != (REPO / "pnpm-lock.yaml").read_bytes():
            raise ValueError("--dependencies-from must use the identical pnpm-lock.yaml")
        manifests = [Path("package.json"), *[Path(p).relative_to(REPO) for p in REPO.glob("packages/*/*/package.json")],
                     *[Path(p).relative_to(REPO) for p in REPO.glob("apps/*/package.json")],
                     *[Path(p).relative_to(REPO) for p in REPO.glob("vendor/*/package.json")],
                     Path("native/system/package.json"), Path("benchmarks/package.json"),
                     Path("website/package.json"), Path("python/sdk-runtime/package.json")]
        manifests.extend(Path(p).relative_to(REPO) for p in REPO.glob("native/system/packages/*/package.json"))
        for manifest in manifests:
            modules = dependencies_from / manifest.parent / "node_modules"
            if modules.is_dir():
                shutil.copytree(modules, context / "project" / manifest.parent / "node_modules", symlinks=True)
    runtime = context / "runtime"
    runtime.mkdir()
    for name in ("entrypoint.sh", "runtime.py", "probe.py", "grade.py", "relay.py", "telemetry.py", "image_setup.py"):
        shutil.copy2(HERE / name, runtime / name)
    shutil.copy2(HERE / "Dockerfile", context / "Dockerfile")
    write_json(HERE / "build/source.json", {"commit": command(["git", "rev-parse", "HEAD"], cwd=REPO).stdout.strip(),
        "npm_version": config["npm_version"], "coq_prefix": str(prefix),
        "dirty": bool(command(["git", "status", "--porcelain"], cwd=REPO).stdout.strip())})
    argv = ["docker", "build", "--progress=plain", "--build-arg", f"BASE_IMAGE={config['base_image']}",
            "--build-arg", f"COQ_PREFIX={prefix}", "--build-arg", f"NPM_VERSION={config['npm_version']}",
            "--build-arg", "SOURCE_COMMIT=" + command(["git", "rev-parse", "HEAD"], cwd=REPO).stdout.strip(),
            "-t", config["image"], str(context)]
    with (HERE / "build/docker.log").open("w") as log:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        try:
            for line in process.stdout:
                print(line, end="", flush=True)
                log.write(line)
                log.flush()
            if process.wait():
                raise RuntimeError("Docker build failed; see Evaluation/build/docker.log")
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait()
