FROM node:22

WORKDIR /app    

COPY package*.json ./

RUN npm ci 

COPY ./prisma /app/prisma

COPY ./scripts/prisma-generate.mjs /app/scripts/

RUN npm run prisma:generate

COPY . /app

RUN npm run build

ARG GIT_COMMIT=unknown

ARG APP_VERSION=dev

USER node

EXPOSE 3000

CMD ["node", "dist/server.js"]
