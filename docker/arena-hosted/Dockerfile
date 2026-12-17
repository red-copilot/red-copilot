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
#   docker build -f docker/arena-hosted/Dockerfile -t harness/arena-agent:local .
#   docker save harness/arena-agent:local | gzip -1 > arena-agent.tar.gz
#
# The container entrypoint/driver run as root in the platform sandbox; Pi
# workers are spawned by the driver as the unprivileged `arena` user and
# sub-agents as `nobody`, while /opt/arena is root-owned read-only.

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
        passwd \
        sudo \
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
COPY docker/arena-hosted/entrypoint.sh /opt/arena/entrypoint.sh
COPY src/harness/hosted/agent.mjs /opt/arena/agent.mjs
COPY docker/arena-hosted/prompt.md /opt/arena/prompt.md
COPY docker/arena-hosted/selfcheck.py /opt/arena/selfcheck.py
COPY docker/arena-hosted/playbooks /opt/arena/playbooks
COPY docker/arena-hosted/bin /opt/arena/bin
COPY knowledge /opt/arena/knowledge

RUN chmod +x /opt/arena/entrypoint.sh /opt/arena/bin/* \
    && ln -sf /opt/arena/bin/run_bounded /usr/local/bin/run_bounded \
    && ln -sf /opt/arena/bin/gdb_batch /usr/local/bin/gdb_batch \
    && ln -sf /opt/arena/bin/net_interact /usr/local/bin/net_interact \
    && ln -sf /opt/arena/bin/arena_subagent /usr/local/bin/arena_subagent \
    && cp /opt/arena/bin/arena-subagent-root /usr/local/sbin/arena-subagent-root \
    && chmod 0555 /usr/local/sbin/arena-subagent-root \
    && printf 'arena ALL=(root) NOPASSWD: /usr/local/sbin/arena-subagent-root\n' > /etc/sudoers.d/arena-subagent \
    && chmod 0440 /etc/sudoers.d/arena-subagent \
    && (getent group arena >/dev/null || groupadd -g 2000 arena) \
    && (id -u arena >/dev/null 2>&1 || useradd -u 2000 -g 2000 -M -d /work/home -s /bin/sh arena) \
    && mkdir -p /work /challenge /work/run/state \
    && chown -R root:root /opt/arena \
    && find /opt/arena -type d -exec chmod 0555 {} + \
    && find /opt/arena -type f -exec chmod a-w {} + \
    && chmod 0555 /opt/arena/entrypoint.sh /opt/arena/bin/* \
    && chmod 0500 /opt/arena/agent.mjs \
    && node --check /opt/arena/agent.mjs

WORKDIR /work
ENTRYPOINT ["/opt/arena/entrypoint.sh"]
