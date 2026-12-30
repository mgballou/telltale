# From the repo root: docker build -f apps/share-server/Dockerfile -t share-server .
FROM node:24-slim AS build
WORKDIR /repo
RUN npm install --global pnpm@11.18.0
COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts --filter share-server... \
 && pnpm --filter share-server build \
 && pnpm --filter share-server deploy --prod --legacy --ignore-scripts /out

FROM node:24-slim
WORKDIR /app
COPY --from=build /out .
ENV HOST=0.0.0.0
USER node
EXPOSE 8787
CMD ["node", "dist/main.js"]
