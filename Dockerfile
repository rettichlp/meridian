# Meridian – production image.
# The server has no npm dependencies and all front-end assets (country list, flags, map data, browser libraries) are committed under site/.

FROM node:26-alpine
WORKDIR /app

COPY package.json ./
COPY server/ server/
COPY site/ site/
# The license text travels with the image
COPY LICENSE ./

# Persistent data (SQLite database) lives in a volume owned by the unprivileged user.
# This is the only place the server writes to, so the container can run with a read-only root filesystem.
RUN mkdir -p /data && chown node:node /data

ENV PORT=8080 DATA_DIR=/data
USER node
EXPOSE 8080
VOLUME /data

# Plain HTTP request against the static index page (no extra tools needed in the image)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/', {signal: AbortSignal.timeout(4000)}).then(r => { process.exitCode = r.ok ? 0 : 1 }, () => { process.exitCode = 1 })"

CMD ["node", "server/server.js"]
