FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev
FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json THIRD_PARTY_NOTICES.md ./
COPY server ./server
USER node
EXPOSE 8080
CMD ["node","server/app.js"]
