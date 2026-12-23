FROM node:22-alpine3.23
# Three Postgres versions: the dump and its restore test use the version of the server being backed up
RUN apk add --no-cache \
  postgresql16 postgresql16-client postgresql16-contrib \
  postgresql17 postgresql17-client postgresql17-contrib \
  postgresql18 postgresql18-client postgresql18-contrib \
  redis restic rclone ca-certificates
WORKDIR /app
COPY package.json *.mjs ./
RUN mkdir -p /state
ENV BACKUP_STATE_DIR=/state NODE_ENV=production
CMD ["node", "main.mjs"]
