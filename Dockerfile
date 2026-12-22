FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY src/ ./src/
COPY channels/ ./channels/
USER node
CMD ["node", "channels/telegram.js"]
