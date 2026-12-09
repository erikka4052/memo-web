FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
COPY homepage.html index.html
EXPOSE 80
CMD ["node", "server.js"]
