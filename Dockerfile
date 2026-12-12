FROM node:20-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY bot ./bot
ENV PORT=8787
EXPOSE 8787
CMD ["node", "bot/src/index.js"]
