BUILD_DIR ?= _build

.PHONY: build configure test

build: configure
	mkdir -p "$(abspath $(BUILD_DIR))"
	dune build --root . --build-dir "$(abspath $(BUILD_DIR))" ProofStateDiff/proof_state_diff.exe

configure:
	python3 ocaml/configure.py

test: build
	dune runtest --root . --build-dir "$(abspath $(BUILD_DIR))"
	python3 ProofStateDiff/tests/test_cli.py --binary "$(BUILD_DIR)/default/ProofStateDiff/proof_state_diff.exe"
	python3 ProofStateDiff/tests/test_trial.py --binary "$(BUILD_DIR)/default/ProofStateDiff/proof_state_diff.exe"
	python3 ProofStateDiff/tests/test_lookup.py --binary "$(BUILD_DIR)/default/ProofStateDiff/proof_state_diff.exe"
	python3 ProofStateDiff/tests/test_cache.py --binary "$(BUILD_DIR)/default/ProofStateDiff/proof_state_diff.exe"
