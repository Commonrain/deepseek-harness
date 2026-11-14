"""Offline Coq grading using pristine dependencies and only the submitted proof span."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


def coq_tokens(text: str) -> str:
    """Erase nested comments and quoted strings before checking forbidden commands."""
    output, index, depth, quoted = [], 0, 0, False
    while index < len(text):
        pair = text[index:index + 2]
        if depth:
            if pair == "(*":
                depth += 1
                index += 2
            elif pair == "*)":
                depth -= 1
                index += 2
            else:
                index += 1
        elif quoted:
            if pair == '""':
                index += 2
            elif text[index] == '"':
                quoted = False
                index += 1
            else:
                index += 1
        elif pair == "(*":
            depth = 1
            output.append(" ")
            index += 2
        elif text[index] == '"':
            quoted = True
            output.append(" ")
            index += 1
        else:
            output.append(text[index])
            index += 1
    if depth or quoted:
        raise ValueError("Unterminated Coq comment or string")
    return "".join(output)


def submitted_proof(source: str, metadata: dict) -> str:
    prefix, suffix = metadata["proof_prefix"], metadata["proof_suffix"]
    if not source.startswith(prefix) or (suffix and not source.endswith(suffix)):
        raise ValueError("Theorem statement, preceding source, or trailing closures were modified")
    proof = source[len(prefix):len(source) - len(suffix) if suffix else len(source)]
    tokens = coq_tokens(proof).strip()
    if not re.match(r"^Proof(?:\s+(?:using|with)\b[^.]*)?\s*\.", tokens) or not re.search(r"\b(?:Qed|Defined)\s*\.\s*$", tokens):
        raise ValueError("The submitted proof must start with a Proof command and end with Qed. or Defined.")
    forbidden = (r"\b(?:Admitted|Admit|admit|Abort|Save|Axiom|Axioms|Parameter|Parameters|Conjecture|"
                 r"Hypothesis|Hypotheses|Variable|Variables|Context|Section|Module|End|"
                 r"Unset|Set|Load|Require|Declare|Redirect|Add|Remove|"
                 r"exact_no_check|vm_cast_no_check|native_cast_no_check)\b")
    if re.search(forbidden, tokens):
        raise ValueError("The proof contains an admission, new assumption, or forbidden environment command")
    if len(re.findall(r"\b(?:Qed|Defined)\s*\.", tokens)) != 1:
        raise ValueError("Exactly one proof closure is required")
    return proof


def compile_project(workspace: Path, metadata: dict, seconds: int) -> None:
    subprocess.run(["coq_makefile", "-f", "_CoqProject", "-o", "Makefile.eval"],
                   cwd=workspace, check=True, timeout=seconds)
    subprocess.run(["make", "-f", "Makefile.eval", "-j2", metadata["target"][:-2] + ".vo"],
                   cwd=workspace, check=True, timeout=seconds)


def check_kernel(workspace: Path, metadata: dict, seconds: int) -> None:
    target = Path(metadata["target"]).with_suffix("")
    module = None
    args = metadata["compile_args"]
    for index in range(0, len(args), 3):
        directory, logical = Path(args[index + 1]), args[index + 2]
        if target.is_relative_to(directory):
            module = ".".join([*filter(None, [logical]), *target.relative_to(directory).parts])
    if module is None:
        module = ".".join(target.parts)
    subprocess.run(["coqchk", "-silent", *args, module], cwd=workspace, check=True, timeout=seconds)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["preflight", "grade"])
    parser.add_argument("--seconds", type=int, required=True)
    args = parser.parse_args()
    metadata = json.loads(Path("/inputs/metadata.json").read_text())
    if args.mode == "preflight":
        compile_project(Path("/work"), metadata, args.seconds)
        return
    result = {"status": "error"}
    try:
        source = (Path("/submission") / metadata["target"]).read_text()
        proof = submitted_proof(source, metadata)
        with tempfile.TemporaryDirectory(prefix="grade-", dir="/tmp") as temporary:
            workspace = Path(temporary) / "project"
            shutil.copytree("/inputs/workspace", workspace)
            for artifact in workspace.rglob("*"):
                if artifact.suffix in (".vo", ".vos", ".vok", ".glob", ".aux"):
                    artifact.unlink()
            (workspace / metadata["target"]).write_text(metadata["proof_prefix"] + proof + metadata["proof_suffix"])
            compile_project(workspace, metadata, args.seconds)
            check_kernel(workspace, metadata, args.seconds)
        result = {"status": "pass"}
    except (ValueError, UnicodeError, FileNotFoundError, subprocess.CalledProcessError) as error:
        result = {"status": "fail", "error": str(error)}
    except (OSError, subprocess.TimeoutExpired) as error:
        result = {"status": "error", "error": str(error)}
    Path("/result/grade.json").write_text(json.dumps(result, indent=2) + "\n")
    raise SystemExit(0 if result["status"] == "pass" else 1)


if __name__ == "__main__":
    main()
