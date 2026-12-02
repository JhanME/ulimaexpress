FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY backend/shared/package.json backend/shared/
COPY backend/servicios/delivery-service/package.json backend/servicios/delivery-service/
RUN npm install --workspace=@ulexpress/shared --workspace=@ulexpress/delivery-service
COPY backend/shared/ backend/shared/
COPY backend/servicios/delivery-service/ backend/servicios/delivery-service/
RUN npm run build --workspace=@ulexpress/shared && npm run build --workspace=@ulexpress/delivery-service

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/backend/shared/package.json ./backend/shared/package.json
COPY --from=builder /app/backend/shared/dist ./backend/shared/dist
COPY --from=builder /app/backend/servicios/delivery-service/package.json ./backend/servicios/delivery-service/package.json
COPY --from=builder /app/backend/servicios/delivery-service/dist ./backend/servicios/delivery-service/dist
WORKDIR /app/backend/servicios/delivery-service
EXPOSE 3003
CMD ["sh", "-c", "node dist/infrastructure/database/run-migrations.js && node dist/index.js"]
