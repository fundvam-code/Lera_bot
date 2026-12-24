FROM node:22-bookworm-slim

WORKDIR /app
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/

USER node
CMD ["node", "src/bot.js"]
