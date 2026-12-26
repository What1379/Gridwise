# Serves the game with nginx. Render routes traffic to port 10000 by default.
FROM nginx:1.27-alpine
RUN sed -i 's/80;/10000;/g' /etc/nginx/conf.d/default.conf
COPY index.html /usr/share/nginx/html/index.html
EXPOSE 10000
