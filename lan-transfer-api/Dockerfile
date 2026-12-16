FROM node:22-alpine

WORKDIR /usr/src/app

COPY package.json package-lock.json* ./
RUN npm ci --registry=https://registry.npmmirror.com

COPY . .

EXPOSE 7001

CMD ["npx", "egg-scripts", "start", "--foreground", "--workers=1", "--title=lan-transfer-api"]
