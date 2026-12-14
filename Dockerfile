FROM node:20

WORKDIR /laserweb
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY *.js LICENSE lw.comm-server.service README.md version.txt conf.env ./
COPY app ./app
COPY --chmod=755 docker_entrypoint.sh /

EXPOSE 8000
ENTRYPOINT ["/docker_entrypoint.sh"]
CMD []
