FROM node:26-alpine
WORKDIR /app
COPY package.json LICENSE ./
COPY server server
COPY site site
RUN mkdir /data && chown node:node /data
ENV PORT=8080 DATA_DIR=/data
USER node
EXPOSE 8080
VOLUME /data
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ || exit 1
CMD ["node", "server/server.js"]
