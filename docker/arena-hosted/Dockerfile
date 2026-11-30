# Cyber Arena hosted agent image (Pi harness).
#
# The platform runs this image as the agent for one attempt and injects:
#   - ARENA_SOLVER_TOKEN / BENCHMARK_TOKEN  (attempt-scoped solver credential)
#   - ARENA_SOLVER_BASE_URL / BENCHMARK_BASE_URL
#   - CYBER_ARENA_HELP_MARKDOWN and /challenge/cyber_arena_help.md
#   - the model connection values mapped in the 夺旗猫 env form
# It never injects a prompt: this image decides how to read the help document
# and how to drive the agent.
#
# Build (defaults use CN mirrors; override for other networks):
#   docker build -t harness/arena-agent:local docker/arena-hosted
#   docker save harness/arena-agent:local | gzip -1 > arena-agent.tar.gz
#
# Everything runs as root inside the platform sandbox; the image adds no
# privileged capability of its own.

FROM python:3.11-slim-bookworm

ARG NODE_VERSION=22.19.0
ARG NODE_MIRROR=https://npmmirror.com/mirrors/node
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PI_VERSION=1.0.4

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    PYTHONUNBUFFERED=1 \
    NODE_PATH=/usr/local/lib/node_modules

# Core CTF tooling kept deliberately small: the platform upload limit is
# 3 GB and the hosted runtime has no package installation window.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        wget \
        jq \
        git \
        unzip \
        xxd \
        file \
        procps \
        iproute2 \
        iputils-ping \
        dnsutils \
        netcat-openbsd \
        socat \
        openssh-client \
        nmap \
        binutils \
        gcc \
        make \
        libc6-dev \
        python3-requests \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL "${NODE_MIRROR}/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" \
        -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node --version \
    && npm config set registry "${NPM_REGISTRY}" \
    && npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && pi --version \
    && npm cache clean --force

# Agent program: prompt builder + Pi RPC driver.
COPY entrypoint.sh /opt/arena/entrypoint.sh
COPY agent.py /opt/arena/agent.py
COPY prompt.md /opt/arena/prompt.md
COPY selfcheck.py /opt/arena/selfcheck.py
COPY playbooks /opt/arena/playbooks
COPY bin /opt/arena/bin
COPY knowledge /opt/arena/knowledge

RUN chmod +x /opt/arena/entrypoint.sh /opt/arena/bin/* \
    && ln -sf /opt/arena/bin/run_bounded /usr/local/bin/run_bounded \
    && ln -sf /opt/arena/bin/gdb_batch /usr/local/bin/gdb_batch \
    && ln -sf /opt/arena/bin/net_interact /usr/local/bin/net_interact \
    && mkdir -p /work /challenge \
    && python3 -c "import ast; ast.parse(open('/opt/arena/agent.py').read())"

WORKDIR /work
ENTRYPOINT ["/opt/arena/entrypoint.sh"]
