"""Generate Dune compatibility settings from the active Coq/Rocq toolchain."""

import json
import os
import re
import shutil
import subprocess
from pathlib import Path


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def write_if_changed(path, text):
    if not path.exists() or path.read_text() != text:
        path.write_text(text)


root = Path(__file__).resolve().parent.parent
probe = subprocess.run(["ocamlfind", "query", "rocq-runtime"], capture_output=True)
runtime = "rocq-runtime" if probe.returncode == 0 else "coq-core"
try:
    version = output("ocamlfind", "query", "-format", "%v", runtime)
except subprocess.CalledProcessError:
    raise SystemExit("No Coq/Rocq OCaml runtime found. Run make inside the target opam switch.") from None
if version == "[unspecified]":
    compiler = shutil.which("rocq" if runtime == "rocq-runtime" else "coqc")
    if compiler is None:
        raise SystemExit(f"Cannot determine {runtime} version: matching compiler is missing from PATH.")
    version = output(compiler, "-print-version").split()[0]
match = re.match(r"^(8\.(?:18|19|20)|9\.(?:0|1|2))(?:[.+~]|$)", version)
if match is None:
    raise SystemExit(f"Unsupported Coq/Rocq version {version}; expected 8.18–8.20 or 9.0–9.2.")
release = match[1]
if (runtime == "coq-core") != release.startswith("8."):
    raise SystemExit(f"Unexpected runtime {runtime} for version {version}")
lsp_version = output("ocamlfind", "query", "-format", "%v", "lsp")
lsp_match = re.match(r"^(\d+)\.(\d+)\.(\d+)", lsp_version)
if lsp_match is None:
    raise SystemExit(f"Cannot parse LSP library version: {lsp_version}")
cookie = f'(staged_pps ppx_optcomp -- -cookie "ppx_optcomp.env=env ~rocq:(Defined \\"{release}\\")")'
upstream = root / "ocaml/upstream/vsrocq"
write_if_changed(upstream / "dm/vsrocq_config.mlh", f'[%%define lsp ({", ".join(lsp_match.groups())})]\n')
write_if_changed(upstream / "dm/dune", f'''(library
 (name dm)
 (preprocess ({cookie[1:-1]}))
 (preprocessor_deps vsrocq_config.mlh)
 (libraries base {runtime}.sysinit {runtime}.vernac {runtime}.parsing lsp sel protocol language))
''')
write_if_changed(upstream / "language/dune", f'''(library
 (name language)
 (preprocess ({cookie[1:-1]}))
 (libraries {runtime}.vernac {runtime}.parsing lsp))
''')
write_if_changed(upstream / "protocol/dune", f'''(library
 (name protocol)
 (libraries sexplib yojson {runtime}.sysinit lsp)
 (preprocess (staged_pps ppx_import ppx_sexp_conv ppx_yojson_conv ppx_optcomp --
  -cookie "ppx_optcomp.env=env ~rocq:(Defined \\"{release}\\")")))
''')
runtime_dir = root / "ocaml/runtime"
runtime_dir.mkdir(parents=True, exist_ok=True)
write_if_changed(runtime_dir / "dune", f'''(library
 (name proof_runtime)
 (preprocess ({cookie[1:-1]}))
 (libraries dm protocol unix uutf yojson findlib {runtime}.sysinit))
''')
write_if_changed(runtime_dir / "build_info.ml", f'''(** Toolchain used to compile this executable. *)
let rocq_version = {json.dumps(version)}
let ocaml_version = {json.dumps(output("ocamlc", "-version"))}
let opam_switch_prefix = {('Some ' + json.dumps(os.environ['OPAM_SWITCH_PREFIX'])) if os.environ.get('OPAM_SWITCH_PREFIX') else 'None'}
''')
write_if_changed(root / "ProofStateDiff/dune", '''(library
 (name proof_state_diff_core)
 (modules snapshot diff inspect trial cache lookup lookup_source)
 (libraries proof_runtime dm protocol unix yojson findlib))

(executable
 (name proof_state_diff)
 (modules proof_state_diff)
 (link_flags -linkall)
 (libraries proof_state_diff_core proof_runtime dm protocol unix yojson))
''')
print(f"Configured Coq/Rocq {version}, {runtime}, LSP {lsp_version}")
