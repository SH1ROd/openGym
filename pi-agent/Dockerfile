FROM node:24-alpine

WORKDIR /app/pi-agent
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev 2>/dev/null || npm install --omit=dev
COPY src ./src

ENV PI_AGENT_PORT=3200
ENV DATA_DIR=/pi-agent-data
EXPOSE 3200

CMD ["node", "src/server.js"]
