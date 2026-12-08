# Node 24 LTS fixado por digest: o build é reproduzível e uma imagem trocada no registro não entra sem você saber.
# Para atualizar:  docker buildx imagetools inspect node:24-alpine   (copie o Digest)
ARG NODE_IMAGE=node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54

# 1) Interface web (React + Vite) -> /app/dist/web
FROM ${NODE_IMAGE} AS web
WORKDIR /app/web
COPY web/package*.json ./
RUN npm ci
COPY web ./
RUN npm run build

# 2) Servidor (TypeScript -> JavaScript)
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

# 3) Imagem final: só o necessário para rodar
FROM ${NODE_IMAGE}
# UV_THREADPOOL_SIZE: scrypt (login), DNS e arquivos dividem o pool do libuv (padrão 4)
ENV NODE_ENV=production \
    DATA_DIR=/data \
    UV_THREADPOOL_SIZE=8 \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=web /app/dist/web ./dist/web
# Banco SQLite da plataforma (execuções, logs, conexões criptografadas): fica no volume /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
# /health/ready: o banco aceita escrita e o agendador está girando (não só "o processo responde")
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
