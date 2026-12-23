FROM node:24-trixie

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    tzdata \
    python3 \
    openjdk-21-jre-headless \
    python-is-python3 && \
    ln -fs /usr/share/zoneinfo/America/Recife /etc/localtime && \
    dpkg-reconfigure -f noninteractive tzdata && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /L4RI

COPY package*.json ./

RUN npm ci

COPY lib/watchparty.jar /app/lib/watchparty.jar
COPY . .

CMD ["node", "index.js"]
