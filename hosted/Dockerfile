FROM node:20-slim
WORKDIR /app
COPY hosted/server.js hosted/viewer.html hosted/package.json ./
ENV NODE_ENV=production TZ=Asia/Kolkata
CMD ["node", "server.js"]
