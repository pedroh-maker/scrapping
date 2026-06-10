# Playwright + Chrome image maintained by Apify. The "*" playwright version in
# package.json resolves to the version preinstalled in this image — do not pin it.
FROM apify/actor-node-playwright-chrome:20

COPY --chown=myuser package*.json ./

RUN npm --quiet set progress=false \
    && npm install --omit=dev --omit=optional \
    && rm -rf ~/.npm

COPY --chown=myuser . ./

CMD npm start --silent
