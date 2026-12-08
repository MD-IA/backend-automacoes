# 1) Painel de Automações (React + Vite) -> /app/dist/painel
#    As variáveis VITE_* são públicas (URL do Supabase e chave publishable) e entram no JavaScript do painel.
FROM node:22-alpine AS painel
ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_PUBLISHABLE_KEY
ARG VITE_ALLOW_SIGNUP=false
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL \
    VITE_SUPABASE_PUBLISHABLE_KEY=$VITE_SUPABASE_PUBLISHABLE_KEY \
    VITE_ALLOW_SIGNUP=$VITE_ALLOW_SIGNUP
WORKDIR /app/painel
COPY painel/package*.json ./
RUN npm ci
COPY painel ./
RUN test -n "$VITE_SUPABASE_URL" && test -n "$VITE_SUPABASE_PUBLISHABLE_KEY" \
    || (echo "Defina VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY no .env (build args do painel)" && exit 1)
RUN npm run build

# 2) Servidor (TypeScript -> JavaScript)
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

# 3) Imagem final: só o necessário para rodar
FROM node:22-alpine
ENV NODE_ENV=production \
    DATA_DIR=/data \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=painel /app/dist/painel ./dist/painel
# Banco SQLite do hub (execuções e logs pesquisáveis): fica no volume /data
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
