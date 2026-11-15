ARG BASE_IMAGE=node:24-bookworm-slim
FROM ${BASE_IMAGE}
ARG COQ_PREFIX
ARG NPM_VERSION
ARG SOURCE_COMMIT
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-yaml make gcc g++ git ca-certificates curl pkg-config libgmp-dev \
    iptables iproute2 util-linux procps ripgrep libev4 \
    && rm -rf /var/lib/apt/lists/*
RUN test "$(node -p 'Number(process.versions.node.split(".")[0])')" -ge 24 \
    && npm install -g pnpm@11.28.5
COPY coq-env ${COQ_PREFIX}
ENV OPAM_SWITCH_PREFIX=${COQ_PREFIX} \
    PATH=${COQ_PREFIX}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CAML_LD_LIBRARY_PATH=${COQ_PREFIX}/lib/stublibs:${COQ_PREFIX}/lib/ocaml/stublibs \
    OCAML_TOPLEVEL_PATH=${COQ_PREFIX}/lib/toplevel
COPY backend /opt/qcp/Rocq
RUN if [ -f /opt/qcp/Rocq/Makefile ]; then \
      cd /opt/qcp/Rocq && make depend && make -j8; \
    fi
COPY project /opt/project
WORKDIR /opt/project
RUN if [ ! -d node_modules/.pnpm ]; then pnpm install --frozen-lockfile; fi
ENV DSH_CLIENT_COMMIT_HASH=${SOURCE_COMMIT} npm_config_verify_deps_before_run=false
RUN pnpm run build:artifacts > /tmp/build-artifacts.log 2>&1 \
    || { tail -150 /tmp/build-artifacts.log; exit 1; }
RUN pnpm run build:check > /tmp/build-check.log 2>&1 \
    || { tail -150 /tmp/build-check.log; exit 1; }
RUN make -C packages/experimental/tool-rocq/native build \
    && cp packages/experimental/tool-rocq/native/_build/default/ProofStateDiff/proof_state_diff.exe /opt/proof_state_diff.exe
RUN npm install --prefix /opt/native --omit=dev @deepseek-ai/dsh@${NPM_VERSION}
ENV CAML_LD_LIBRARY_PATH=${COQ_PREFIX}/lib/stublibs:${COQ_PREFIX}/lib/ocaml/stublibs:${COQ_PREFIX}/lib/ocaml \
    OCAMLTOP_INCLUDE_PATH=${COQ_PREFIX}/lib/toplevel
COPY runtime /opt/evaluation
RUN python3 /opt/evaluation/image_setup.py \
    && mkdir -p /opt/evaluation/build-logs \
    && cp /tmp/build-artifacts.log /tmp/build-check.log /opt/evaluation/build-logs/ \
    && chmod 755 /opt/proof_state_diff.exe \
    && chmod -R a+rX /opt/native-home /opt/tools-home
WORKDIR /work
ENTRYPOINT ["bash", "/opt/evaluation/entrypoint.sh"]
