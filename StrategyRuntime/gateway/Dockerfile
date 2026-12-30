# Strategy gateway: the only trusted path between user strategy runners and
# the platform. Built by scripts/build-images.sh.
FROM node:26.13.0-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:26.13.0-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY __tests__ ./__tests__
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
