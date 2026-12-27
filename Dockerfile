# Backend image. Run the worker from the same image with: node dist/worker.js
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
RUN npm ci
COPY packages/shared packages/shared
COPY tsconfig.json ./
COPY src src
COPY migrations migrations
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app ./
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]
