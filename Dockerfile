FROM nginx:alpine
COPY nginx.conf /etc/nginx/nginx.conf
COPY homepage.html /www/index.html
EXPOSE 8080
CMD ["nginx", "-g", "daemon off;"]
