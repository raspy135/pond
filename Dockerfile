# Pond in a container. The user's computer stays reachable through its probe (POND_HOST_MACHINE): PowerShell,
# Blender, the browser and other MCP servers run there; Python, the shell and the file tools run in here.
# See docs/container.md.
FROM node:22-bookworm-slim

# Python for run_python (charts, data, documents), Chromium for page screenshots, CJK fonts for both.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-pip chromium fonts-noto-cjk git curl ca-certificates bash procps \
 && rm -rf /var/lib/apt/lists/*
RUN pip3 install --no-cache-dir --break-system-packages numpy pandas matplotlib openpyxl requests pillow

# Everything Pond keeps lives in /pond (one volume): data in /pond/data, its home (~/.agents/skills, packages
# pip installs later) in /pond/home. The user's files are mounted at /files.
ENV POND_IN_CONTAINER=1 \
    POND_HOST=0.0.0.0 \
    PORT=8787 \
    OPEN_DOTS_DATA_DIR=/pond/data \
    HOME=/pond/home \
    POND_FS_ROOT=/files \
    PYTHONUSERBASE=/pond/home/.local \
    PIP_USER=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    PATH=/pond/home/.local/bin:$PATH

WORKDIR /app
COPY --chown=node:node . .
RUN mkdir -p /pond/data /pond/home /files && chown -R node:node /pond /files
USER node
EXPOSE 8787
VOLUME /pond
CMD ["node", "server.js"]
