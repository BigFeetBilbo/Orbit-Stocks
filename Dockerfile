FROM node:24-bookworm-slim
ENV NODE_ENV=production HOME=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force && mkdir -p /data && chown node:node /data
COPY --chown=node:node *.js dashboard.html ./
USER node
CMD ["node", "dashboard.js"]
