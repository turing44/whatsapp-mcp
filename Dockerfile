FROM docker.io/library/node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY wa config.example.json ./
USER node
ENTRYPOINT ["./wa"]
CMD ["serve"]
