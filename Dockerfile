# Runs the Gridwise server (game page + online play). Render routes traffic to port 10000 by default.
FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js index.html ./
ENV PORT=10000
EXPOSE 10000
CMD ["node", "server.js"]
