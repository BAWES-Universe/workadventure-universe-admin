# The page opener: a browser in a box of its own. Build from this folder:  docker build -t page-opener .
# It must run with the limits in docker-compose.yml (no network, no root, read-only disk, the seccomp profile beside this file).
# Microsoft's Playwright image carries the matching browser and its system libraries. Its version must equal playwright-core's in package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
ENV NODE_ENV=production PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && rm -rf /root/.npm
COPY open.js server.js healthcheck.js ./
RUN mkdir -p /run/page-opener && chown pwuser:pwuser /run/page-opener && chmod 0770 /run/page-opener
ENV HOME=/tmp
USER pwuser
HEALTHCHECK --interval=60s --timeout=40s CMD ["node", "healthcheck.js"]
CMD ["node", "server.js"]
