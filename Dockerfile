# apvoice — container for the Fly deploy.
#
# Node 24 matters: `node:sqlite` (used by src/db.js) is unflagged from 24 onward, which is why
# this app has zero database dependencies. Do not downgrade the base image without re-testing
# the store layer.
FROM node:24-slim

WORKDIR /app
ENV NODE_ENV=production

# Dependencies first: they change far less often than source, so this layer stays cached.
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY ui ./ui
COPY scripts ./scripts

# SQLite lives on the mounted volume (APVOICE_DATA), never in the image: a call record that
# vanishes on deploy is worse than no record at all.
RUN mkdir -p /data

EXPOSE 8130
# The server refuses to boot on development secrets when APVOICE_PUBLIC_HOST is https — see the
# boot guard in src/server.js. That is deliberate: a public voice endpoint with a dev key is a
# live leak.
CMD ["node", "src/server.js"]
