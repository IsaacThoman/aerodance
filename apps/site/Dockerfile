# The landing page (apps/site), built and served as static files. Build from the repository root:
#   docker build -f apps/site/Dockerfile -t aerodance-site .
# or with apps/site/compose.yaml. Dockerfile.dockerignore beside this file replaces the root
# .dockerignore (which leaves the page's media out of the game's build) for this build only.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY apps/site apps/site
RUN npm run site:build

FROM docker.io/nginxinc/nginx-unprivileged:stable-alpine AS runtime
COPY apps/site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/site/dist /usr/share/nginx/html
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null http://127.0.0.1:3000/ || exit 1
