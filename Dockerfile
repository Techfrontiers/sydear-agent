FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY channels/ ./channels/
# Persistent SQLite data lives on a volume owned by the non-root user;
# /app itself is root-owned and not writable by USER node.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
ENV SYDEAR_DB_PATH=/data/sydear-agent.db
USER node
CMD ["node", "channels/telegram.js"]
