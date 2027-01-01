FROM node:22-alpine3.23
# Three Postgres versions: the dump and its restore test use the version of the server being backed up
RUN apk add --no-cache \
  postgresql16 postgresql16-client postgresql16-contrib \
  postgresql17 postgresql17-client postgresql17-contrib \
  postgresql18 postgresql18-client postgresql18-contrib \
  redis restic rclone tar ca-certificates openssl tini
WORKDIR /app
COPY package.json *.mjs ./
# /work holds readable copies while a run is going: give it its own volume that does not outlive the container
RUN mkdir -p /state /work && chmod 755 /work
ENV BACKUP_STATE_DIR=/state TMPDIR=/work NODE_ENV=production
# An init passes the stop signal on, so a stopped run removes its readable copies
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "main.mjs"]
