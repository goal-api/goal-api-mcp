FROM node:22-alpine AS base
WORKDIR /app
# dumb-init so SIGTERM reaches node as pid 1 and the drain in http-entry.js actually
# runs. Without it the container is SIGKILLed and in-flight MCP calls are cut mid-stream.
RUN apk add --no-cache dumb-init ca-certificates && rm -rf /var/cache/apk/*

FROM base AS dependencies
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM base AS production
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=dependencies /app/node_modules ./node_modules
COPY package*.json ./
COPY src/ ./src/

RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001 && chown -R nodejs:nodejs /app
USER nodejs

EXPOSE 8080

# Hits the unauthenticated /health, which exists precisely so liveness can be checked
# without holding a customer credential.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["dumb-init", "--"]
CMD ["node", "src/http-entry.js"]
