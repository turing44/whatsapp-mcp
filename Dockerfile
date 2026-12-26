FROM docker.io/library/node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY wa config.example.json ./
RUN chmod -R a+rX /app/src && chmod 755 /app/wa && chmod 644 /app/config.example.json /app/package*.json
USER node
ENTRYPOINT ["./wa"]
CMD ["serve"]
