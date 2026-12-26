FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=3456
ENV DATA_DIR=/app/data
EXPOSE 3456
CMD ["node", "server.js"]
