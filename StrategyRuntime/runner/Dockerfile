# Strategy runner. Runs one deployment's user code in a V8 isolate.
# The pod runs it with a read-only root, as a non-root user, with no
# capabilities, no service account token and no egress (see
# k8s/base/strategy-runtime). Built by scripts/build-images.sh, which copies
# shared/strategy-sdk into ./strategy-sdk first.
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
COPY strategy-sdk/index.js ./strategy-sdk/index.js
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
