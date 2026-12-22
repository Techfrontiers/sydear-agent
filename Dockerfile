FROM node:24-alpine
WORKDIR /app
COPY src/ ./src/
COPY channels/ ./channels/
USER node
CMD ["node", "channels/telegram.js"]
