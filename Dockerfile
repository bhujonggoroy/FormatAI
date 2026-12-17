FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install dependencies and Playwright Chromium with required OS libraries
COPY package.json package-lock.json ./
RUN npm ci \
    && npx playwright-core install --with-deps chromium

# Copy bundled Bengali font into system font directory as well as app source
COPY src/assets/fonts/NotoSansBengali-Regular.ttf /usr/local/share/fonts/truetype/noto/NotoSansBengali-Regular.ttf
COPY src/assets/fonts/NotoSansBengali-OFL-LICENSE.txt /usr/local/share/fonts/truetype/noto/NotoSansBengali-OFL-LICENSE.txt
RUN command -v fc-cache >/dev/null 2>&1 && fc-cache -f || true

# Copy application source and build client + backend bundle
COPY . .
RUN npm run build

EXPOSE 3000

CMD ["npm", "start"]
