FROM node:24.24.0-bookworm-slim AS build
WORKDIR /srv
ENV NEXT_TELEMETRY_DISABLED=1 ONNXRUNTIME_NODE_INSTALL_CUDA=skip
COPY frontend/package*.json ./
COPY frontend/scripts/editor.mjs scripts/
RUN npm ci
COPY frontend/tsconfig.json frontend/next.config.mjs frontend/postcss.config.mjs ./
COPY frontend/src src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24.24.0-bookworm-slim
WORKDIR /srv
ENV NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production
COPY --from=build /srv/node_modules node_modules
COPY --from=build /srv/public public
COPY --from=build --chown=node:node /srv/.next .next
COPY --from=build /srv/package.json /srv/next.config.mjs ./
USER node
CMD ["node","node_modules/next/dist/bin/next","start","-H","0.0.0.0"]
