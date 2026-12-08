# syntax=docker/dockerfile:1
# Production image for the API. Built in GitHub Actions (never on the small server).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY prisma.config.ts tsconfig.json ./
# postinstall runs `prisma generate`; it needs a URL to load the config, not a database.
RUN DATABASE_URL=postgresql://build@localhost/build npm ci
COPY src ./src
RUN DATABASE_URL=postgresql://build@localhost/build npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# Full node_modules: the Prisma CLI runs `migrate deploy` on each release. (The demo seed refuses to run here: NODE_ENV=production.)
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
COPY --from=build /app/src ./src
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
