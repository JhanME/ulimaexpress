FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY backend/shared/package.json backend/shared/
COPY backend/servicios/catalog-service/package.json backend/servicios/catalog-service/
RUN npm install --workspace=@ulexpress/shared --workspace=@ulexpress/catalog-service
COPY backend/shared/ backend/shared/
COPY backend/servicios/catalog-service/ backend/servicios/catalog-service/
RUN npm run build --workspace=@ulexpress/shared && npm run build --workspace=@ulexpress/catalog-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/backend/shared/package.json ./backend/shared/package.json
COPY --from=builder /app/backend/shared/dist ./backend/shared/dist
COPY --from=builder /app/backend/servicios/catalog-service/package.json ./backend/servicios/catalog-service/package.json
COPY --from=builder /app/backend/servicios/catalog-service/dist ./backend/servicios/catalog-service/dist
WORKDIR /app/backend/servicios/catalog-service
EXPOSE 3004
CMD ["sh", "-c", "node dist/infrastructure/database/run-migrations.js && node dist/index.js"]
