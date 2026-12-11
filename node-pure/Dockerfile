FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
COPY homepage.html index.html
COPY start.sh ./
RUN apk add --no-cache ca-certificates \
 && wget -qO /usr/local/bin/cloudflared https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-amd64 \
 && chmod +x /usr/local/bin/cloudflared start.sh
EXPOSE 80
CMD ["sh", "start.sh"]
