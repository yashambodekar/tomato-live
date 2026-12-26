FROM node:24-bookworm-slim
WORKDIR /app
COPY . .
# Keep the dependency cache and dev packages out of the final layer.
RUN --mount=type=secret,id=proxy_ca --mount=type=tmpfs,target=/root/.npm \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi && \
    npm ci --ignore-scripts --no-audit --no-fund && \
    npm run generate && npm run build && \
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund && \
    node -e "require('@prisma/client')"
ENV NODE_ENV=production
USER node
EXPOSE 3000
CMD ["node","dist/src/server.js"]
