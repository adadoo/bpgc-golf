FROM mcr.microsoft.com/playwright:v1.49.1-jammy
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends tesseract-ocr && rm -rf /var/lib/apt/lists/*
COPY hosted/package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY hosted/ ./
COPY book.enc.json ./
ENV NODE_ENV=production TZ=Asia/Kolkata
CMD ["node", "server.js"]
