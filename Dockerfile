FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=10000

# Copy package manifests and install production dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application files
COPY . .

# Assign ownership to non-root 'node' user provided by node:22-alpine
RUN chown -R node:node /app

# Switch to non-root user for security
USER node

EXPOSE 10000

CMD ["node", "server.js"]
